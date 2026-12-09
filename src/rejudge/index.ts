// markscheme rejudge: judges the llm-rubric checks of an earlier run again, from the case inputs and outputs that
// results.json stored, and recomputes the score, reliability and verdict. It runs no agent code, so it can run in a
// CI job that holds the judge key while the agent ran in another job that held no secret.
//
// The suite file gives each rubric's text, name and the calibration gate. Before any judge call, src/rejudge/match.ts
// checks that the results cover the suite exactly (every case, attempt and check), or rejudge stops.

import { evaluateAssertion, type AssertionContext } from "../assertions.ts";
import { MAX_OUTPUT_BYTES } from "../runner.ts";
import type { CalibrationGate } from "../assertions/rubric.ts";
import { DEFAULT_CONCURRENCY } from "../runner.ts";
import { mapLimit } from "../util/concurrency.ts";
import type { CaseResult, CheckResult, Judge, RunResult, SuiteConfig } from "../types.ts";
import { planRun, type PlannedCase, type Slot } from "./match.ts";
import { rescoreCase, rescoreRun } from "./rescore.ts";

export { loadResults, parseResults } from "./load.ts";
export { expectedAttempts, planCase, planRun, suiteAttempts } from "./match.ts";
export { failureReasonsFor, rescoreCase, rescoreRun, type Gates } from "./rescore.ts";

export interface RejudgeOptions {
  judge: Judge;
  /** The suite's calibration gate, when it sets judge.require_calibration. */
  gate?: CalibrationGate;
  /** Fail the run when a judged check is skipped (--require-judge or the suite's require_judge). */
  requireJudge: boolean;
}

export interface RejudgeOutcome {
  run: RunResult;
  /** llm-rubric checks sent to the judge again. */
  rejudged: number;
  /** llm-rubric checks kept as they were, because the agent's attempt failed before any check ran. */
  kept: number;
}

/**
 * True when a check never reached the judge because the agent's attempt failed (timed out, could not start, or its
 * trace folder could not be prepared). The runner then writes an error with no details, beyond the attempt number
 * on repeated runs. Judging the partial output of such an attempt would hide the failure, so the error is kept.
 */
export function attemptFailed(check: CheckResult): boolean {
  return check.status === "error" && Object.keys(check.details ?? {}).every((key) => key === "attempt");
}

/** The output of one attempt: the stored attempt when the case ran more than once (planCase checked it is there), otherwise the case output. */
function outputOf(c: CaseResult, attempt: number): { output: string; exitCode: number | null; truncated: boolean } {
  const stored = c.attempts?.[attempt - 1];
  return stored === undefined
    ? { output: c.output, exitCode: c.exitCode, truncated: c.outputTruncated === true }
    : { output: stored.output, exitCode: stored.exitCode, truncated: stored.outputTruncated === true };
}

/** Judges one rubric check again, with the id and attempt details the runner gives repeated checks. */
async function judgeAgain(slot: Slot, c: CaseResult, input: string, opts: RejudgeOptions): Promise<CheckResult> {
  const { output, exitCode, truncated } = outputOf(c, slot.attempt);
  const ctx: AssertionContext = { caseId: c.caseId, index: slot.index, output, exitCode, judge: opts.judge, input };
  // The runner cut this output, so a rubric cannot judge it whole: the check errors again, as it did in the run.
  if (truncated) ctx.outputCutAtBytes = MAX_OUTPUT_BYTES;
  if (opts.gate !== undefined) ctx.calibration = opts.gate;
  const check = await evaluateAssertion(slot.assertion, ctx);
  if (c.attempts === undefined) return check;
  return { ...check, id: `${check.id}@${slot.attempt}`, details: { ...(check.details ?? {}), attempt: slot.attempt } };
}

interface CaseOutcome {
  result: CaseResult;
  rejudged: number;
  kept: number;
}

async function rejudgeCase({ c, suiteCase, groups }: PlannedCase, opts: RejudgeOptions): Promise<CaseOutcome> {
  // The suite file's input, not the copy in results.json: that file comes from the job that ran the agent, so the
  // judge never sees an input the agent could have rewritten.
  const input = suiteCase.input;
  let rejudged = 0;
  let kept = 0;
  const perAttempt: CheckResult[][] = [];
  for (const group of groups) {
    const checks: CheckResult[] = [];
    for (const slot of group) {
      if (slot.assertion.type !== "llm-rubric") checks.push(slot.check);
      else if (attemptFailed(slot.check)) {
        kept++;
        checks.push(slot.check);
      } else {
        rejudged++;
        checks.push(await judgeAgain(slot, c, input, opts));
      }
    }
    perAttempt.push(checks);
  }
  return { result: rescoreCase(c, perAttempt), rejudged, kept };
}

/**
 * Judges every llm-rubric check of `run` again with `opts.judge`, leaves every other check as it is, and recomputes
 * the summary, reliability and verdict with the suite's threshold. Throws a UsageError when the results do not cover
 * the suite exactly (see planRun). Every case is matched before the first judge call, so a mismatch costs nothing.
 * Runs no command.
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
    rejudged: outcomes.reduce((sum, o) => sum + o.rejudged, 0),
    kept: outcomes.reduce((sum, o) => sum + o.kept, 0),
  };
}
