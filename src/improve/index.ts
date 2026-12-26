// `markscheme improve`: propose a better version of a prompt, skill or instructions from real failures, and keep
// it only if it is better on cases the proposer never saw.

import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadSuite } from "../config.ts";
import { UsageError } from "../errors.ts";
import { checkDiagnosis, decide, type Diagnosis, type DiagnosisKind, type LoopRound } from "../loop/index.ts";
import { seededRng } from "../stats/index.ts";
import type { CliIo, Judge, SuiteCase } from "../types.ts";
import { mapLimit } from "../util/concurrency.ts";
import { agentJudge, agentName, ask, DEFAULT_TIMEOUT_S, numberFlag, resolveAgent, SkippedError, type Agent, type AgentDeps } from "../write-evals/agent.ts";
import { attempt, lostIn, passRate, type Attempt, type Version } from "../write-evals/run.ts";
import { checkOutFiles, DEV_FILE, HELDOUT_FILE, MANIFEST_FILE, readSidecar, shellQuote, SIDECAR_FILE, wroteIt, writeAtomic } from "../write-evals/suite.ts";
import { copyTarget, loadTarget, sha256 } from "../write-evals/target.ts";
import { MAX_FAILURES, mentions, readFailures, withoutHeldout, type Failure } from "./failures.ts";
import { casesNeeded, combine, countLooks, judgePairs, logLook, LOOKS_FILE, thresholdFor, type CasePair, type GateResult, type Verdict } from "./gate.ts";
import { DEFAULT_MAX_GROWTH, GROWTH_SLACK, guardCandidate, MAX_TARGET_CHARS } from "./guards.ts";
import { blindJudge, pickJudges, type JudgedCase, type JudgeResult } from "./judge.ts";
import { unifiedDiff } from "./patch.ts";
import { checkWordings, redactWording, teachesToTheTest } from "./wording.ts";
import { PROPOSAL_SCHEMA, proposalPrompt, type Proposal } from "./propose.ts";

export const IMPROVE_HELP = `markscheme improve --target <file> --suite <dir from write-evals>

  --failures <file>   labels.jsonl or results.json with real failures (dev failures are always used)
  --proposer <spec>   writes the candidate, as adapter[:model] (default: the first signed in)
  --runner <spec>     follows the instructions on each case (default: the proposer)
  --judge <spec>      compares the two versions blind and decides llm-rubric checks
                      (default: a signed-in lab other than the runner's)
  --repeat 3          tries of each case
  --rounds 3          most candidates to try
  --alpha 0.05        look k at a held-out set is tested at alpha / (k (k + 1))
  --max-growth 1.5    how much longer the target may get
  --out <dir>         where the report and patch go (default: <suite>/improve-<time>)
  --force             replace an earlier report of improve in --out; other files are never replaced
  --apply             back up and replace the target, only on "keep"
  --json

Keep needs both: the checks on the held-out cases, and the blind judge preferring the candidate. The judge
needs the plain statements in the suite's sidecar.json.

Exit 0 keep, 1 reject or not enough evidence, 2 usage, 3 no model ran.
`;

export const REPORT_SCHEMA = "markscheme.improve/v1";

interface Round {
  round: number;
  outcome: Verdict | "flagged" | "no gain on dev" | "no candidate";
  reason: string;
  changes: Proposal["changes"];
  flags: string[];
  lost: Lost;
  dev?: { current: number; candidate: number };
  /** The checks' test on held-out cases, and the blind judge's. */
  heldout?: GateResult;
  judge?: JudgeResult;
  pairs?: CasePair[];
}

/** Tries that gave nothing to score, after one retry each. */
interface Lost {
  current: { dev: number; heldout: number; retried: number };
  candidate: { dev: number; heldout: number; retried: number };
  judge: number;
}

/** A candidate lost on the first try this much more often than the current version is not kept, whatever retries gave. */
const MAX_EXTRA_RETRIED = 0.1;

