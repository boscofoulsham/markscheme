// markscheme rejudge: judges the llm-rubric checks of an earlier run again, from the outputs that results.json
// stored, evaluates the other checks again from the same outputs (see src/rejudge/recheck.ts), and recomputes the
// score, reliability, usage and verdict. It runs no agent code, so it can run in a CI job that holds the judge key
// while the agent ran in another job that held no secret.
//
// The suite file gives each check's assertion, weight and judged flag, each rubric's text and name, the
// calibration gate and the badge metric. The attempt counts come from the suite file and the --repeat given to
// rejudge, never from results.json.
//
// The stored outputs are the copies results.json holds, with secrets redacted to "***". The judge sees those copies,
// and the other checks are decided on them as src/rejudge/recheck.ts describes. Before any judge call, src/rejudge/match.ts checks that the results cover the suite exactly
// (every case, attempt and check), or rejudge stops.

import { evaluateAssertion, type AssertionContext } from "../assertions.ts";
import { maskLeakedAttempt } from "../assertions/memory.ts";
import type { CalibrationGate } from "../assertions/rubric.ts";
import { isTrajectoryType } from "../assertions/trajectory.ts";
import { usageFromTraces } from "../reliability/index.ts";
import { DEFAULT_CONCURRENCY, MAX_OUTPUT_BYTES } from "../runner.ts";
import { mapLimit } from "../util/concurrency.ts";
import type { AttemptResult, CaseResult, CheckResult, Judge, RunResult, SuiteCase, SuiteConfig, Usage } from "../types.ts";
import { planRun, type PlannedCase, type Slot } from "./match.ts";
import {
  checkId,
  checkOnHiddenOutput,
  hidesText,
  keptFromResults,
  leakNotCheckedAgain,
  lowerOf,
  notReadAgain,
  outputWasMasked,
  withRunnerNote,
  withSuiteFields,
} from "./recheck.ts";
import { rescoreCase, rescoreRun } from "./rescore.ts";
import { loadAttemptTraces, type AttemptTraces, type TraceDirs, type TraceLoad } from "./traces.ts";

export { loadResults, parseResults } from "./load.ts";
export { expectedAttempts, planCase, planRun, suiteAttempts } from "./match.ts";
export {
  checkOnHiddenOutput,
  FROM_RESULTS_NOTE,
  HIDDEN_FAILS_ON_COPY,
  hidesText,
  leakNotCheckedAgain,
  lowerOf,
  notReadAgain,
  outputWasMasked,
  type HiddenOutputCheck,
} from "./recheck.ts";
export { failureReasonsFor, rescoreCase, rescoreRun, type Gates } from "./rescore.ts";
export { loadAttemptTraces, MAX_TRACE_FILES_PER_ATTEMPT, resolveStoredTrace, type TraceDirs, type TraceLoad } from "./traces.ts";

export interface RejudgeOptions {
  judge: Judge;
  /** The suite's calibration gate, when it sets judge.require_calibration. */
  gate?: CalibrationGate;
  /** Fail the run when a judged check is skipped (--require-judge or the suite's require_judge). */
  requireJudge: boolean;
  /**
   * Where stored trace paths are relative to (the CLI always gives it). A stored trace file that is not a trace file
   * inside one of these folders makes the attempt's trajectory checks errors and leaves its usage out. Without it,
   * trajectory checks that read trace files keep the status results.json gives them, with a note in their message,
   * and the usage of an attempt with trace files is left out.
   */
  traceDirs?: TraceDirs;
  /**
   * The --repeat the run was given, if any: it replaces the suite's repeat as `run --repeat` does. The repeatOverride
   * in results.json must agree with it (see planRun), so the agent's job cannot drop attempts by writing its own.
   */
  repeat?: number;
}

