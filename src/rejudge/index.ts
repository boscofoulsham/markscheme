// markscheme rejudge: judges the llm-rubric checks of an earlier run again, from the outputs that results.json
// stored, evaluates the other checks again from the same outputs (see src/rejudge/recheck.ts), and recomputes the
// score, reliability and verdict. It runs no agent code, so it can run in a CI job that holds the judge key while
// the agent ran in another job that held no secret.
//
// The suite file gives each check's assertion, weight and judged flag, each rubric's text and name, and the
// calibration gate. Before any judge call, src/rejudge/match.ts checks that the results cover the suite exactly
// (every case, attempt and check), or rejudge stops.

import { evaluateAssertion, type AssertionContext } from "../assertions.ts";
import { maskLeakedAttempt } from "../assertions/memory.ts";
import type { CalibrationGate } from "../assertions/rubric.ts";
import { isTrajectoryType } from "../assertions/trajectory.ts";
import { DEFAULT_CONCURRENCY, MAX_OUTPUT_BYTES } from "../runner.ts";
import { mapLimit } from "../util/concurrency.ts";
import type { CaseResult, CheckResult, Judge, RunResult, SuiteCase, SuiteConfig } from "../types.ts";
import { planRun, type PlannedCase, type Slot } from "./match.ts";
import { checkId, keptFromResults, lowerOf, outputWasMasked, withSuiteFields } from "./recheck.ts";
import { rescoreCase, rescoreRun } from "./rescore.ts";
import { loadAttemptTraces, type AttemptTraces, type TraceDirs } from "./traces.ts";

export { loadResults, parseResults } from "./load.ts";
export { expectedAttempts, planCase, planRun, suiteAttempts } from "./match.ts";
export { FROM_RESULTS_NOTE, lowerOf } from "./recheck.ts";
export { failureReasonsFor, rescoreCase, rescoreRun, type Gates } from "./rescore.ts";
export { MAX_TRACE_FILES_PER_ATTEMPT, resolveStoredTrace, type TraceDirs } from "./traces.ts";

export interface RejudgeOptions {
  judge: Judge;
  /** The suite's calibration gate, when it sets judge.require_calibration. */
  gate?: CalibrationGate;
  /** Fail the run when a judged check is skipped (--require-judge or the suite's require_judge). */
  requireJudge: boolean;
  /**
   * Where stored trace paths are relative to. Without it, trajectory checks that read trace files keep the status
   * results.json gives them, with a note in their message.
   */
  traceDirs?: TraceDirs;
}