interface Settings {
  /** The instructions as the runner gets them: with the skill's other files when it has any. */
  version: (instructions: string) => Version;
  runner: Agent;
  judge: Judge;
  repeat: number;
  timeoutMs: number;
}

async function runCases(instructions: string, cases: readonly SuiteCase[], s: Settings): Promise<Map<string, Attempt[]>> {
  const results = await mapLimit(cases, 3, async (c) => {
    const attempts: Attempt[] = [];
    for (let i = 0; i < s.repeat; i++) attempts.push(await attempt(s.version(instructions), c, s.runner, s.judge, s.timeoutMs));
    return [c.id, attempts] as const;
  });
  return new Map(results);
}

interface Heldout {
  lost: { current: number; candidate: number; judge: number };
  /** Held-out tries lost the first time, and so run again. */
  retried: { current: number; candidate: number };
  pairs: CasePair[];
  checks?: GateResult;
  judge?: JudgeResult;
  verdict: Verdict;
  reason: string;
}

/**
 * Both held-out tests. Current and candidate take turns, in random order, so that drift over time favours
 * neither; the blind judge then compares the answers those runs gave. A try the candidate loses is a failed one.
 * A try the current version loses would flatter the candidate, so then there is no verdict at all.
 */
export async function evaluateHeldout(
  current: string,
  candidate: string,
  cases: readonly SuiteCase[],
  must: ReadonlyMap<string, string>,
  s: Omit<Settings, "version"> & Partial<Pick<Settings, "version">> & { judges: readonly Agent[] },
  alpha: number,
  look: number,
): Promise<Heldout> {
  const version = s.version ?? ((instructions: string): Version => ({ instructions }));
  const rng = seededRng(look);
  const plan = [];
  for (let r = 0; r < s.repeat; r++) {
    for (const c of cases) {
      const arms: Array<"current" | "candidate"> = rng() < 0.5 ? ["current", "candidate"] : ["candidate", "current"];
      for (const arm of arms) plan.push({ c, arm, r });
    }
  }
  const done = await mapLimit(plan, 3, async (p) => ({ ...p, result: await attempt(version(p.arm === "current" ? current : candidate), p.c, s.runner, s.judge, s.timeoutMs) }));
  const of = (id: string, arm: string) => done.filter((d) => d.c.id === id && d.arm === arm).sort((a, b) => a.r - b.r).map((d) => d.result);
  const lostBy = (arm: string) => lostIn(done.filter((d) => d.arm === arm).map((d) => d.result));
  const lost = { current: lostBy("current"), candidate: lostBy("candidate"), judge: 0 };
  const retriedBy = (arm: string) => done.filter((d) => d.arm === arm && d.result.retried).length;
  const retried = { current: retriedBy("current"), candidate: retriedBy("candidate") };
  if (lost.current > 0) {
    const why = done.find((d) => d.arm === "current" && d.result.lost !== undefined)!.result.lost;
    return { lost, retried, pairs: [], verdict: "not enough evidence", reason: `no verdict: the current version lost ${lost.current} of ${cases.length * s.repeat} held-out tries, after one retry each (${why})` };
  }
  const pairs: CasePair[] = cases.map((c) => ({ id: c.id, current: passRate(of(c.id, "current"))!, candidate: passRate(of(c.id, "candidate"))! }));
  const answers = (id: string, arm: string) => of(id, arm).map((a) => (a.lost === undefined ? a.output : undefined));
  const judged: JudgedCase[] = cases.map((c) => ({ id: c.id, input: c.input, must: must.get(c.id)!, current: answers(c.id, "current"), candidate: answers(c.id, "candidate") }));
  const checks = judgePairs(pairs, alpha, look);
  const judge = await blindJudge(judged, s.judges, look, s.timeoutMs);
  const result = { lost: { ...lost, judge: judge.lost ?? 0 }, retried, pairs, checks, judge, ...combine(checks, judge) };
  const tries = cases.length * s.repeat;
  if (result.verdict === "keep" && retried.candidate - retried.current > tries * MAX_EXTRA_RETRIED) {
    return { ...result, verdict: "not enough evidence", reason: `the candidate was lost on the first try ${retried.candidate} times in ${tries}, the current version ${retried.current}: a second try must not hide that` };
  }
  return result;
}