export interface RejudgeOutcome {
  run: RunResult;
  /** llm-rubric checks sent to the judge again. */
  rejudged: number;
  /** Of those, the ones judged on a stored output that hides text as "***" (see hidesText). */
  judgedOnHidden: number;
  /** llm-rubric checks kept as they were, because the agent's attempt failed before any check ran. */
  kept: number;
  /**
   * Other checks evaluated again from the stored output, exit code and (for trajectory checks) trace files, and
   * decided as the lower of the stored and recomputed result. The ones that became errors because they could not be
   * confirmed are counted in `unconfirmed` instead.
   */
  recomputed: number;
  /** Trajectory checks whose status was taken from results.json, because rejudgeRun was given no traceDirs. */
  fromResults: number;
  /**
   * Checks rejudge could not evaluate again: trajectory checks whose stored trace files it could not find (they become
   * errors), and privacy-leak checks on a masked output (a stored fail or error is kept, anything else becomes an error).
   */
  notCheckedAgain: number;
  /**
   * Other checks evaluated again that passed in the run but fail on a stored output that hides text as "***", so they
   * became errors (see checkOnHiddenOutput). A check the run failed is never one of them: it stays failed.
   */
  unconfirmed: number;
  /** Other checks kept as the errors they were, because the agent's attempt failed before any check ran. */
  otherKept: number;
  /**
   * Attempts whose usage (tokens, cost, latency) the runner records but rejudge could not work out again, because
   * their trace files could not be read again. Their usage is left out of the rejudged results.
   */
  usageLeftOut: number;
}

/**
 * The line markscheme rejudge prints about the checks it does not send to a judge. Its parts add up to every such
 * check: those evaluated again (with how many of them could not be confirmed), those taken from results.json, those
 * that could not be checked again, and those kept because the agent's attempt failed.
 */
export function otherChecksLine(n: Pick<RejudgeOutcome, "recomputed" | "unconfirmed" | "fromResults" | "notCheckedAgain" | "otherKept">): string {
  const again = n.recomputed + n.unconfirmed;
  const all = again + n.fromResults + n.notCheckedAgain + n.otherKept;
  const checked = again === all ? `checked ${again} other check${again === 1 ? "" : "s"} again` : `checked ${again} of ${all} other check${all === 1 ? "" : "s"} again`;
  const parts = [`markscheme: ${checked} on the stored outputs`];
  if (n.unconfirmed > 0) parts[0] += ` (${n.unconfirmed} of them could not be confirmed)`;
  if (n.fromResults > 0) parts.push(`${n.fromResults} taken from results.json`);
  if (n.notCheckedAgain > 0) parts.push(`${n.notCheckedAgain} could not be checked again`);
  if (n.otherKept > 0) parts.push(`${n.otherKept} kept as ${n.otherKept === 1 ? "an error" : "errors"} because the agent's attempt failed`);
  return `${parts.join("; ")}\n`;
}

/**
 * True when a check never reached the judge because the agent's attempt failed (timed out, could not start, or its
 * trace folder could not be prepared). The runner then writes an error with no details, beyond the attempt number
 * on repeated runs. Judging the partial output of such an attempt would hide the failure, so the error is kept.
 */
export function attemptFailed(check: CheckResult): boolean {
  return check.status === "error" && Object.keys(check.details ?? {}).every((key) => key === "attempt");
}

/** What results.json stored for one attempt: the inputs rejudge evaluates the checks on. */
interface StoredAttempt {
  output: string;
  exitCode: number | null;
  truncated: boolean;
  durationMs: number;
  traceFiles: string[];
}

/**
 * One attempt as results.json stored it: the stored attempt when the case ran more than once (planCase checked it is
 * there), otherwise the case. A duration that is negative or not a finite number counts as 0, and a fixed-output case,
 * which runs no command, always has 0, as in the run.
 */
function storedAttempt(c: CaseResult, suiteCase: SuiteCase, attempt: number): StoredAttempt {
  const a = c.attempts?.[attempt - 1] ?? c;
  const durationMs = suiteCase.output === undefined ? saneDuration(a.durationMs) : 0;
  return { output: a.output, exitCode: a.exitCode, truncated: a.outputTruncated === true, durationMs, traceFiles: a.traceFiles ?? [] };
}

/** The context the runner gives every check of an attempt, built from what results.json stored. */
function attemptContext(c: CaseResult, suiteCase: SuiteCase, stored: StoredAttempt, traces: AttemptTraces | null): Omit<AssertionContext, "index"> {
  // A fixed-output case (`output:` in the suite) is checked against the suite's own copy, which the agent's job
  // cannot change, never against the copy in results.json. The runner gives such a case no exit code.
  const fixed = suiteCase.output !== undefined;
  const ctx: Omit<AssertionContext, "index"> = {
    caseId: c.caseId,
    output: fixed ? (suiteCase.output as string) : stored.output,
    exitCode: fixed ? null : stored.exitCode,
    input: suiteCase.input,
  };
  // The runner cut this output, so a check that needs it whole errors again, as it did in the run.
  if (stored.truncated && !fixed) ctx.outputCutAtBytes = MAX_OUTPUT_BYTES;
  if (usesTraces(suiteCase) || c.attempts !== undefined) ctx.durationMs = stored.durationMs;
  if (traces !== null) {
    ctx.traces = traces.traces;
    if (traces.errors.length > 0) ctx.traceErrors = traces.errors;
    if (traces.notes.length > 0) ctx.traceNotes = traces.notes;
  }
  return ctx;
}

