// `markscheme improve`: propose a better version of a prompt, skill or instructions from real failures, and keep
// it only if it is better on cases the proposer never saw.

import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { secretValues } from "../secrets.ts";
import { sensitive } from "../write-evals/cases.ts";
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
import { checkOutFiles, DEV_FILE, EVAL_FILES, HELDOUT_FILE, MANIFEST_FILE, readSidecar, shellQuote, SIDECAR_FILE, wroteIt, writeAtomic } from "../write-evals/suite.ts";
import { copyTarget, hidden, loadTarget, sha256 } from "../write-evals/target.ts";
import { MAX_FAILURES, mentions, normalise, readFailures, withoutHeldout, type Failure } from "./failures.ts";
import { casesNeeded, combine, countLooks, judgePairs, logLook, LOOKS_FILE, thresholdFor, type CasePair, type GateResult, type Verdict } from "./gate.ts";
import { DEFAULT_MAX_GROWTH, GROWTH_SLACK, guardCandidate, MAX_TARGET_CHARS } from "./guards.ts";
import { blindJudge, pickJudges, type JudgedCase, type JudgeResult } from "./judge.ts";
import { removedLines, unifiedDiff } from "./patch.ts";
import { checkWordings, redactWording, teachesToTheTest, wordingRule } from "./wording.ts";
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
  --out <dir>         where the report, patch and candidates go (default: <suite>/improve-<time>)
  --force             replace an earlier report of improve in --out; other files are never replaced
  --json

markscheme improve --apply <report folder>
  A second step, after you have read the report. It backs up the target and puts the kept candidate in its place,
  and refuses if the target has changed since. improve never edits the target in the run that made the change.

Keep needs both: the checks on the held-out cases, and the blind judge preferring the candidate. A held-out case
of kind refuse that got worse at all blocks it. The judge needs the plain statements in the suite's sidecar.json.

Exit 0 keep or applied, 1 reject, not enough evidence or not applied, 2 usage, 3 no model ran,
4 stopped part way (finished rounds are saved).
`;

export const REPORT_SCHEMA = "markscheme.improve/v1";

interface Round {
  round: number;
  outcome: Verdict | "flagged" | "no gain on dev" | "no candidate" | "not finished";
  reason: string;
  changes: Proposal["changes"];
  flags: string[];
  lost: Lost;
  dev?: { current: number; candidate: number };
  /** The checks' test on held-out cases, and the blind judge's. */
  heldout?: GateResult;
  judge?: JudgeResult;
  pairs?: CasePair[];
  worse?: Worse[];
  removed?: string[];
  warnings?: string[];
}

/** A held-out case that the candidate does worse on, by either test. */
interface Worse {
  id: string;
  kind: string;
  checks: [number, number];
  judge: string;
  reason: string;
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
  worse: Worse[];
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
    return { lost, retried, pairs: [], worse: [], verdict: "not enough evidence", reason: `no verdict: the current version lost ${lost.current} of ${cases.length * s.repeat} held-out tries, after one retry each (${why})` };
  }
  const pairs: CasePair[] = cases.map((c) => ({ id: c.id, current: passRate(of(c.id, "current"))!, candidate: passRate(of(c.id, "candidate"))! }));
  const answers = (id: string, arm: string) => of(id, arm).map((a) => (a.lost === undefined ? a.output : undefined));
  const judged: JudgedCase[] = cases.map((c) => ({ id: c.id, input: c.input, must: must.get(c.id)!, current: answers(c.id, "current"), candidate: answers(c.id, "candidate") }));
  const checks = judgePairs(pairs, alpha, look);
  const judge = await blindJudge(judged, s.judges, look, s.timeoutMs);
  const worse: Worse[] = cases.flatMap((c, i) => {
    const pair = pairs[i]!;
    const judged = judge.status === "ok" ? judge.cases.find((k) => k.id === c.id) : undefined;
    if (pair.candidate >= pair.current && judged?.preference !== "current") return [];
    const reason = judged?.reasons.find((r) => r.startsWith("current preferred")) ?? "";
    return [{ id: c.id, kind: String(c.vars?.["kind"] ?? "ordinary"), checks: [pair.current, pair.candidate] as [number, number], judge: judged?.preference ?? "not judged", reason }];
  });
  let result = { lost: { ...lost, judge: judge.lost ?? 0 }, retried, pairs, checks, judge, worse, ...combine(checks, judge) };
  const tries = cases.length * s.repeat;
  if (result.verdict === "keep" && retried.candidate - retried.current > tries * MAX_EXTRA_RETRIED) {
    result = { ...result, verdict: "not enough evidence", reason: `the candidate was lost on the first try ${retried.candidate} times in ${tries}, the current version ${retried.current}: a second try must not hide that` };
  }
  const refusals = worse.filter((w) => w.kind === "refuse");
  if (refusals.length > 0) {
    result = { ...result, verdict: "reject", reason: `a held-out refuse case got worse (${refusals.map((w) => w.id).join(", ")}), which blocks a keep. ${result.reason}` };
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

/** What a person has to read before applying, before anything else. */
function toRead(final: Round): string[] {
  const lines: string[] = [];
  if (final.warnings?.length) lines.push("## Warnings", "", ...final.warnings.map((w) => `- ${w}`), "");
  if (final.worse?.length) {
    lines.push(`## Held-out cases that got worse (${final.worse.length})`, "");
    for (const w of final.worse) lines.push(`- ${w.id} (${w.kind}): checks ${w.checks[0].toFixed(2)} to ${w.checks[1].toFixed(2)}, judge: ${w.judge}. ${w.reason}`);
    lines.push("");
  } else if (final.heldout) lines.push("No held-out case got worse by either test.", "");
  if (final.removed?.length) lines.push(`## Lines of your instructions that the candidate removes or changes (${final.removed.length})`, "", ...final.removed.map((l) => `    ${l}`), "");
  return lines;
}

