// `markscheme improve`: propose a better version of a prompt, skill or instructions from real failures, and keep
// it only if it is better on cases the proposer never saw.

import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { secretValues } from "../secrets.ts";
import { sensitive } from "../write-evals/cases.ts";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { loadSuite } from "../config.ts";
import { UsageError } from "../errors.ts";
import { checkDiagnosis, decide, type Diagnosis, type DiagnosisKind, type LoopRound } from "../loop/index.ts";
import { seededRng } from "../stats/index.ts";
import type { CliIo, Judge, SuiteCase } from "../types.ts";
import { mapLimit } from "../util/concurrency.ts";
import { agentJudge, agentName, ask, DEFAULT_TIMEOUT_S, numberFlag, resolveAgent, SkippedError, type Agent, type AgentDeps } from "../write-evals/agent.ts";
import { attempt, lostIn, passRate, type Attempt, type Version } from "../write-evals/run.ts";
import { checkOutFiles, countAdvice, countFor, DEV_FILE, EVAL_FILES, HELDOUT_FILE, MANIFEST_FILE, readSidecar, shellQuote, SIDECAR_FILE, wroteIt, writeAtomic } from "../write-evals/suite.ts";
import { hidden, loadTarget, MAX_INSTRUCTION_CHARS, sha256, type Target } from "../write-evals/target.ts";
import { MAX_FAILURES, mentions, normalise, readFailures, withoutHeldout, type Failure } from "./failures.ts";
import { casesNeeded, countLooks, heldoutVerdict, logLook, LOOKS_FILE, thresholdFor, type CasePair, type GateResult, type Verdict } from "./gate.ts";
import { DEFAULT_MAX_GROWTH, GROWTH_SLACK, guardCandidate, MAX_TARGET_CHARS } from "./guards.ts";
import { blindJudge, judgeAlone, pickJudges, type Alone, type Answered, type JudgedCase, type JudgeOptions, type JudgeResult } from "./judge.ts";
import { removedLines, unifiedDiff } from "./patch.ts";
import { unseenShared } from "./wording.ts";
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
  --resume            with --out: do the judging that a usage limit cut short, under the same look
  --timeout <s>       seconds for one model call, 5 to 3600
  --json

markscheme improve --apply <report folder>
  A second step, after you have read the report. It backs up the target and puts the kept candidate in its place,
  and refuses if the target has changed since. improve never edits the target in the run that made the change.

Keep needs both: the checks on the held-out cases passing this look's bar, and the blind judge preferring the
candidate at --alpha. A dev refusal that the candidate breaks rejects it before that. On a case of kind refuse the judge is also asked about each answer alone. The case blocks a
keep when its checks drop, when most new answers fail that question and most old ones do not, or when one of those
answers got no reply. A single failed answer is listed for you to read. The judge needs the plain statements in the
suite's sidecar.json.

Exit 0 keep or applied, 1 reject, not enough evidence or not applied, 2 usage, 3 no model ran,
4 stopped part way (finished rounds are saved; a limit while judging can be resumed).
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
  /** The p the blind judge had to reach. */
  judgeBar?: number;
  /** Refusals where a new answer failed the question without blocking. */
  failed?: Array<{ id: string; current: Alone["current"]; candidate: Alone["candidate"]; reason: string }>;
  /** Refusals where the judge preferred the old answer, and nothing else says they got worse. */
  preferred?: Array<{ id: string; against: number; compared: number; reason: string }>;
  /** Dev cases the candidate does worse on. */
  devWorse?: DevWorse[];
  /** Dev refusals with an answer the judge gave no verdict on. */
  devUnjudged?: string[];
  /** Model calls made for this round. */
  calls?: { total: number; questions: number };
  /** Held-out cases with a comparison the judge did not give. */
  unjudged?: Array<{ id: string; kind: string }>;
  /** Amounts, codes and long phrases of held-out checks that the candidate holds and the proposer never saw. */
  unseen?: string[];
  candidateSha256?: string;
}

/** A held-out case that the candidate does worse on, by either test. */
interface Worse {
  id: string;
  kind: string;
  checks: [number, number];
  judge: string;
  reason: string;
}

interface DevWorse {
  id: string;
  kind: string;
  checks: [number, number];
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
  unjudged: NonNullable<Round["unjudged"]>;
  failed: NonNullable<Round["failed"]>;
  preferred: NonNullable<Round["preferred"]>;
  verdict: Verdict;
  reason: string;
  disagree?: boolean;
  /** Set when no judge could run any more and the verdict still hangs on one. */
  held?: Held;
}