function usesTraces(suiteCase: SuiteCase): boolean {
  return suiteCase.traces !== undefined || suiteCase.assert.some((a) => isTrajectoryType(a.type));
}

/** Evaluates one check again, with the id and attempt details the runner gives repeated checks. */
async function evaluateAgain(slot: Slot, c: CaseResult, ctx: Omit<AssertionContext, "index">): Promise<CheckResult> {
  const check = await evaluateAssertion(slot.assertion, { ...ctx, index: slot.index });
  return c.attempts === undefined ? check : withSuiteFields(check, slot.assertion, checkId(c.caseId, slot.assertion, slot.index, slot.attempt), slot.attempt);
}

interface Counts {
  rejudged: number;
  judgedOnHidden: number;
  kept: number;
  recomputed: number;
  fromResults: number;
  notCheckedAgain: number;
  unconfirmed: number;
  otherKept: number;
  usageLeftOut: number;
}

interface CaseOutcome extends Counts {
  result: CaseResult;
}

/** One attempt's stored checks with the inputs rejudge has for them. */
interface AttemptPlan {
  slots: Slot[];
  c: CaseResult;
  suiteCase: SuiteCase;
  stored: StoredAttempt;
  /** Every check is the error the runner writes when the attempt itself failed, so no check ran on its output. */
  failed: boolean;
  /** The runner masked the stored output, so it is not the output the checks saw (see outputWasMasked). */
  masked: boolean;
  /** The checks see a stored output with text hidden by redaction or masking (see hidesText), not a fixed output. */
  hidden: boolean;
  /**
   * The attempt's traces read again, or why they were not. null when the run read none: the case reads no traces (see
   * readsTraces), or the attempt failed before its checks ran.
   */
  traces: TraceLoad | null;
}

/** The check that stands for one slot, and which counts it adds to. */
async function decideCheck(slot: Slot, plan: AttemptPlan, ctx: Omit<AssertionContext, "index">, opts: RejudgeOptions): Promise<[CheckResult, (keyof Counts)[]]> {
  const { c } = plan;
  const repeated = c.attempts === undefined ? null : slot.attempt;
  const stored = withSuiteFields(slot.check, slot.assertion, checkId(c.caseId, slot.assertion, slot.index, repeated), repeated);
  if (slot.assertion.type === "llm-rubric") {
    if (attemptFailed(slot.check)) return [stored, ["kept"]];
    const judgeCtx: Omit<AssertionContext, "index"> = { ...ctx, judge: opts.judge };
    if (opts.gate !== undefined) judgeCtx.calibration = opts.gate;
    // The judge sees the stored copy, hidden text and all: there is no earlier judged result to compare it with.
    return [await evaluateAgain(slot, c, judgeCtx), plan.hidden ? ["rejudged", "judgedOnHidden"] : ["rejudged"]];
  }
  return decideOtherCheck(slot, plan, ctx, stored);
}

/** A check that is not judged: kept, evaluated again, or made an error, with the count it adds to. */
async function decideOtherCheck(slot: Slot, plan: AttemptPlan, ctx: Omit<AssertionContext, "index">, stored: CheckResult): Promise<[CheckResult, (keyof Counts)[]]> {
  if (plan.failed) return [stored, ["otherKept"]];
  if (plan.masked && slot.assertion.type === "privacy-leak") return [leakNotCheckedAgain(stored), ["notCheckedAgain"]];
  const trajectory = isTrajectoryType(slot.assertion.type);
  if (trajectory && plan.traces?.status === "no-folders") return [keptFromResults(stored), ["fromResults"]];
  if (trajectory && plan.traces?.status === "unreadable") return [notReadAgain(stored, plan.traces.problem), ["notCheckedAgain"]];
  const recomputed = await evaluateAgain(slot, plan.c, ctx);
  // A privacy-leak check reaches this point only on an output that is not masked, and is decided like any other.
  if (!plan.hidden) return [lowerOf(stored, recomputed), ["recomputed"]];
  const decided = checkOnHiddenOutput(stored, recomputed);
  return [decided.check, [decided.confirmed ? "recomputed" : "unconfirmed"]];
}

