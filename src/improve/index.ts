// `markscheme improve`: propose a better version of a prompt, skill or instructions from real failures, and keep
// it only if it is better on cases the proposer never saw.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadSuite } from "../config.ts";
import { UsageError } from "../errors.ts";
import { checkDiagnosis, decide, type Diagnosis, type DiagnosisKind, type LoopRound } from "../loop/index.ts";
import { seededRng } from "../stats/index.ts";
import type { CliIo, Judge, SuiteCase } from "../types.ts";
import { mapLimit } from "../util/concurrency.ts";
import { agentJudge, agentName, ask, DEFAULT_TIMEOUT_S, numberFlag, resolveAgent, SkippedError, type Agent, type AgentDeps } from "../write-evals/agent.ts";
import { attempt, passRate, type Attempt } from "../write-evals/run.ts";
import { DEV_FILE, HELDOUT_FILE, MANIFEST_FILE, writeAtomic } from "../write-evals/suite.ts";
import { sha256 } from "../write-evals/target.ts";
import { MAX_FAILURES, mentions, readFailures, withoutHeldout, type Failure } from "./failures.ts";
import { casesNeeded, countLooks, judgePairs, logLook, LOOKS_FILE, type CasePair, type GateResult, type Verdict } from "./gate.ts";
import { checkWording, DEFAULT_MAX_GROWTH, GROWTH_SLACK, guardCandidate, MAX_TARGET_CHARS } from "./guards.ts";
import { unifiedDiff } from "./patch.ts";
import { PROPOSAL_SCHEMA, proposalPrompt, type Proposal } from "./propose.ts";

export const IMPROVE_HELP = `markscheme improve --target <file> --suite <dir from write-evals>

  --failures <file>   labels.jsonl or results.json with real failures (dev failures are always used)
  --proposer <spec>   writes the candidate, as adapter[:model] (default: the first signed in)
  --runner <spec>     follows the instructions on each case (default: the proposer)
  --judge <spec>      decides llm-rubric checks (default: the proposer)
  --repeat 3          tries of each case
  --rounds 3          most candidates to try
  --alpha 0.05        divided by the number of looks ever taken at this held-out set
  --max-growth 1.5    how much longer the target may get
  --out <dir>         where the report and patch go (default: <suite>/improve-<time>)
  --apply             back up and replace the target, only on "keep"
  --json

Exit 0 keep, 1 reject or not enough evidence, 2 usage, 3 no model ran.
`;

export const REPORT_SCHEMA = "markscheme.improve/v1";

interface Round {
  round: number;
  outcome: Verdict | "flagged" | "no gain on dev" | "no candidate";
  reason: string;
  changes: Proposal["changes"];
  flags: string[];
  /** Wording a dev check looks for that the candidate now contains. */
  checkWording?: string[];
  dev?: { current: number; candidate: number };
  heldout?: GateResult;
}

interface Settings {
  runner: Agent;
  judge: Judge;
  repeat: number;
  timeoutMs: number;
}

async function runCases(instructions: string, cases: readonly SuiteCase[], s: Settings): Promise<Map<string, Attempt[]>> {
  const results = await mapLimit(cases, 3, async (c) => {
    const attempts: Attempt[] = [];
    for (let i = 0; i < s.repeat; i++) attempts.push(await attempt({ instructions }, c, s.runner, s.judge, s.timeoutMs));
    return [c.id, attempts] as const;
  });
  return new Map(results);
}

/** Current and candidate take turns, in random order, so that drift over time favours neither. */
async function runInterleaved(current: string, candidate: string, cases: readonly SuiteCase[], s: Settings, seed: number): Promise<CasePair[]> {
  const rng = seededRng(seed);
  const plan = [];
  for (let r = 0; r < s.repeat; r++) {
    for (const c of cases) {
      const arms: Array<"current" | "candidate"> = rng() < 0.5 ? ["current", "candidate"] : ["candidate", "current"];
      for (const arm of arms) plan.push({ c, arm });
    }
  }
  const done = await mapLimit(plan, 3, async (p) => ({ ...p, result: await attempt({ instructions: p.arm === "current" ? current : candidate }, p.c, s.runner, s.judge, s.timeoutMs) }));
  return cases.map((c) => {
    const rate = (arm: string): number => {
      const r = passRate(done.filter((d) => d.c.id === c.id && d.arm === arm).map((d) => d.result));
      if (r === null) throw new SkippedError(`held-out case ${c.id} could not be scored, so there is no result`);
      return r;
    };
    return { id: c.id, current: rate("current"), candidate: rate("candidate") };
  });
}