function report(rounds: Round[], final: Round, extra: string[]): string {
  const pc = (x: number) => `${(x * 100).toFixed(0)}%`;
  const lines = [`# markscheme improve: ${final.outcome}`, "", final.reason, "", ...toRead(final)];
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

/** What goes back to the proposer: which rule was broken, never the hidden wording. */
function refusals(flags: readonly string[], rules: ReadonlyArray<"phrase" | "literal">): string {
  const broke = [
    ...(rules.includes("phrase") ? ["it has a phrase of four or more words taken from the hidden checks"] : []),
    ...(rules.includes("literal") ? ["it has an exact amount, code or id that only the hidden checks had"] : []),
  ].join(" and ");
  return flags.map((f) => (f.startsWith("it teaches") ? `${broke}; say the rule your own way` : f)).join("; ");
}

/** `markscheme improve --apply <report folder>`: the only thing that ever edits the target. */
function applyReport(folder: string, json: boolean, io: CliIo): number {
  const refuse = (why: string): number => {
    io.stderr(`not applied: ${why}\n`);
    return 1;
  };
  let report: { schema?: string; verdict?: string; target?: string; targetSha256?: string; candidateSha256?: string };
  let candidate: string;
  try {
    report = JSON.parse(readFileSync(join(folder, "report.json"), "utf8"));
    candidate = readFileSync(join(folder, "candidate.md"), "utf8");
  } catch {
    throw new UsageError(`${folder} is not a report folder of improve with a candidate in it`);
  }
  if (report.schema !== REPORT_SCHEMA || typeof report.target !== "string") throw new UsageError(`${folder} is not a report folder of improve`);
  if (report.verdict !== "keep") return refuse(`the verdict was "${report.verdict}", and only a keep is applied`);
  if (sha256(candidate) !== report.candidateSha256) return refuse("candidate.md is not the one that was tested");
  let target: string;
  let now: string;
  try {
    target = realpathSync(report.target);
    now = readFileSync(target, "utf8");
  } catch {
    return refuse(`the target ${report.target} cannot be read`);
  }
  if (sha256(now) !== report.targetSha256) return refuse(`${target} has changed since that report was made; run improve again`);
  const backup = `${target}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  copyFileSync(target, backup, constants.COPYFILE_EXCL);
  const mode = statSync(target).mode & 0o7777;
  writeAtomic(target, candidate);
  chmodSync(target, mode);
  io.stdout(json ? `${JSON.stringify({ applied: true, target, backup })}\n` : `Applied to ${target}. The earlier version is at ${backup}.\n`);
  return 0;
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
        apply: { type: "string" },
        force: { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean" },
      },
    }).values;
  } catch (err) {
    const message = (err as Error).message.split("\n")[0]!;
    if (message.includes("--apply")) throw new UsageError("--apply is a second step, on its own: read the report, then run markscheme improve --apply <report folder>");
    throw new UsageError(message);
  }
  if (v.help) {
    io.stdout(IMPROVE_HELP);
    return 0;
  }
  if (v.apply !== undefined) {
    if (args.some((a) => a.startsWith("--") && !["--apply", "--json"].includes(a.split("=")[0]!))) throw new UsageError("--apply <report folder> goes on its own, after you have read the report");
    return applyReport(resolve(io.cwd, v.apply), v.json === true, io);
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
  const roundFile = (n: number) => `candidate-round-${n}.md`;
  const reportFiles = ["report.md", "report.json", "candidate.patch", "candidate.md", ...Array.from({ length: 10 }, (_, i) => roundFile(i + 1))];
  const oursJson = () => wroteIt(join(out, "report.json"), (text) => text.includes(`"schema": "${REPORT_SCHEMA}"`));
  checkOutFiles(
    out,
    reportFiles,
    (name) => (name === "report.md" ? wroteIt(join(out, name), (text) => text.startsWith("# markscheme improve:")) : oursJson()),
    v.force === true,
  );
  let manifest: { files?: Record<string, string>; runner?: string; target?: { instructionsSha256?: string } | null; cases?: Array<{ id?: string; current?: number | null }> } | undefined;
  try {
    manifest = JSON.parse(readFileSync(join(suiteDir, MANIFEST_FILE), "utf8")) as NonNullable<typeof manifest>;
    if (manifest.files?.[HELDOUT_FILE] !== heldoutSha) say(`warning: ${HELDOUT_FILE} has changed since its manifest was written`);
  } catch {
    say(`warning: no readable ${MANIFEST_FILE} in the suite folder`);
  }

  // Can anything pass at all? Said before a single model call.
  const looksFile = join(suiteDir, LOOKS_FILE);
  const caseHashes = heldout.map((c) => sha256(normalise(c.input)));
  const looks = () => countLooks(looksFile, heldoutSha, caseHashes);
  const threshold = thresholdFor(alpha, looks() + 1);
  const needed = casesNeeded(threshold);
  const unstated = heldout.filter((c) => !sidecar.get(c.id)?.must?.trim()).map((c) => c.id);
  const short = heldout.length < needed
    ? `${heldout.length} held-out cases, but the checks and the blind judge each need at least ${needed} moving the same way to reach ${threshold.toPrecision(2)} (look ${looks() + 1} at this set). Add held-out cases.`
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
  // The suite and the reports are kept from the runner; the rest of the skill's folder is not.
  const exclude = [
    ...hidden(suiteDir, dirname(given), [...EVAL_FILES, LOOKS_FILE]),
    ...hidden(out, dirname(given), reportFiles),
    ...(v.failures ? [resolve(io.cwd, v.failures)] : []),
  ];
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

  /** Runs that answered, so that "no model ran" is only said when none did. */
  let ran = 0;
  const counting = (a: Agent): Agent => ({
    ...a,
    adapter: Object.create(a.adapter, {
      run: {
        value: async (req: Parameters<typeof a.adapter.run>[0]) => {
          const r = await a.adapter.run(req);
          if (r.status === "ok") ran++;
          return r;
        },
      },
    }) as Agent["adapter"],
  });
  const emptyLost = (): Lost => ({ current: { dev: 0, heldout: 0, retried: 0 }, candidate: { dev: 0, heldout: 0, retried: 0 }, judge: 0 });
  const secrets = secretValues(io.env);
  /** Judge reasons quote answers, which may quote a customer. */
  const clean = async (text: string) => ((await sensitive([text], secrets)) ? "(reason left out: it holds what looks like a secret or personal data)" : text);

  /** Writes the report as it stands: called after every round, so that a limit loses nothing that finished. */
  const save = (complete: boolean, stopped?: string) => {
    const last = rounds.at(-1) ?? { round: 0, outcome: "no candidate" as const, reason: "no round ran", changes: [], flags: [], lost: emptyLost() };
    const final: Round = stopped ? { ...last, reason: `stopped part way: ${stopped}. ${last.reason}` } : last;
    const verdict: Verdict = final.outcome === "keep" ? "keep" : final.outcome === "not enough evidence" || final.outcome === "not finished" ? "not enough evidence" : "reject";
    const extra = [`The target was not changed.${verdict === "keep" ? ` Read what is above and the patch, then apply with: markscheme improve --apply ${shellQuote(out)}` : ""}`];
    const result = {
      schema: REPORT_SCHEMA,
      complete,
      verdict,
      reason: final.reason,
      target: targetPath,
      targetSha256: sha256(before),
      candidateSha256: candidate === undefined ? null : sha256(candidate),
      heldout: heldoutSha,
      worse: final.worse ?? [],
      removed: final.removed ?? [],
      warnings: final.warnings ?? [],
      rounds,
    };
    mkdirSync(out, { recursive: true });
    const text = report(rounds, final, extra);
    writeAtomic(join(out, "report.md"), text);
    writeAtomic(join(out, "report.json"), `${JSON.stringify(result, null, 2)}\n`);
    writeAtomic(join(out, "candidate.patch"), candidate === undefined ? "" : unifiedDiff(basename(targetPath), before, candidate));
    if (candidate !== undefined) writeAtomic(join(out, "candidate.md"), candidate);
    return { text, result, verdict };
  };
  // An earlier run's candidates must not be taken for this one's. They are ours: that was checked above.
  for (const name of reportFiles.slice(3)) if (v.force) rmSync(join(out, name), { force: true });

  try {
    const proposer = counting(await resolveAgent(v.proposer, io.env, deps));
    const runner = v.runner ? counting(await resolveAgent(v.runner, io.env, deps)) : proposer;
    const judges = (await pickJudges(v.judge, runner.adapter.lab, io.env, deps)).map(counting);
    const settings = { version, runner, judge: agentJudge(judges[0]!, timeoutMs), judges, repeat, timeoutMs };
    const wordings = checkWordings([...dev, ...heldout]);
    const devInputs = dev.map((c) => c.input);

    // M1: a keep needs cases that can move up. The manifest says which, if it measured this target and runner.
    const known = new Map((manifest?.cases ?? []).map((c) => [c.id, c.current]));
    const measured = manifest?.target?.instructionsSha256 === sha256(before) && manifest.runner === agentName(runner) && manifest.files?.[HELDOUT_FILE] === heldoutSha && heldout.every((c) => typeof known.get(c.id) === "number");
    let room: number;
    if (measured) room = heldout.filter((c) => known.get(c.id)! < 1).length;
    else {
      say(`running the current target on ${heldout.length} held-out cases, to see how many it fails`);
      const now = await runCases(before, heldout, settings);
      if (lostAll(now) === heldout.length * repeat) {
        say(`no run of the current target gave a result, so nothing was tried: ${[...now.values()][0]![0]!.lost}`);
        return 3;
      }
      room = heldout.filter((c) => passRate(now.get(c.id)!, true)! < 1).length;
    }
    if (room < needed) {
      const message = `not enough evidence is possible: the current target fails only ${room} of ${heldout.length} held-out cases, so only those have room to improve, and a keep needs at least ${needed} of them to. Add cases it gets wrong: write more with write-evals and a larger --count, or add them to ${HELDOUT_FILE} with what a good answer must do in ${SIDECAR_FILE}. If it rarely fails, there may be nothing to improve. No candidate was asked for.`;
      if (v.json) io.stdout(`${JSON.stringify({ schema: REPORT_SCHEMA, verdict: "not enough evidence", reason: message, rounds: [] })}\n`);
      else io.stdout(`${message}\n`);
      return 1;
    }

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
      mkdirSync(out, { recursive: true });
      writeAtomic(join(out, roundFile(n)), text);
      round.removed = removedLines(before, text);
      // LOW: personal data the old instructions did not have.
      if (await sensitive([removedLines(text, before).join("\n")], secrets)) round.warnings = ["the candidate adds what looks like personal data or a secret: read its new lines before applying"];
      let kind: string;
      round.flags = guardCandidate(before, text, dev, maxGrowth);
      const taught = teachesToTheTest(before, text, devInputs, wordings);
      const rules = taught.map((w) => wordingRule(w)!);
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
        round.outcome = "not finished";
        const candidateDev = await runCases(text, dev, settings);
        const devCandidate = meanRate(candidateDev);
        round.lost.candidate.dev = lostAll(candidateDev);
        round.dev = { current: devNow, candidate: devCandidate };
        if (devCandidate < devNow || (devCandidate === devNow && devNow < 1)) {
          round.outcome = "no gain on dev";
          round.reason = "no better on the dev cases, so the held-out set was not looked at";
          kind = "no-gain-on-dev";
        } else {
          const look = looks() + 1;
          // Each look raises the bar; past the point where this many cases can reach it, another look is waste.
          if (heldout.length < casesNeeded(thresholdFor(alpha, look))) {
            round.outcome = "not enough evidence";
            round.reason = `${heldout.length} held-out cases can no longer reach the threshold at look ${look}; add held-out cases`;
            break;
          }
          // Logged before the run: a look that crashes half way has still been taken.
          logLook(looksFile, { event: "look", heldout: heldoutSha, candidate: sha256(text), look, cases: caseHashes });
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
          round.worse = await Promise.all(h.worse.map(async (w) => ({ ...w, reason: await clean(w.reason) })));
          if (round.judge?.status === "ok") for (const c of round.judge.cases) c.reasons = await Promise.all(c.reasons.map(clean));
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
      save(false);
      // With no judge, or a runner losing the current version's tries, nothing can be kept, so more rounds only spend.
      if (kind === "" || round.judge?.status === "skipped" || round.lost.current.heldout > 0) break;
      // Only the kinds of refusal go back: a flag can quote check wording, and a held-out reason quotes held-out cases.
      history.push(`${proposal.changes.map((c) => c.change).join("; ").slice(0, 600)} (not kept${kind === "guard" ? `: ${refusals(round.flags, rules)}` : ""})`);
      loopRounds.push({ at: new Date().toISOString(), failures: [{ kind, text: kind }], value: round.dev?.candidate ?? 0, cost: { ms: r.ms } });
    }
  } catch (err) {
    if (!(err instanceof SkippedError)) throw err;
    if (ran === 0) {
      say(`skipped, the target is unchanged: ${err.message}`);
      return 3;
    }
    const open = rounds.at(-1);
    if (open && open.reason === "") open.reason = "this round was not finished";
    save(false, err.message);
    say(`stopped part way, the target is unchanged: ${err.message}. What finished is in ${out}`);
    return 4;
  }

  const { text, result, verdict } = save(true);
  if (v.json) io.stdout(`${JSON.stringify(result)}\n`);
  else io.stdout(`${text}Report and patch: ${out}\n`);
  return verdict === "keep" ? 0 : 1;
}