/** The attempt's checks decided again, and the output to publish: for a fixed-output case, the suite's copy, masked as the runner masks it. */
async function decideAttempt(plan: AttemptPlan, counts: Counts, opts: RejudgeOptions): Promise<{ output: string; checks: CheckResult[] }> {
  const traces = plan.traces?.status === "read" ? plan.traces.traces : null;
  const ctx = attemptContext(plan.c, plan.suiteCase, plan.stored, traces);
  const checks: CheckResult[] = [];
  for (const slot of plan.slots) {
    const [check, counted] = await decideCheck(slot, plan, ctx, opts);
    for (const key of counted) counts[key]++;
    checks.push(withRunnerNote(check, slot.check));
  }
  // As the runner does: when a privacy-leak check did not pass, mask what it finds in every other check's message.
  const privacyValues = plan.suiteCase.assert.filter((a) => a.type === "privacy-leak").map((a) => a.value);
  return maskLeakedAttempt(privacyValues, plan.suiteCase.output ?? plan.stored.output, checks);
}

/**
 * True when the checks of this attempt see an output the runner masked (see outputWasMasked). A fixed-output case is
 * checked against the suite's own copy, which is never masked.
 */
function maskedOutput(slots: readonly Slot[], suiteCase: SuiteCase): boolean {
  return suiteCase.output === undefined && outputWasMasked(slots.map((s) => s.check));
}

/**
 * True when the runner reads traces for the attempts of this case and records their usage (see runCase in
 * src/runner.ts): the case reads traces, or it runs more than once, so each attempt gets a trace folder.
 */
function readsTraces(suiteCase: SuiteCase, attempts: number): boolean {
  return usesTraces(suiteCase) || attempts > 1;
}

async function planAttempt(slots: Slot[], c: CaseResult, suiteCase: SuiteCase, attempt: number, withTraces: boolean, opts: RejudgeOptions): Promise<AttemptPlan> {
  const stored = storedAttempt(c, suiteCase, attempt);
  const failed = slots.length > 0 && slots.every((s) => attemptFailed(s.check));
  // An attempt that failed before its checks ran read no traces in the run, so none are read here either.
  const traces = withTraces && !failed ? await loadAttemptTraces(suiteCase, stored.traceFiles, opts.traceDirs) : null;
  const masked = maskedOutput(slots, suiteCase);
  // A fixed-output case is checked against the suite's own copy, which nothing hides.
  const hidden = suiteCase.output === undefined && (masked || hidesText(stored.output));
  return { slots, c, suiteCase, stored, failed, masked, hidden, traces };
}

/**
 * An attempt's usage worked out again as the runner works it out: from the traces read again, or none for an attempt
 * that failed before its checks ran, with the stored duration as the latency when the traces give no timing. null when
 * the trace files could not be read again, so results.json would be the only source.
 */
function usageAgain(plan: AttemptPlan): Usage | null {
  if (plan.traces === null) return usageFromTraces([], plan.stored.durationMs);
  return plan.traces.status === "read" ? usageFromTraces(plan.traces.traces.traces, plan.stored.durationMs) : null;
}

async function rejudgeCase({ c, suiteCase, groups }: PlannedCase, opts: RejudgeOptions): Promise<CaseOutcome> {
  const counts: Counts = {
    rejudged: 0,
    judgedOnHidden: 0,
    kept: 0,
    recomputed: 0,
    fromResults: 0,
    notCheckedAgain: 0,
    unconfirmed: 0,
    otherKept: 0,
    usageLeftOut: 0,
  };
  const withTraces = readsTraces(suiteCase, groups.length);
  const perAttempt: CheckResult[][] = [];
  const usage: (Usage | null)[] = [];
  const files: (string[] | undefined)[] = [];
  const outputs: string[] = [];
  for (const [i, slots] of groups.entries()) {
    const plan = await planAttempt(slots, c, suiteCase, i + 1, withTraces, opts);
    const decided = await decideAttempt(plan, counts, opts);
    perAttempt.push(decided.checks);
    outputs.push(decided.output);
    files.push(plan.traces?.status === "read" ? plan.traces.traces.files : undefined);
    if (!withTraces) continue;
    const again = usageAgain(plan);
    if (again === null) counts.usageLeftOut++;
    usage.push(again);
  }
  // The input shown beside the output is the suite's, the one the checks ran against, never the copy in results.json.
  const shown = suiteCase.output === undefined ? withSaneDurations({ ...c, input: suiteCase.input }) : fixedOutputCase(c, suiteCase.input, outputs, files);
  return { result: rescoreCase(shown, perAttempt, usage), ...counts };
}