const meanRate = (results: Map<string, Attempt[]>): number => {
  const rates = [...results.values()].map((a) => passRate(a) ?? 0);
  return rates.reduce((a, b) => a + b, 0) / Math.max(1, rates.length);
};

function failuresFrom(results: Map<string, Attempt[]>, cases: readonly SuiteCase[]): Failure[] {
  return cases.flatMap((c) => {
    const bad = results.get(c.id)?.find((a) => a.passed === false);
    if (!bad) return [];
    const why = bad.checks.filter((k) => k.status !== "pass").map((k) => k.message);
    return [{ id: c.id, input: c.input, output: bad.output, why: why.join("; ") }];
  });
}

function report(rounds: Round[], final: Round, extra: string[]): string {
  const pc = (x: number) => `${(x * 100).toFixed(0)}%`;
  const lines = [`# markscheme improve: ${final.outcome}`, "", final.reason, ""];
  for (const r of rounds) {
    lines.push(`## Round ${r.round}: ${r.outcome}`, "", r.reason);
    if (r.dev) lines.push(`Dev pass rate: ${pc(r.dev.current)} now, ${pc(r.dev.candidate)} with the candidate.`);
    if (r.heldout) {
      const h = r.heldout;
      lines.push(
        `Held-out (${h.cases} cases, look ${h.look}): difference ${pc(h.difference)}, 95% bootstrap interval ${pc(h.interval[0])} to ${pc(h.interval[1])}, p ${h.p.toPrecision(2)} against ${h.threshold.toPrecision(2)}.`,
        `The smallest difference these cases could have shown is about ${pc(h.smallestDetectable)}.`,
      );
      if (h.interval[0] === h.interval[1]) lines.push("The interval has no width because every case moved alike; that is not certainty.");
    }
    for (const f of r.flags) lines.push(`Flagged: ${f}`);
    if (r.checkWording?.length) lines.push(`Check before applying: the candidate now contains wording the dev checks look for (${r.checkWording.map((w) => JSON.stringify(w.slice(0, 80))).join(", ")}), so part of the gain may be learning the checks.`);
    for (const c of r.changes) lines.push(`- ${c.change} (${c.reason})`);
    lines.push("");
  }
  return `${[...lines, ...extra].join("\n")}\n`;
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
  const targetPath = resolve(io.cwd, v.target);
  if (!existsSync(targetPath) || !statSync(targetPath).isFile()) throw new UsageError(`--target must be a file: ${v.target}`);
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
  try {
    const manifest = JSON.parse(readFileSync(join(suiteDir, MANIFEST_FILE), "utf8")) as { files?: Record<string, string> };
    if (manifest.files?.[HELDOUT_FILE] !== heldoutSha) say(`warning: ${HELDOUT_FILE} has changed since its manifest was written`);
  } catch {
    say(`warning: no readable ${MANIFEST_FILE} in the suite folder`);
  }

  // Can anything pass at all? Said before a single model call.
  const looksFile = join(suiteDir, LOOKS_FILE);
  const threshold = alpha / (countLooks(looksFile, heldoutSha) + 1);
  const needed = casesNeeded(threshold);
  if (heldout.length < needed) {
    const message = `not enough evidence is possible: ${heldout.length} held-out cases, but at least ${needed} must all improve before the test can reach ${threshold.toPrecision(2)} (look ${countLooks(looksFile, heldoutSha) + 1} at this set). Nothing was run. Add held-out cases.`;
    if (v.json) io.stdout(`${JSON.stringify({ schema: REPORT_SCHEMA, verdict: "not enough evidence", reason: message, rounds: [] })}\n`);
    else io.stdout(`${message}\n`);
    return 1;
  }

  const real = v.failures ? withoutHeldout(readFailures(resolve(io.cwd, v.failures)), heldout) : { usable: [], dropped: 0 };
  if (real.dropped > 0) say(`${real.dropped} failure(s) left out because they are held-out cases or quote them`);

  const rounds: Round[] = [];
  let candidate: string | undefined;
  try {
    const proposer = await resolveAgent(v.proposer, io.env, deps);
    const runner = v.runner ? await resolveAgent(v.runner, io.env, deps) : proposer;
    const judgeAgent = v.judge ? await resolveAgent(v.judge, io.env, deps) : proposer;
    const settings: Settings = { runner, judge: agentJudge(judgeAgent, timeoutMs), repeat, timeoutMs };

    say(`running the current target on ${dev.length} dev cases with ${agentName(runner)}`);
    const currentDev = await runCases(before, dev, settings);
    const devNow = meanRate(currentDev);
    const failures = [...real.usable, ...failuresFrom(currentDev, dev)]
      .filter((f) => !mentions(`${f.input}\n${f.output}\n${f.why}`, heldout))
      .slice(0, MAX_FAILURES);

    const loopRounds: LoopRound[] = [];
    const diagnoses: Diagnosis[] = [];
    const history: string[] = [];
    const maxChars = Math.min(MAX_TARGET_CHARS, Math.max(Math.floor(before.length * maxGrowth), before.length + GROWTH_SLACK));
    for (let n = 1; n <= maxRounds; n++) {
      if (failures.length === 0) {
        rounds.push({ round: n, outcome: "no candidate", reason: "there is no failure to learn from", changes: [], flags: [] });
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
        rounds.push({ round: n, outcome: "no candidate", reason: `the proposer failed: ${r.reason}`, changes: [], flags: [] });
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
      const round: Round = { round: n, outcome: "flagged", reason: "", changes: proposal.changes.slice(0, 20), flags: [] };
      rounds.push(round);
      let kind: string;
      round.flags = guardCandidate(before, text, dev, maxGrowth);
      round.checkWording = checkWording(before, text, dev);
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
        const devCandidate = meanRate(await runCases(text, dev, settings));
        round.dev = { current: devNow, candidate: devCandidate };
        if (devCandidate < devNow || (devCandidate === devNow && devNow < 1)) {
          round.outcome = "no gain on dev";
          round.reason = "no better on the dev cases, so the held-out set was not looked at";
          kind = "no-gain-on-dev";
        } else {
          const look = countLooks(looksFile, heldoutSha) + 1;
          // Logged before the run: a look that crashes half way has still been taken.
          logLook(looksFile, { event: "look", heldout: heldoutSha, candidate: sha256(text), look });
          say(`round ${n}: testing on ${heldout.length} held-out cases (look ${look})`);
          const pairs = await runInterleaved(before, text, heldout, settings, look);
          round.heldout = judgePairs(pairs, alpha, look);
          round.outcome = round.heldout.verdict;
          round.reason = round.heldout.reason;
          logLook(looksFile, { event: "result", heldout: heldoutSha, candidate: sha256(text), look, verdict: round.outcome, p: round.heldout.p });
          kind = round.outcome === "keep" ? "" : "not-kept-on-held-out";
        }
      }
      if (kind === "") break;
      history.push(`${proposal.changes.map((c) => c.change).join("; ").slice(0, 600)} (not kept${kind === "guard" ? `: ${round.flags.join("; ")}` : ""})`);
      loopRounds.push({ at: new Date().toISOString(), failures: [{ kind, text: kind }], value: round.dev?.candidate ?? 0, cost: { ms: r.ms } });
    }
  } catch (err) {
    if (!(err instanceof SkippedError)) throw err;
    say(`skipped, the target is unchanged: ${err.message}`);
    return 3;
  }

  const final = rounds.at(-1) ?? { round: 0, outcome: "no candidate" as const, reason: "no round ran", changes: [], flags: [] };
  const verdict: Verdict = final.outcome === "keep" ? "keep" : final.outcome === "not enough evidence" ? "not enough evidence" : "reject";
  const out = v.out ? resolve(io.cwd, v.out) : join(suiteDir, `improve-${new Date().toISOString().replace(/[:.]/g, "-")}`);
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
      copyFileSync(targetPath, backup);
      writeAtomic(targetPath, candidate);
      applied = true;
      extra.push(`Applied to ${targetPath}. The earlier version is at ${backup}.`);
    }
  } else extra.push(`The target was not changed.${verdict === "keep" ? ` Apply with: patch -d ${dirname(targetPath)} -p1 < ${join(out, "candidate.patch")}` : ""}`);
  const result = { schema: REPORT_SCHEMA, verdict, reason: final.reason, applied, backup: backup ?? null, target: targetPath, heldout: heldoutSha, rounds };
  writeAtomic(join(out, "report.md"), report(rounds, final, extra));
  writeAtomic(join(out, "report.json"), `${JSON.stringify(result, null, 2)}\n`);
  writeAtomic(join(out, "candidate.patch"), patch);
  if (v.json) io.stdout(`${JSON.stringify(result)}\n`);
  else io.stdout(`${report(rounds, final, extra)}Report and patch: ${out}\n`);
  return verdict === "keep" ? 0 : 1;
}