const lostAll = (results: Map<string, Attempt[]>): number => lostIn([...results.values()].flat());

/** `lostPasses` for the current version, whose lost tries must not make a candidate look better. */
const meanRate = (results: Map<string, Attempt[]>, lostPasses = false): number => {
  const rates = [...results.values()].map((a) => passRate(a, lostPasses) ?? 0);
  return rates.reduce((a, b) => a + b, 0) / Math.max(1, rates.length);
};

function failuresFrom(results: Map<string, Attempt[]>, cases: readonly SuiteCase[]): Failure[] {
  return cases.flatMap((c) => {
    const bad = results.get(c.id)?.find((a) => a.passed === false);
    if (!bad) return [];
    // The check messages quote the checks, so the proposer gets the case's plain note instead.
    return [{ id: c.id, input: c.input, output: bad.output, why: "" }];
  });
}

/** Where the two held-out tests part, case by case, so a reader can see which to believe. */
function disagreements(h: GateResult, judge: Extract<JudgeResult, { status: "ok" }>, pairs: readonly CasePair[]): string[] {
  return pairs.flatMap((p) => {
    const byJudge = judge.cases.find((c) => c.id === p.id);
    const byChecks = p.candidate > p.current ? "candidate" : p.candidate < p.current ? "current" : "tie";
    if (!byJudge || byJudge.preference === byChecks) return [];
    return [`- ${p.id}: checks say ${byChecks} (pass rate ${p.current} now, ${p.candidate} candidate), judge says ${byJudge.preference}. ${byJudge.reasons[0] ?? "no difference it cared about"}`];
  });
}

function report(rounds: Round[], final: Round, extra: string[]): string {
  const pc = (x: number) => `${(x * 100).toFixed(0)}%`;
  const lines = [`# markscheme improve: ${final.outcome}`, "", final.reason, ""];
  for (const r of rounds) {
    lines.push(`## Round ${r.round}: ${r.outcome}`, "", r.reason);
    const l = r.lost;
    lines.push(`Lost tries, after one retry: current version ${l.current.dev} dev, ${l.current.heldout} held-out; candidate ${l.candidate.dev} dev, ${l.candidate.heldout} held-out; judge comparisons ${l.judge}. Held-out tries run twice: current ${l.current.retried}, candidate ${l.candidate.retried}.`);
    if (r.dev) lines.push(`Dev pass rate: ${pc(r.dev.current)} now, ${pc(r.dev.candidate)} with the candidate.`);
    if (r.heldout) {
      const h = r.heldout;
      lines.push(
        `Held-out (${h.cases} cases, look ${h.look}): difference ${pc(h.difference)}, 95% bootstrap interval ${pc(h.interval[0])} to ${pc(h.interval[1])}, p ${h.p.toPrecision(2)} against ${h.threshold.toPrecision(2)}.`,
        `For the checks to pass at this look, at least ${h.needed} cases had to differ between the two versions.`,
        `Checks alone: ${h.verdict} (${h.reason}).`,
      );
      if (h.interval[0] === h.interval[1]) lines.push("The interval has no width because every case moved alike; that is not certainty.");
    }
    if (r.judge?.status === "skipped") lines.push(`Blind judge: skipped (${r.judge.reason}).`);
    else if (r.judge && r.heldout) {
      const j = r.judge;
      lines.push(`Blind judge (${j.judge}): ${j.wins} cases for the candidate, ${j.losses} for the current version, ${j.ties} tied, p ${j.p.toPrecision(2)}.`);
      const differ = disagreements(r.heldout, j, r.pairs ?? []);
      if (differ.length) lines.push("Cases where the two tests differ:", ...differ);
    }
    for (const f of r.flags) lines.push(`Flagged: ${f}`);
    for (const c of r.changes) lines.push(`- ${c.change} (${c.reason})`);
    lines.push("");
  }
  return `${[...lines, ...extra].join("\n")}\n`;
}