/** A duration as published: one that is negative or not a finite number becomes 0, as storedAttempt reads it. */
const saneDuration = (d: unknown): number => (typeof d === "number" && Number.isFinite(d) && d >= 0 ? d : 0);

/** The case with every stored duration made sane, so the published results never show a negative time. */
function withSaneDurations(c: CaseResult): CaseResult {
  const result: CaseResult = { ...c, durationMs: saneDuration(c.durationMs) };
  if (c.attempts !== undefined) result.attempts = c.attempts.map((a) => ({ ...a, durationMs: saneDuration(a.durationMs) }));
  return result;
}

/**
 * A fixed-output case as the runner writes it: the suite's output (masked where a privacy-leak check failed), no exit code, no duration and the trace files
 * read again, never what results.json stored, so the published results and report show only what was checked.
 * Trace files that could not be listed again are left out.
 */
function fixedOutputCase(c: CaseResult, input: string, outputs: readonly string[], files: readonly (string[] | undefined)[]): CaseResult {
  const fixed = <T extends AttemptResult | CaseResult>(a: T, output: string, read: string[] | undefined): T => {
    const out: T = { ...a, output, exitCode: null, durationMs: 0 };
    delete out.outputTruncated;
    delete out.traceFiles;
    if (read !== undefined && read.length > 0) out.traceFiles = read;
    return out;
  };
  const result = fixed({ ...c, input }, outputs[0] ?? "", files[0]);
  if (c.attempts !== undefined) result.attempts = c.attempts.map((a, i) => fixed(a, outputs[i] ?? "", files[i]));
  return result;
}

const total = (outcomes: readonly CaseOutcome[], key: keyof Counts) => outcomes.reduce((sum, o) => sum + o[key], 0);

/**
 * Judges every llm-rubric check of `run` again with `opts.judge`, evaluates every other check again from the stored
 * output, exit code and trace files (see src/rejudge/recheck.ts), works out usage again from the trace files, and
 * recomputes the summary, reliability and verdict with the suite's threshold. Weights, judged flags and the badge
 * metric come from the suite file, and the recorded --repeat from `opts.repeat`. Throws a UsageError when the results do not cover the suite exactly (see
 * planRun). Every case is matched before the first judge call, so a mismatch costs nothing. Runs no command.
 */
export async function rejudgeRun(run: RunResult, config: SuiteConfig, opts: RejudgeOptions): Promise<RejudgeOutcome> {
  const planned = planRun(run, config, opts.repeat);
  const outcomes = await mapLimit(planned, DEFAULT_CONCURRENCY, (p) => rejudgeCase(p, opts));
  const rescored = rescoreRun(
    run,
    outcomes.map((o) => o.result),
    { threshold: config.threshold, requireJudge: opts.requireJudge },
    opts.judge,
  );
  // Both come from trusted inputs only, never from results.json.
  if (config.badge === undefined) delete rescored.badgeMetric;
  else rescored.badgeMetric = config.badge;
  if (opts.repeat === undefined) delete rescored.repeatOverride;
  else rescored.repeatOverride = opts.repeat;
  return {
    run: rescored,
    rejudged: total(outcomes, "rejudged"),
    judgedOnHidden: total(outcomes, "judgedOnHidden"),
    kept: total(outcomes, "kept"),
    recomputed: total(outcomes, "recomputed"),
    fromResults: total(outcomes, "fromResults"),
    notCheckedAgain: total(outcomes, "notCheckedAgain"),
    unconfirmed: total(outcomes, "unconfirmed"),
    otherKept: total(outcomes, "otherKept"),
    usageLeftOut: total(outcomes, "usageLeftOut"),
  };
}