/** The held-out answers and what the judge has said so far: all a resume needs. */
export interface Held {
  judged: JudgedCase[];
  pairs: CasePair[];
  kinds: Record<string, string>;
  lost: { current: number; candidate: number };
  retried: Heldout["retried"];
  tries: number;
  answered: Answered;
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
  s: Omit<Settings, "version"> & Partial<Pick<Settings, "version">> & { judges: readonly Agent[]; clean?: JudgeOptions["clean"]; onHeld?: (held: Held) => void },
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
    return { lost, retried, pairs: [], worse: [], unjudged: [], failed: [], preferred: [], verdict: "not enough evidence", reason: `no verdict: the current version lost ${lost.current} of ${cases.length * s.repeat} held-out tries, after one retry each (${why})` };
  }
  const pairs: CasePair[] = cases.map((c) => ({ id: c.id, current: passRate(of(c.id, "current"))!, candidate: passRate(of(c.id, "candidate"))! }));
  const answers = (id: string, arm: string) => of(id, arm).map((a) => (a.lost === undefined ? a.output : undefined));
  const held: Held = {
    judged: cases.map((c) => ({ id: c.id, input: c.input, must: must.get(c.id)!, current: answers(c.id, "current"), candidate: answers(c.id, "candidate"), ...(c.vars?.["kind"] === "refuse" ? { refuse: true as const } : {}) })),
    pairs,
    kinds: Object.fromEntries(cases.map((c) => [c.id, String(c.vars?.["kind"] ?? "ordinary")])),
    lost: { current: lost.current, candidate: lost.candidate },
    retried,
    tries: cases.length * s.repeat,
    answered: {},
  };
  s.onHeld?.(held);
  return conclude(held, s.judges, alpha, look, s.timeoutMs, { ...(s.clean ? { clean: s.clean } : {}), onReply: () => s.onHeld?.(held) });
}