function refusals(flags: readonly string[]): string {
  return flags.map((f) => (f.startsWith("it teaches") ? "it used wording from the hidden checks by chance; say the rule your own way" : f)).join("; ");
}

export async function cmdImprove(args: string[], io: CliIo, deps: AgentDeps = {}): Promise<number> {
  let v;
  try {
    v = parseArgs({
      args,
      strict: true,
      options: {
        target: { type: "string" },
        suite: { type: "string" },
        failures: { type: "string" },
        proposer: { type: "string" },
        runner: { type: "string" },
        judge: { type: "string" },
        repeat: { type: "string" },
        rounds: { type: "string" },
        alpha: { type: "string" },
        "max-growth": { type: "string" },
        timeout: { type: "string" },
        out: { type: "string" },
        apply: { type: "boolean" },
        force: { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean" },
      },
    }).values;
  } catch (err) {
    throw new UsageError((err as Error).message.split("\n")[0]!);
  }
  if (v.help) {
    io.stdout(IMPROVE_HELP);
    return 0;
  }
  if (!v.target || !v.suite) throw new UsageError("--target <file> and --suite <dir> are required");
  const given = resolve(io.cwd, v.target);
  if (!existsSync(given) || !statSync(given).isFile()) throw new UsageError(`--target must be a file: ${v.target}`);
  // A link is followed, so that applying writes the real file and leaves the link a link.
  const targetPath = realpathSync(given);
  const before = readFileSync(targetPath, "utf8");
  if (before.length > MAX_TARGET_CHARS) throw new UsageError(`the target is larger than ${MAX_TARGET_CHARS} characters`);
  const suiteDir = resolve(io.cwd, v.suite);
  const repeat = numberFlag(v.repeat, "--repeat", 3, 1, 10);
  const maxRounds = numberFlag(v.rounds, "--rounds", 3, 1, 10);
  const alpha = numberFlag(v.alpha, "--alpha", 0.05, 0.0001, 0.5, false);
  const maxGrowth = numberFlag(v["max-growth"], "--max-growth", DEFAULT_MAX_GROWTH, 1, 10, false);
  const timeoutMs = numberFlag(v.timeout, "--timeout", DEFAULT_TIMEOUT_S, 5, 3600) * 1000;
  const say = (line: string) => io.stderr(`${line}\n`);

  const dev = (await loadSuite(join(suiteDir, DEV_FILE))).cases;
  const heldoutPath = join(suiteDir, HELDOUT_FILE);
  const heldout = (await loadSuite(heldoutPath)).cases;
  const heldoutSha = sha256(readFileSync(heldoutPath));
  const sidecar = readSidecar(join(suiteDir, SIDECAR_FILE));
  const out = v.out ? resolve(io.cwd, v.out) : join(suiteDir, `improve-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  const oursJson = () => wroteIt(join(out, "report.json"), (text) => text.includes(`"schema": "${REPORT_SCHEMA}"`));
  checkOutFiles(
    out,
    ["report.md", "report.json", "candidate.patch"],
    (name) => (name === "report.md" ? wroteIt(join(out, name), (text) => text.startsWith("# markscheme improve:")) : oursJson()),
    v.force === true,
  );
  try {
    const manifest = JSON.parse(readFileSync(join(suiteDir, MANIFEST_FILE), "utf8")) as { files?: Record<string, string> };
    if (manifest.files?.[HELDOUT_FILE] !== heldoutSha) say(`warning: ${HELDOUT_FILE} has changed since its manifest was written`);
  } catch {
    say(`warning: no readable ${MANIFEST_FILE} in the suite folder`);
  }

  // Can anything pass at all? Said before a single model call.
  const looksFile = join(suiteDir, LOOKS_FILE);
  const threshold = thresholdFor(alpha, countLooks(looksFile, heldoutSha) + 1);
  const needed = casesNeeded(threshold);
  const unstated = heldout.filter((c) => !sidecar.get(c.id)?.must?.trim()).map((c) => c.id);
  const short = heldout.length < needed
    ? `${heldout.length} held-out cases, but the checks and the blind judge each need at least ${needed} moving the same way to reach ${threshold.toPrecision(2)} (look ${countLooks(looksFile, heldoutSha) + 1} at this set). Add held-out cases.`
    : unstated.length > 0
      ? `the blind judge is missing what a good answer must do for ${unstated.length} held-out case(s) (${unstated.slice(0, 5).join(", ")}): add them to ${SIDECAR_FILE}, or write the suite with write-evals.`
      : undefined;
  if (short) {
    const message = `not enough evidence is possible: ${short} Nothing was run.`;
    if (v.json) io.stdout(`${JSON.stringify({ schema: REPORT_SCHEMA, verdict: "not enough evidence", reason: message, rounds: [] })}\n`);
    else io.stdout(`${message}\n`);
    return 1;
  }

  const real = v.failures ? withoutHeldout(readFailures(resolve(io.cwd, v.failures)), heldout) : { usable: [], dropped: 0 };
  if (real.dropped > 0) say(`${real.dropped} failure(s) left out because they are held-out cases or quote them`);

  const rounds: Round[] = [];
  let candidate: string | undefined;
  // A skill's other files are part of it: the runner gets a copy to read, without the suite or the reports.
  let folder = basename(given) === "SKILL.md" ? loadTarget(dirname(given)) : undefined;
  const exclude = [suiteDir, out, ...(v.failures ? [resolve(io.cwd, v.failures)] : [])];
  if (folder) {
    const probe = mkdtempSync(join(tmpdir(), "markscheme-skill-"));
    try {
      copyTarget(folder, probe, exclude);
      if (readdirSync(probe).every((name) => name === "SKILL.md")) folder = undefined;
    } finally {
      rmSync(probe, { recursive: true, force: true });
    }
  }
  const version = (instructions: string): Version => (folder ? { instructions, folder, exclude } : { instructions });
  try {
    const proposer = await resolveAgent(v.proposer, io.env, deps);
    const runner = v.runner ? await resolveAgent(v.runner, io.env, deps) : proposer;
    const judges = await pickJudges(v.judge, runner.adapter.lab, io.env, deps);
    const settings = { version, runner, judge: agentJudge(judges[0]!, timeoutMs), judges, repeat, timeoutMs };
    const wordings = checkWordings([...dev, ...heldout]);
    const devInputs = dev.map((c) => c.input);

    say(`running the current target on ${dev.length} dev cases with ${agentName(runner)}`);
    const currentDev = await runCases(before, dev, settings);
    if (lostAll(currentDev) === dev.length * repeat) {
      const why = [...currentDev.values()][0]![0]!.lost;
      say(`no run of the current target gave a result, so nothing was tried: ${why}`);
      return 3;
    }
    const devNow = meanRate(currentDev, true);
    const failures = [...real.usable, ...failuresFrom(currentDev, dev)]
      .map((f) => {
        const why = f.why || (sidecar.get(f.id)?.fails ?? "");
        return { ...f, why: redactWording(why, wordings, [before, f.input]) || "it was marked wrong, with no reason given" };
      })
      .filter((f) => !mentions(`${f.input}\n${f.output}\n${f.why}`, heldout))
      .slice(0, MAX_FAILURES);

    const loopRounds: LoopRound[] = [];
    const diagnoses: Diagnosis[] = [];
    const history: string[] = [];
    const maxChars = Math.min(MAX_TARGET_CHARS, Math.max(Math.floor(before.length * maxGrowth), before.length + GROWTH_SLACK));
    const noneLost = (): Lost => ({ current: { dev: lostAll(currentDev), heldout: 0, retried: 0 }, candidate: { dev: 0, heldout: 0, retried: 0 }, judge: 0 });
    for (let n = 1; n <= maxRounds; n++) {
      if (failures.length === 0) {
        rounds.push({ round: n, outcome: "no candidate", reason: "there is no failure to learn from", changes: [], flags: [], lost: noneLost() });
        break;
      }
      const decision = decide(loopRounds, diagnoses, { maxRounds });
      if (decision.action === "stop") {
        say(`stopped by the loop governor: ${decision.reasons.join(" ")}`);
        break;
      }
      const demand = decision.action === "continue" ? undefined : decision.message;
      say(`round ${n}: asking ${agentName(proposer)} for a candidate`);
      const prompt = proposalPrompt(before, failures, history, maxChars, demand);
      const r = await ask(proposer, { prompt, tools: "none", schema: PROPOSAL_SCHEMA, timeoutMs });
      if (r.status === "skipped") throw new SkippedError(r.reason);
      if (r.status === "error") {
        rounds.push({ round: n, outcome: "no candidate", reason: `the proposer failed: ${r.reason}`, changes: [], flags: [], lost: noneLost() });
        break;
      }
      const proposal = r.json as Proposal;
      if (demand) {
        const diagnosis = proposal.diagnosis;
        const refusal = diagnosis ? checkDiagnosis(diagnosis, loopRounds, diagnoses, { maxRounds }) : "no diagnosis was given";
        if (!diagnosis || refusal || diagnosis.kind === "hand_over") {
          say(`stopped by the loop governor: ${refusal ?? "the proposer handed over"}`);
          break;
        }
        diagnoses.push({ why: diagnosis.why, change: diagnosis.change, kind: diagnosis.kind as DiagnosisKind, afterRound: loopRounds.length });
      }
      const text = proposal.replacement.endsWith("\n") ? proposal.replacement : `${proposal.replacement}\n`;
      const round: Round = { round: n, outcome: "flagged", reason: "", changes: proposal.changes.slice(0, 20), flags: [], lost: noneLost() };
      rounds.push(round);
      let kind: string;
      round.flags = guardCandidate(before, text, dev, maxGrowth);
      const taught = teachesToTheTest(before, text, devInputs, wordings);
      if (taught.length > 0) round.flags.push(`it teaches to the test: it now contains check wording that neither the old target nor the dev cases had (${taught.slice(0, 5).map((w) => JSON.stringify(w.slice(0, 80))).join(", ")})`);
      if (text === before) {
        round.outcome = "no candidate";
        round.reason = "the proposer changed nothing";
        kind = "unchanged";
      } else if (round.flags.length > 0) {
        candidate = text;
        round.reason = `refused before testing: ${round.flags.join("; ")}`;
        kind = "guard";
      } else {
        candidate = text;
        say(`round ${n}: testing on dev`);
        const candidateDev = await runCases(text, dev, settings);
        const devCandidate = meanRate(candidateDev);
        round.lost.candidate.dev = lostAll(candidateDev);
        round.dev = { current: devNow, candidate: devCandidate };
        if (devCandidate < devNow || (devCandidate === devNow && devNow < 1)) {
          round.outcome = "no gain on dev";
          round.reason = "no better on the dev cases, so the held-out set was not looked at";
          kind = "no-gain-on-dev";
        } else {
          const look = countLooks(looksFile, heldoutSha) + 1;
          // Each look raises the bar; past the point where this many cases can reach it, another look is waste.
          if (heldout.length < casesNeeded(thresholdFor(alpha, look))) {
            round.outcome = "not enough evidence";
            round.reason = `${heldout.length} held-out cases can no longer reach the threshold at look ${look}; add held-out cases`;
            break;
          }
          // Logged before the run: a look that crashes half way has still been taken.
          logLook(looksFile, { event: "look", heldout: heldoutSha, candidate: sha256(text), look });
          say(`round ${n}: testing on ${heldout.length} held-out cases (look ${look})`);
          const h = await evaluateHeldout(before, text, heldout, new Map(heldout.map((c) => [c.id, sidecar.get(c.id)!.must!])), settings, alpha, look);
          round.lost.current.heldout = h.lost.current;
          round.lost.candidate.heldout = h.lost.candidate;
          round.lost.judge = h.lost.judge;
          round.lost.current.retried = h.retried.current;
          round.lost.candidate.retried = h.retried.candidate;
          if (h.checks) round.heldout = h.checks;
          if (h.judge) round.judge = h.judge;
          round.pairs = h.pairs;
          round.outcome = h.verdict;
          round.reason = h.reason;
          logLook(looksFile, {
            event: "result",
            heldout: heldoutSha,
            candidate: sha256(text),
            look,
            verdict: round.outcome,
            p: h.checks?.p ?? null,
            judge: h.judge?.status === "ok" ? { wins: h.judge.wins, losses: h.judge.losses, p: h.judge.p } : "skipped",
          });
          kind = round.outcome === "keep" ? "" : "not-kept-on-held-out";
        }
      }
      // With no judge, or a runner losing the current version's tries, nothing can be kept, so more rounds only spend.
      if (kind === "" || round.judge?.status === "skipped" || round.lost.current.heldout > 0) break;
      // Only the kinds of refusal go back: a flag can quote check wording, and a held-out reason quotes held-out cases.
      history.push(`${proposal.changes.map((c) => c.change).join("; ").slice(0, 600)} (not kept${kind === "guard" ? `: ${refusals(round.flags)}` : ""})`);
      loopRounds.push({ at: new Date().toISOString(), failures: [{ kind, text: kind }], value: round.dev?.candidate ?? 0, cost: { ms: r.ms } });
    }
  } catch (err) {
    if (!(err instanceof SkippedError)) throw err;
    say(`skipped, the target is unchanged: ${err.message}`);
    return 3;
  }

  const final = rounds.at(-1) ?? { round: 0, outcome: "no candidate" as const, reason: "no round ran", changes: [], flags: [], lost: { current: { dev: 0, heldout: 0, retried: 0 }, candidate: { dev: 0, heldout: 0, retried: 0 }, judge: 0 } };
  const verdict: Verdict = final.outcome === "keep" ? "keep" : final.outcome === "not enough evidence" ? "not enough evidence" : "reject";
  mkdirSync(out, { recursive: true });
  const patch = candidate === undefined ? "" : unifiedDiff(basename(targetPath), before, candidate);
  const extra: string[] = [];
  let backup: string | undefined;
  let applied = false;
  if (v.apply && verdict === "keep" && candidate !== undefined) {
    if (readFileSync(targetPath, "utf8") !== before) {
      extra.push("Not applied: the target changed while this ran.");
    } else {
      backup = `${targetPath}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      copyFileSync(targetPath, backup, constants.COPYFILE_EXCL);
      const mode = statSync(targetPath).mode & 0o7777;
      writeAtomic(targetPath, candidate);
      chmodSync(targetPath, mode);
      applied = true;
      extra.push(`Applied to ${targetPath}. The earlier version is at ${backup}.`);
    }
  } else extra.push(`The target was not changed.${verdict === "keep" ? ` Apply with: patch -d ${shellQuote(dirname(targetPath))} -p1 < ${shellQuote(join(out, "candidate.patch"))}` : ""}`);
  const result = { schema: REPORT_SCHEMA, verdict, reason: final.reason, applied, backup: backup ?? null, target: targetPath, heldout: heldoutSha, rounds };
  writeAtomic(join(out, "report.md"), report(rounds, final, extra));
  writeAtomic(join(out, "report.json"), `${JSON.stringify(result, null, 2)}\n`);
  writeAtomic(join(out, "candidate.patch"), patch);
  if (v.json) io.stdout(`${JSON.stringify(result)}\n`);
  else io.stdout(`${report(rounds, final, extra)}Report and patch: ${out}\n`);
  return verdict === "keep" ? 0 : 1;
}