export interface RejudgeOutcome {
  run: RunResult;
  /** llm-rubric checks sent to the judge again. */
  rejudged: number;
  /** llm-rubric checks kept as they were, because the agent's attempt failed before any check ran. */
  kept: number;
  /** Other checks evaluated again from the stored output, exit code and (for trajectory checks) trace files. */
  recomputed: number;
  /** Trajectory checks whose status was taken from results.json, because rejudge could not read their trace files. */
  fromResults: number;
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

/** One attempt as results.json stored it: the stored attempt when the case ran more than once (planCase checked it is there), otherwise the case. */
function storedAttempt(c: CaseResult, attempt: number): StoredAttempt {
  const a = c.attempts?.[attempt - 1] ?? c;
  return { output: a.output, exitCode: a.exitCode, truncated: a.outputTruncated === true, durationMs: a.durationMs, traceFiles: a.traceFiles ?? [] };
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
  kept: number;
  recomputed: number;
  fromResults: number;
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
  /** The runner masked the stored output, so it is not the output the checks saw. */
  masked: boolean;
  /** The attempt's traces read again, or null when rejudge could not read them. */
  traces: AttemptTraces | null;
}

/** The check that stands for one slot, and which count it adds to. */
async function decideCheck(slot: Slot, plan: AttemptPlan, ctx: Omit<AssertionContext, "index">, opts: RejudgeOptions): Promise<[CheckResult, keyof Counts | null]> {
  const { c } = plan;
  const repeated = c.attempts === undefined ? null : slot.attempt;
  const stored = withSuiteFields(slot.check, slot.assertion, checkId(c.caseId, slot.assertion, slot.index, repeated), repeated);
  if (slot.assertion.type === "llm-rubric") {
    if (attemptFailed(slot.check)) return [stored, "kept"];
    const judgeCtx: Omit<AssertionContext, "index"> = { ...ctx, judge: opts.judge };
    if (opts.gate !== undefined) judgeCtx.calibration = opts.gate;
    return [await evaluateAgain(slot, c, judgeCtx), "rejudged"];
  }
  if (plan.failed) return [stored, null];
  const trajectory = isTrajectoryType(slot.assertion.type);
  if (trajectory && plan.traces === null) return [keptFromResults(stored), "fromResults"];
  const recomputed = await evaluateAgain(slot, c, ctx);
  return [trajectory || plan.masked ? lowerOf(stored, recomputed) : recomputed, "recomputed"];
}

async function decideAttempt(plan: AttemptPlan, counts: Counts, opts: RejudgeOptions): Promise<CheckResult[]> {
  const ctx = attemptContext(plan.c, plan.suiteCase, plan.stored, plan.traces);
  const checks: CheckResult[] = [];
  for (const slot of plan.slots) {
    const [check, counted] = await decideCheck(slot, plan, ctx, opts);
    if (counted !== null) counts[counted]++;
    checks.push(check);
  }
  // As the runner does: when a privacy-leak check did not pass, mask what it finds in every other check's message.
  const privacyValues = plan.suiteCase.assert.filter((a) => a.type === "privacy-leak").map((a) => a.value);
  return maskLeakedAttempt(privacyValues, plan.stored.output, checks).checks;
}

async function planAttempt(slots: Slot[], c: CaseResult, suiteCase: SuiteCase, attempt: number, opts: RejudgeOptions): Promise<AttemptPlan> {
  const stored = storedAttempt(c, attempt);
  const failed = slots.length > 0 && slots.every((s) => attemptFailed(s.check));
  const needsTraces = !failed && slots.some((s) => isTrajectoryType(s.assertion.type));
  const traces = needsTraces ? await loadAttemptTraces(suiteCase, stored.traceFiles, opts.traceDirs) : null;
  return { slots, c, suiteCase, stored, failed, masked: outputWasMasked(slots.map((s) => s.check)), traces };
}

async function rejudgeCase({ c, suiteCase, groups }: PlannedCase, opts: RejudgeOptions): Promise<CaseOutcome> {
  const counts: Counts = { rejudged: 0, kept: 0, recomputed: 0, fromResults: 0 };
  const perAttempt: CheckResult[][] = [];
  for (const [i, slots] of groups.entries()) {
    const plan = await planAttempt(slots, c, suiteCase, i + 1, opts);
    perAttempt.push(await decideAttempt(plan, counts, opts));
  }
  return { result: rescoreCase(c, perAttempt), ...counts };
}

const total = (outcomes: readonly CaseOutcome[], key: keyof Counts) => outcomes.reduce((sum, o) => sum + o[key], 0);

/**
 * Judges every llm-rubric check of `run` again with `opts.judge`, evaluates every other check again from the stored
 * output, exit code and trace files (see src/rejudge/recheck.ts), and recomputes the summary, reliability and
 * verdict with the suite's threshold. Weights and judged flags come from the suite file. Throws a UsageError when the
 * results do not cover the suite exactly (see planRun). Every case is matched before the first judge call, so a
 * mismatch costs nothing. Runs no command.
 */
export async function rejudgeRun(run: RunResult, config: SuiteConfig, opts: RejudgeOptions): Promise<RejudgeOutcome> {
  const planned = planRun(run, config);
  const outcomes = await mapLimit(planned, DEFAULT_CONCURRENCY, (p) => rejudgeCase(p, opts));
  const rescored = rescoreRun(
    run,
    outcomes.map((o) => o.result),
    { threshold: config.threshold, requireJudge: opts.requireJudge },
    opts.judge,
  );
  if (config.badge !== undefined) rescored.badgeMetric = config.badge;
  return {
    run: rescored,
    rejudged: total(outcomes, "rejudged"),
    kept: total(outcomes, "kept"),
    recomputed: total(outcomes, "recomputed"),
    fromResults: total(outcomes, "fromResults"),
  };
}