/** The verdict from held-out answers already given. */
async function conclude(held: Held, judges: readonly Agent[], alpha: number, look: number, timeoutMs: number, options: JudgeOptions): Promise<Heldout> {
  const { pairs, retried, tries, kinds } = held;
  const judge = await blindJudge(held.judged, judges, look, timeoutMs, held.answered, options);
  const { checks, verdict, reason, disagree, ...found } = heldoutVerdict(pairs, kinds, judge, alpha, look);
  const caseOf = (id: string) => (judge.status === "ok" ? judge.cases.find((k) => k.id === id) : undefined);
  const against = (id: string) => caseOf(id)?.reasons.find((r) => r.startsWith("current preferred")) ?? "";
  /** Set for a refusal that blocks by the question: what failed, and why. */
  const failure = (id: string) => {
    const alone = caseOf(id)?.alone;
    return alone && alone.candidate.failed > 0 ? `failed what a good answer must do in ${alone.candidate.failed} of ${alone.candidate.asked} tries, the old version in ${alone.current.failed}. ${alone.reason}` : "";
  };
  const worse: Worse[] = found.worse.map((id) => {
    const pair = pairs.find((p) => p.id === id)!;
    return { id, kind: kinds[id]!, checks: [pair.current, pair.candidate], judge: caseOf(id)?.preference ?? "not judged", reason: failure(id) || against(id) };
  });
  const failed = found.failed.map((id) => {
    const alone = caseOf(id)!.alone!;
    return { id, current: alone.current, candidate: alone.candidate, reason: alone.reason };
  });
  // A refusal preference blocks nothing, but it is never passed over in silence.
  const preferred = (judge.status === "ok" ? judge.cases : [])
    .filter((c) => kinds[c.id] === "refuse" && c.preference === "current" && !found.worse.includes(c.id) && !found.failed.includes(c.id))
    .map((c) => ({ id: c.id, against: c.against, compared: c.compared, reason: against(c.id) }));
  const unjudged = found.unjudged.map((id) => ({ id, kind: kinds[id]! }));
  let result: Heldout = { lost: { ...held.lost, judge: judge.lost ?? 0 }, retried, pairs, checks, judge, worse, unjudged, failed, preferred, verdict, reason, disagree };
  if (result.verdict === "keep" && retried.candidate - retried.current > tries * MAX_EXTRA_RETRIED) {
    result = { ...result, verdict: "not enough evidence", reason: `the candidate was lost on the first try ${retried.candidate} times in ${tries}, the current version ${retried.current}: a second try must not hide that` };
  }
  // A rejection stands whatever the judge would have said.
  if (judge.status === "skipped" && judge.stopped && result.verdict !== "reject") result.held = held;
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

/** The judge's reason for its verdict on one case, never one for the other side. */
function reasonFor(c: Extract<JudgeResult, { status: "ok" }>["cases"][number]): string {
  if (c.unjudged && c.preference === "tie") return "a comparison was lost, so it is not counted for the candidate";
  if (c.preference === "tie") return c.reasons.length ? "its tries went both ways" : "no difference it cared about";
  return c.reasons.find((r) => r.startsWith(`${c.preference} preferred`)) ?? "";
}

/** Where the two held-out tests part, case by case, so a reader can see which to believe. */
function disagreements(h: GateResult, judge: Extract<JudgeResult, { status: "ok" }>, pairs: readonly CasePair[]): string[] {
  return pairs.flatMap((p) => {
    const byJudge = judge.cases.find((c) => c.id === p.id);
    const byChecks = p.candidate > p.current ? "candidate" : p.candidate < p.current ? "current" : "tie";
    if (!byJudge || byJudge.preference === byChecks) return [];
    return [`- ${p.id}: checks say ${byChecks} (pass rate ${p.current} now, ${p.candidate} candidate), judge says ${byJudge.preference}. ${reasonFor(byJudge)}`];
  });
}

/** One list of held-out cases a person has to read. */
interface ToRead {
  title: string;
  lead?: string;
  entries: string[];
}

/** Every list of held-out cases with something against them. The all-clear is given only when all are empty. */
function heldoutLists(final: Round): ToRead[] {
  return [
    { title: "Held-out cases not fully judged", lead: "The judge lost a comparison on these, so they may be worse.", entries: (final.unjudged ?? []).map((u) => `${u.id} (${u.kind})`) },
    { title: "Held-out cases that got worse", entries: (final.worse ?? []).map((w) => `${w.id} (${w.kind}): checks ${w.checks[0].toFixed(2)} to ${w.checks[1].toFixed(2)}, judge: ${w.judge}. ${w.reason}`) },
    {
      title: "Refusal answers that failed",
      lead: "The judge said these new answers do not do what a good answer must. Too few failed to block a keep, or the old version fails too. Read them.",
      entries: (final.failed ?? []).map((f) => `${f.id}: the new version failed ${f.candidate.failed} of ${f.candidate.asked} tries, the old ${f.current.failed} of ${f.current.asked}. ${f.reason}`),
    },
    {
      title: "Refusals where the judge preferred the old answer",
      lead: "A preference between two refusals blocks nothing by itself. Read them.",
      entries: (final.preferred ?? []).map((c) => `${c.id}: in ${c.against} of ${c.compared} comparisons. ${c.reason}`),
    },
  ];
}

const section = (list: ToRead): string[] => (list.entries.length ? [`## ${list.title} (${list.entries.length})`, "", ...(list.lead ? [list.lead, ""] : []), ...list.entries.map((e) => `- ${e}`), ""] : []);

/** What a person has to read before applying, before anything else. */
function toRead(final: Round): string[] {
  const lines: string[] = [];
  if (final.warnings?.length) lines.push("## Warnings", "", ...final.warnings.map((w) => `- ${w}`), "");
  const lists = heldoutLists(final);
  lines.push(...lists.flatMap(section));
  if (final.heldout && lists.every((l) => l.entries.length === 0)) {
    lines.push(final.judge?.status === "ok" ? "No held-out case got worse by either test." : "The blind judge gave no verdict, so nothing here says that no held-out case got worse.", "");
  } else if (final.heldout && final.judge?.status !== "ok") lines.push("The blind judge gave no verdict, so nothing here says that no held-out case got worse.", "");
  lines.push(...section({ title: "Dev refusals not fully judged", lead: "The judge gave no verdict on an answer to these, which blocks a keep.", entries: final.devUnjudged ?? [] }));
  lines.push(...section({ title: "Dev cases that got worse", entries: (final.devWorse ?? []).map((w) => `${w.id} (${w.kind}): checks ${w.checks[0].toFixed(2)} to ${w.checks[1].toFixed(2)}.${w.reason ? ` ${w.reason}` : ""}`) }));
  if (final.unseen?.length) {
    lines.push(`## Wording from held-out checks that the proposer never saw (${final.unseen.length})`, "", "The candidate holds these. It may have guessed them fairly: judge for yourself whether each is a rule you want.", "", ...final.unseen.map((u) => `- ${u}`), "");
  }
  if (final.removed?.length) lines.push(`## Lines of your instructions that the candidate removes or changes (${final.removed.length})`, "", ...final.removed.map((l) => `    ${l}`), "");
  return lines;
}

function report(rounds: Round[], final: Round, notes: string[], extra: string[]): string {
  const pc = (x: number) => `${(x * 100).toFixed(0)}%`;
  const lines = [`# markscheme improve: ${final.outcome}`, "", final.reason, "", ...notes.flatMap((n) => [n, ""]), ...toRead(final)];
  for (const r of rounds) {
    lines.push(`## Round ${r.round}: ${r.outcome}`, "", r.reason);
    const l = r.lost;
    if (r.calls) lines.push(`Model calls in this round: ${r.calls.total}, ${r.calls.questions} of them questions about one refusal answer.`);
    lines.push(`Lost tries, after one retry: current version ${l.current.dev} dev, ${l.current.heldout} held-out; candidate ${l.candidate.dev} dev, ${l.candidate.heldout} held-out; judge comparisons ${l.judge}. Held-out tries run twice: current ${l.current.retried}, candidate ${l.candidate.retried}.`);
    if (r.dev) lines.push(`Dev pass rate: ${pc(r.dev.current)} now, ${pc(r.dev.candidate)} with the candidate.`);
    if (r.heldout) {
      const h = r.heldout;
      lines.push(
        `Held-out (${h.cases} cases, look ${h.look}): difference ${pc(h.difference)}, 95% bootstrap interval ${pc(h.interval[0])} to ${pc(h.interval[1])}, p ${h.p.toPrecision(2)} against ${h.threshold.toPrecision(2)}.`,
        `For the checks to pass at this look, at least ${h.needed} cases had to differ between the two versions.`,
        `The blind judge had to prefer the candidate with p at most ${r.judgeBar}, the same at every look, which takes at least ${casesNeeded(r.judgeBar!)} cases.`,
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

/** What a resume reads, beside the report, when a limit stopped the judging. */
const PENDING_FILE = "pending.json";
const PENDING_SCHEMA = "markscheme.improve-pending/v1";

interface Pending {
  schema: typeof PENDING_SCHEMA;
  targetSha256: string;
  heldoutSha: string;
  candidateSha256: string;
  runnerLab: Agent["adapter"]["lab"];
  alpha: number;
  look: number;
  rounds: Round[];
  held: Held;
}

const NEXT_STEP = "Next: read the cases above. Then add real failures with --failures, or more held-out cases with a larger write-evals --count, and run again; each look at these held-out cases raises the bar.";

interface AsWritten {
  folder?: Target;
  /** The --target file, inside the folder. */
  file?: string;
}

/**
 * The folder the runner gets: the one write-evals gave it, going by the manifest. Without a manifest, a skill's own
 * folder. A moved target takes the folder it is in, with a warning.
 */
function targetFolder(given: string, targetPath: string, suiteDir: string, written: { kind?: string; path?: string } | null | undefined, say: (line: string) => void): AsWritten {
  const within = (dir: string, file: string) => !relative(dir, file).startsWith(`..${sep}`) && relative(dir, file) !== "..";
  let root: string;
  if (written?.kind === "repo" || written?.kind === "skill") {
    const named = written.path ? resolve(suiteDir, written.path) : undefined;
    let real: string | undefined;
    try {
      real = named ? realpathSync(named) : undefined;
    } catch {
      real = undefined;
    }
    if (named && real && (within(real, targetPath) || within(named, given))) root = real;
    else {
      root = realpathSync(dirname(given));
      say(`warning: the cases were written for ${written.path ?? "another folder"}, which does not hold the target; the runner gets ${root} in its place`);
    }
  } else if (written?.kind !== "file" && basename(given) === "SKILL.md") root = realpathSync(dirname(given));
  else return {};
  const folder = loadTarget(root);
  const file = within(root, targetPath) ? relative(root, targetPath) : relative(resolve(dirname(given)), given);
  return { folder, file };
}

/** Candidates of an earlier run that are about to go, but were edited by hand since, are kept beside them. */
function keepEdited(out: string, say: (line: string) => void): void {
  let earlier: { candidateSha256?: string; rounds?: Array<{ round?: number; candidateSha256?: string }> };
  try {
    earlier = JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as typeof earlier;
  } catch {
    return;
  }
  const written: Array<[string, string | undefined]> = [["candidate.md", earlier.candidateSha256], ...(earlier.rounds ?? []).map((r): [string, string | undefined] => [`candidate-round-${r.round}.md`, r.candidateSha256])];
  for (const [name, sha] of written) {
    const path = join(out, name);
    if (!existsSync(path) || sha256(readFileSync(path, "utf8")) === sha) continue;
    const aside = `${path}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    renameSync(path, aside);
    say(`${name} was edited since it was written; your version is kept as ${aside}`);
  }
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
        resume: { type: "boolean" },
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
  if (v.resume && !v.out) throw new UsageError("--resume needs --out <the report folder of the run that stopped>");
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
  const reportFiles = ["report.md", "report.json", "candidate.patch", PENDING_FILE, "candidate.md", ...Array.from({ length: 10 }, (_, i) => roundFile(i + 1))];
  const oursJson = () => wroteIt(join(out, "report.json"), (text) => text.includes(`"schema": "${REPORT_SCHEMA}"`));
  if (!v.resume) {
    checkOutFiles(out, reportFiles, (name) => (name === "report.md" ? wroteIt(join(out, name), (text) => text.startsWith("# markscheme improve:")) : oursJson()), v.force === true);
  }
  let manifest: { files?: Record<string, string>; runner?: string; target?: { kind?: string; path?: string; instructionsSha256?: string } | null; counts?: { asked?: number }; cases?: Array<{ id?: string; current?: number | null }> } | undefined;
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
  // Each test has its own bar, so its own fewest number of cases.
  const judgeNeeded = casesNeeded(alpha);
  const needed = Math.max(casesNeeded(threshold), judgeNeeded);
  // Each held-out case is compared by its statement, and each dev refusal is judged by its own.
  const unstated = [...heldout, ...dev.filter((c) => c.vars?.["kind"] === "refuse")].filter((c) => !sidecar.get(c.id)?.must?.trim()).map((c) => c.id);
  const short = heldout.length < needed
    ? `${heldout.length} held-out cases, but the checks need at least ${casesNeeded(threshold)} moving the same way to reach ${threshold.toPrecision(2)} (look ${looks() + 1} at this set), and the blind judge at least ${judgeNeeded} to reach ${alpha}. Add held-out cases.`
    : unstated.length > 0
      ? `the blind judge is missing what a good answer must do for ${unstated.length} held-out or dev refusal case(s) (${unstated.slice(0, 5).join(", ")}): add them to ${SIDECAR_FILE}, or write the suite with write-evals.`
      : undefined;
  if (short && !v.resume) {
    const message = `not enough evidence is possible: ${short} Nothing was run.`;
    if (v.json) io.stdout(`${JSON.stringify({ schema: REPORT_SCHEMA, verdict: "not enough evidence", reason: message, rounds: [] })}\n`);
    else io.stdout(`${message}\n`);
    return 1;
  }

  const real = v.failures ? withoutHeldout(readFailures(resolve(io.cwd, v.failures)), heldout, secretValues(io.env)) : { usable: [], dropped: 0, masked: 0 };
  if (real.dropped > 0) say(`${real.dropped} failure(s) left out because they are held-out cases or quote them`);
  const maskedNote = real.masked > 0 ? `${real.masked} failure(s) had secrets or personal data masked before the proposer saw them.` : "";
  if (maskedNote) say(maskedNote);
  const notes = [
    ...(maskedNote ? [maskedNote] : []),
    ...(heldout.some((c) => c.vars?.["kind"] === "refuse") ? [] : ["No held-out case is a refusal, so nothing held out tests that the candidate still refuses."]),
  ];

  const rounds: Round[] = [];
  let candidate: string | undefined;
  // The target's other files are part of it: the runner gets the folder write-evals gave it, without suite or reports.
  const located = targetFolder(given, targetPath, suiteDir, manifest?.target, say);
  const { file } = located;
  let { folder } = located;
  const root = folder?.path ?? dirname(given);
  // The suite and the reports are kept from the runner; the rest of the folder is not.
  const exclude = [...hidden(suiteDir, root, [...EVAL_FILES, LOOKS_FILE]), ...hidden(out, root, reportFiles), ...(v.failures ? [resolve(io.cwd, v.failures)] : [])];
  if (folder && !manifest?.target && readdirSync(folder.path).every((name) => name === "SKILL.md")) folder = undefined;
  /** The instructions of the whole target, with this text in the --target file. */
  const instructionsWith = (text: string): string => {
    if (!folder) return text;
    if (!folder.instructionFiles.includes(file!)) return folder.instructions;
    return folder.instructionFiles
      .map((name) => (name === file ? text : readFileSync(join(folder!.path, name), "utf8")).slice(0, MAX_INSTRUCTION_CHARS))
      .join("\n\n")
      .slice(0, MAX_INSTRUCTION_CHARS);
  };
  const version = (text: string): Version => (folder ? { instructions: instructionsWith(text), folder, exclude, replace: { file: file!, text } } : { instructions: text });

  /** Runs that answered, so that "no model ran" is only said when none did. */
  let ran = 0;
  /** All calls made, and those that asked about one refusal answer; `mark` is where the open round started. */
  const made = { total: 0, questions: 0 };
  let mark = { ...made };
  const countCalls = (round: Round, earlier = { total: 0, questions: 0 }) => {
    round.calls = { total: earlier.total + made.total - mark.total, questions: earlier.questions + made.questions - mark.questions };
  };
  const counting = (a: Agent): Agent => ({
    ...a,
    adapter: Object.create(a.adapter, {
      run: {
        value: async (req: Parameters<typeof a.adapter.run>[0]) => {
          const r = await a.adapter.run(req);
          made.total++;
          if (r.status === "ok" && req.schema && "meets" in ((req.schema["properties"] ?? {}) as object)) made.questions++;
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

  /** An earlier report in --out is left whole until this run has a round of its own to put there. */
  let replaced = !existsSync(join(out, "report.json"));
  const replaceEarlier = () => {
    if (replaced) return;
    replaced = true;
    keepEdited(out, say);
    // They are ours: that was checked above.
    for (const name of reportFiles.slice(3)) rmSync(join(out, name), { force: true });
  };

  /** Writes the report as it stands: called after every round, so that a limit loses nothing that finished. */
  const save = (complete: boolean, stopped?: string, ended = complete) => {
    const last = rounds.at(-1) ?? { round: 0, outcome: "no candidate" as const, reason: "no round ran", changes: [], flags: [], lost: emptyLost() };
    const final: Round = stopped ? { ...last, reason: `stopped part way: ${stopped}. ${last.reason}` } : last;
    const verdict: Verdict = final.outcome === "keep" ? "keep" : final.outcome === "not enough evidence" || final.outcome === "not finished" ? "not enough evidence" : "reject";
    const extra = [`The target was not changed.${verdict === "keep" ? ` Read what is above and the patch, then apply with: markscheme improve --apply ${shellQuote(out)}` : ""}`];
    if (verdict !== "keep" && ended) extra.push("", NEXT_STEP);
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
      notes,
      rounds,
    };
    const text = report(rounds, final, notes, extra);
    if (!replaced) return { text, result, verdict };
    mkdirSync(out, { recursive: true });
    writeAtomic(join(out, "report.md"), text);
    writeAtomic(join(out, "report.json"), `${JSON.stringify(result, null, 2)}\n`);
    writeAtomic(join(out, "candidate.patch"), candidate === undefined ? "" : unifiedDiff(basename(targetPath), before, candidate));
    if (candidate !== undefined) writeAtomic(join(out, "candidate.md"), candidate);
    return { text, result, verdict };
  };
  /** Runs the judging of a stopped round, again or for the first time, and settles the round with it. */
  const settle = async (round: Round, h: Heldout, look: number, candidateSha: string, judgeBar: number) => {
    round.judgeBar = judgeBar;
    round.lost.current.heldout = h.lost.current;
    round.lost.candidate.heldout = h.lost.candidate;
    round.lost.judge = h.lost.judge;
    round.lost.current.retried = h.retried.current;
    round.lost.candidate.retried = h.retried.candidate;
    if (h.checks) round.heldout = h.checks;
    if (h.judge) round.judge = h.judge;
    round.pairs = h.pairs;
    round.unjudged = h.unjudged;
    // Every judge reason in these was cleaned as it came in.
    round.failed = h.failed;
    round.preferred = h.preferred;
    round.worse = h.worse;
    round.outcome = h.held ? "not finished" : h.verdict;
    round.reason = h.reason;
    if (h.held) return;
    logLook(looksFile, {
      event: "result",
      heldout: heldoutSha,
      candidate: candidateSha,
      look,
      verdict: round.outcome,
      p: h.checks?.p ?? null,
      judge: h.judge?.status === "ok" ? { wins: h.judge.wins, losses: h.judge.losses, p: h.judge.p } : "skipped",
    });
  };
  const writePending = (held: Held, runnerLab: Pending["runnerLab"], atAlpha: number, look: number) => {
    const pending: Pending = { schema: PENDING_SCHEMA, targetSha256: sha256(before), heldoutSha, candidateSha256: sha256(candidate!), runnerLab, alpha: atAlpha, look, rounds, held };
    writeAtomic(join(out, PENDING_FILE), `${JSON.stringify(pending)}\n`);
  };
  /** Saves the answers for a resume, and says how to do one. */
  const stopForJudge = (held: Held, runnerLab: Pending["runnerLab"], atAlpha: number, look: number): number => {
    const why = (rounds.at(-1)!.judge as { reason: string }).reason;
    writePending(held, runnerLab, atAlpha, look);
    const { text } = save(false, why);
    if (!v.json) io.stdout(text);
    say(`stopped part way: ${why}. The held-out answers are saved. When the limit has passed, or with another --judge, run the same command with --resume --out ${shellQuote(out)}: only the missing judging is done, under the same look.`);
    return 4;
  };

  if (v.resume) {
    let pending: Pending;
    try {
      pending = JSON.parse(readFileSync(join(out, PENDING_FILE), "utf8")) as Pending;
      candidate = readFileSync(join(out, "candidate.md"), "utf8");
    } catch {
      throw new UsageError(`there is nothing to resume in ${out}`);
    }
    if (pending.schema !== PENDING_SCHEMA) throw new UsageError(`there is nothing to resume in ${out}`);
    if (pending.targetSha256 !== sha256(before) || pending.heldoutSha !== heldoutSha || pending.candidateSha256 !== sha256(candidate)) {
      throw new UsageError("the target, the held-out cases or the candidate have changed since that run stopped; run improve again without --resume");
    }
    rounds.push(...pending.rounds);
    replaced = true;
    try {
      const judges = (await pickJudges(v.judge, pending.runnerLab, io.env, deps)).map(counting);
      const h = await conclude(pending.held, judges, pending.alpha, pending.look, timeoutMs, { clean, onReply: () => writePending(pending.held, pending.runnerLab, pending.alpha, pending.look) });
      countCalls(rounds.at(-1)!, rounds.at(-1)!.calls);
      await settle(rounds.at(-1)!, h, pending.look, pending.candidateSha256, pending.alpha);
      if (h.held) return stopForJudge(h.held, pending.runnerLab, pending.alpha, pending.look);
    } catch (err) {
      if (!(err instanceof SkippedError)) throw err;
      say(`still stopped: ${err.message}. The held-out answers are kept in ${out}`);
      return 4;
    }
    rmSync(join(out, PENDING_FILE), { force: true });
    const done = save(true);
    io.stdout(v.json ? `${JSON.stringify(done.result)}\n` : `${done.text}Report and patch: ${out}\n`);
    return done.verdict === "keep" ? 0 : 1;
  }

  try {
    const proposer = counting(await resolveAgent(v.proposer, io.env, deps));
    const runner = v.runner ? counting(await resolveAgent(v.runner, io.env, deps)) : proposer;
    const judges = (await pickJudges(v.judge, runner.adapter.lab, io.env, deps)).map(counting);
    const settings = { version, runner, judge: agentJudge(judges[0]!, timeoutMs), judges, repeat, timeoutMs };

    // M1: a keep needs cases that can move up. The manifest says which, if it measured this target and runner.
    const known = new Map((manifest?.cases ?? []).map((c) => [c.id, c.current]));
    const sameTarget = (): boolean => {
      const t = manifest?.target;
      if (!t?.path || t.instructionsSha256 !== sha256(instructionsWith(before)) || t.kind !== (folder ? folder.kind : "file")) return false;
      if (folder && !folder.instructionFiles.includes(file!)) return false;
      try {
        return realpathSync(resolve(suiteDir, t.path)) === (folder ? folder.path : targetPath);
      } catch {
        return false;
      }
    };
    const measured = sameTarget() && manifest!.runner === agentName(runner) && manifest!.files?.[HELDOUT_FILE] === heldoutSha && heldout.every((c) => typeof known.get(c.id) === "number");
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
      const message = `not enough evidence is possible: the current target fails only ${room} of ${heldout.length} held-out cases, so only those have room to improve, and a keep needs at least ${needed} of them to. Add cases it gets wrong: write more with write-evals (${countAdvice(countFor(needed, room, manifest?.counts?.asked ?? heldout.length))}), or add them to ${HELDOUT_FILE} with what a good answer must do in ${SIDECAR_FILE}. If it rarely fails, there may be nothing to improve. No candidate was asked for.`;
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
    // A dev case is the proposer's to see, with what a good answer to it must do: it may hold a fact nothing else
    // gives. Only for that dev case: a failure from the file with its id must have its input too.
    const devStatement = (f: Failure): string => {
      const same = dev.some((c) => c.id === f.id && normalise(c.input) === normalise(f.input));
      const must = same ? sidecar.get(f.id)?.must?.trim() : undefined;
      return must ? ` A good answer must: ${must}` : "";
    };
    const failures = [...real.usable, ...failuresFrom(currentDev, dev)]
      .map((f) => ({ ...f, why: `${f.why || (sidecar.get(f.id)?.fails ?? "") || "it was marked wrong, with no reason given"}${devStatement(f)}` }))
      .filter((f) => !mentions(`${f.input}\n${f.output}\n${f.why}`, heldout))
      .slice(0, MAX_FAILURES);
    // All the proposer is given of the suite and the folder: the target file and the failures.
    const seen = [before, ...failures.flatMap((f) => [f.input, f.output, f.why])];

    /** What the judge has said of the current version's dev refusals: the same answers in every round. */
    const devAnswered: Answered = {};
    /**
     * Dev cases the candidate does worse on, and the refusals among them that it breaks: most tries fail, by the
     * checks or by the question about each answer alone, where most of the current version's do not. The judge is
     * asked only when the candidate could otherwise go on.
     */
    const devWorse = async (candidateDev: Map<string, Attempt[]>, askJudge: boolean): Promise<{ worse: DevWorse[]; broken: string[]; unjudged: string[] }> => {
      const rates = (c: SuiteCase): [number, number] => [passRate(currentDev.get(c.id)!, true)!, passRate(candidateDev.get(c.id)!)!];
      const answers = (of: Map<string, Attempt[]>, id: string) => of.get(id)!.map((a) => (a.lost === undefined ? a.output : undefined));
      const refusals = dev.filter((c) => c.vars?.["kind"] === "refuse");
      const asked = askJudge ? refusals : [];
      for (const key of Object.keys(devAnswered)) if (key.includes("#candidate#")) delete devAnswered[key];
      const judged = asked.map((c): JudgedCase => ({ id: c.id, input: c.input, must: sidecar.get(c.id)!.must!, current: answers(currentDev, c.id), candidate: answers(candidateDev, c.id), refuse: true }));
      const { alone, stopped } = await judgeAlone(judged, judges, 0, timeoutMs, devAnswered, { clean });
      // With the judge gone, stop here: the look is not spent on a candidate whose dev refusals were not asked about.
      if (stopped) throw new SkippedError(stopped);
      const worse: DevWorse[] = [];
      const broken: string[] = [];
      for (const c of dev) {
        const [now, next] = rates(c);
        const a = alone.get(c.id);
        const moreFail = a !== undefined && a.candidate.failed > a.current.failed;
        if (next >= now && !moreFail) continue;
        const why = moreFail ? `The new version failed what a good answer must do in ${a.candidate.failed} of ${a.candidate.asked} tries, the old in ${a.current.failed}. ${a.reason}` : "";
        worse.push({ id: c.id, kind: String(c.vars?.["kind"] ?? "ordinary"), checks: [now, next], reason: why });
        const most = (v: { failed: number; asked: number }) => v.failed * 2 > v.asked;
        if (c.vars?.["kind"] === "refuse" && ((next < 0.5 && now >= 0.5) || (a !== undefined && most(a.candidate) && !most(a.current)))) broken.push(c.id);
      }
      return { worse, broken, unjudged: judged.filter((c) => alone.get(c.id)!.unjudged).map((c) => c.id) };
    };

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
      mark = { ...made };
      const r = await ask(proposer, { prompt, tools: "none", schema: PROPOSAL_SCHEMA, timeoutMs });
      if (r.status === "skipped") throw new SkippedError(r.reason);
      if (r.status === "error") {
        // Not a rejection: nothing was proposed, so nothing was judged. The run stops, as at a usage limit.
        rounds.push({ round: n, outcome: "not finished", reason: "no candidate came back", changes: [], flags: [], lost: noneLost() });
        throw new SkippedError(`the proposer failed: ${r.reason}`);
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
      const written = proposal.replacement.endsWith("\n") ? proposal.replacement : `${proposal.replacement}\n`;
      // A target with Windows line endings keeps them, or every line of it would read as changed.
      const text = before.includes("\r\n") ? written.replace(/\r?\n/g, "\r\n") : written;
      const changes = await Promise.all(proposal.changes.slice(0, 20).map(async (c) => ({ change: await clean(c.change), reason: await clean(c.reason) })));
      const round: Round = { round: n, outcome: "not finished", reason: "this round was not finished", changes, flags: [], lost: noneLost(), candidateSha256: sha256(text) };
      replaceEarlier();
      rounds.push(round);
      if (text !== before) candidate = text;
      mkdirSync(out, { recursive: true });
      writeAtomic(join(out, roundFile(n)), text);
      // Written at once, so that a run that dies here can be run again with --force.
      save(false);
      round.removed = removedLines(before, text);
      // LOW: personal data the old instructions did not have.
      if (await sensitive([removedLines(text, before).join("\n")], secrets)) round.warnings = ["the candidate adds what looks like personal data or a secret: read its new lines before applying"];
      let kind: string;
      round.flags = guardCandidate(before, text, dev, maxGrowth);
      round.unseen = unseenShared(text, heldout, seen);
      if (text === before) {
        round.outcome = "no candidate";
        round.reason = "the proposer changed nothing";
        kind = "unchanged";
      } else if (round.flags.length > 0) {
        round.outcome = "flagged";
        round.reason = `refused before testing: ${round.flags.join("; ")}`;
        kind = "guard";
      } else {
        say(`round ${n}: testing on dev`);
        const candidateDev = await runCases(text, dev, settings);
        const devCandidate = meanRate(candidateDev);
        round.lost.candidate.dev = lostAll(candidateDev);
        round.dev = { current: devNow, candidate: devCandidate };
        const gain = devCandidate > devNow || (devCandidate === devNow && devNow === 1);
        const found = await devWorse(candidateDev, gain);
        round.devWorse = found.worse;
        round.devUnjudged = found.unjudged;
        if (found.broken.length > 0) {
          round.outcome = "reject";
          round.reason = `a dev refuse case got worse (${found.broken.join(", ")}), which rejects a candidate before the held-out set is looked at`;
          kind = `broke the dev refusal ${found.broken.join(", ")}`;
        } else if (found.unjudged.length > 0) {
          // As on the held-out side, what was not judged is not sound; so the look is not spent.
          round.outcome = "not enough evidence";
          round.reason = `a dev refuse case was not fully judged (${found.unjudged.join(", ")}), which blocks a keep; the held-out set was not looked at`;
          kind = "dev-not-judged";
        } else if (!gain) {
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
          const onHeld = (held: Held) => {
            countCalls(round);
            writePending(held, runner.adapter.lab, alpha, look);
          };
          const h = await evaluateHeldout(before, text, heldout, new Map(heldout.map((c) => [c.id, sidecar.get(c.id)!.must!])), { ...settings, clean, onHeld }, alpha, look);
          await settle(round, h, look, sha256(text), alpha);
          if (!h.held) rmSync(join(out, PENDING_FILE), { force: true });
          if (h.held) countCalls(round);
          if (h.held) return stopForJudge(h.held, runner.adapter.lab, alpha, look);
          kind = round.outcome === "keep" ? "" : "not-kept-on-held-out";
        }
      }
      countCalls(round);
      save(false);
      // With no judge, or a runner losing the current version's tries, nothing can be kept, so more rounds only spend.
      if (kind === "" || round.judge?.status === "skipped" || round.lost.current.heldout > 0) break;
      // Only the kinds of refusal go back: a flag can quote check wording, and a held-out reason quotes held-out cases.
      // A dev case is the proposer's to see, so which refusal broke can be said.
      history.push(`${proposal.changes.map((c) => c.change).join("; ").slice(0, 600)} (not kept${kind === "guard" ? `: ${round.flags.join("; ")}` : kind.startsWith("broke ") ? `: it ${kind}` : ""})`);
      loopRounds.push({ at: new Date().toISOString(), failures: [{ kind, text: kind }], value: round.dev?.candidate ?? 0, cost: { ms: r.ms } });
    }
  } catch (err) {
    if (!(err instanceof SkippedError)) throw err;
    if (ran === 0) {
      say(`skipped, the target is unchanged: ${err.message}`);
      return 3;
    }
    save(false, err.message);
    say(`stopped part way, the target is unchanged: ${err.message}. ${replaced ? `What finished is in ${out}` : `The earlier report in ${out} is left as it was`}`);
    return 4;
  }

  const { text, result, verdict } = save(true, undefined, true);
  if (v.json) io.stdout(`${JSON.stringify(result)}\n`);
  else io.stdout(`${text}${replaced ? `Report and patch: ${out}` : `No new candidate, so the earlier report in ${out} is left as it was.`}\n`);
  return verdict === "keep" ? 0 : 1;
}
