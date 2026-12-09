// markscheme rejudge: judges the llm-rubric checks of an earlier run again, from the case inputs and outputs that
// results.json stored, and recomputes the score, reliability and verdict. It runs no agent code, so it can run in a
// CI job that holds the judge key while the agent ran in another job that held no secret.
//
// The suite file gives each rubric's text, name and the calibration gate. Checks are matched to the suite's
// assertions by position: the runner writes one check per assertion, in order, for every attempt, so check j of a
// case belongs to attempt floor(j / n) + 1 and assertion j mod n, where n is the case's assertion count. Each check's
// id and kind must agree with that assertion, or rejudge stops: the suite file is not the one the run used.

import { evaluateAssertion, type AssertionContext } from "../assertions.ts";
import type { CalibrationGate } from "../assertions/rubric.ts";
import { UsageError } from "../errors.ts";
import { DEFAULT_CONCURRENCY } from "../runner.ts";
import { mapLimit } from "../util/concurrency.ts";
import type { Assertion, CaseResult, CheckResult, Judge, RunResult, SuiteCase, SuiteConfig } from "../types.ts";
import { rescoreCase, rescoreRun } from "./rescore.ts";

export { loadResults, parseResults } from "./load.ts";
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

/** One stored check and the assertion and attempt it belongs to. */
interface Slot {
  check: CheckResult;
  assertion: Assertion;
  index: number;
  attempt: number;
}

/** A check's id without the "@<attempt>" suffix that repeated runs add. */
function baseId(id: string): string {
  return id.replace(/@\d+$/, "");
}

/**
 * The stored checks of a case paired with the suite's assertions, grouped by attempt. Throws a UsageError when the
 * checks do not line up with the assertions, or when a repeated case did not store every attempt's output.
 */
export function planCase(c: CaseResult, suiteCase: SuiteCase): Slot[][] {
  const n = suiteCase.assert.length;
  const mismatch = (detail: string) =>
    new UsageError(`case "${c.caseId}" in the results does not match the suite file (${detail}). Use the suite file the run used.`);
  if (n === 0) {
    if (c.checks.length > 0) throw mismatch(`the suite has no assertions but the results have ${c.checks.length} checks`);
    return [[]];
  }
  if (c.checks.length === 0 || c.checks.length % n !== 0) throw mismatch(`${c.checks.length} checks for ${n} assertions`);
  const attempts = c.checks.length / n;
  if (c.attempts === undefined && attempts > 1) {
    throw new UsageError(`case "${c.caseId}" has ${attempts} attempts but results.json does not store the output of each, so it cannot be judged again`);
  }
  if (c.attempts !== undefined && c.attempts.length !== attempts) throw mismatch(`checks for ${attempts} attempts but ${c.attempts.length} stored attempts`);
  if (c.attempts?.some((a, i) => a.attempt !== i + 1)) throw mismatch("the stored attempts are not numbered 1, 2, 3 and so on");
  const groups: Slot[][] = Array.from({ length: attempts }, () => []);
  c.checks.forEach((check, j) => {
    const index = j % n;
    const assertion = suiteCase.assert[index] as Assertion;
    const expected = `case:${c.caseId}/${assertion.type}#${index}`;
    if (check.kind !== assertion.type || baseId(check.id) !== expected) throw mismatch(`check ${j + 1} is "${check.id}", the suite expects "${expected}"`);
    (groups[Math.floor(j / n)] as Slot[]).push({ check, assertion, index, attempt: Math.floor(j / n) + 1 });
  });
  return groups;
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
function outputOf(c: CaseResult, attempt: number): { output: string; exitCode: number | null } {
  const stored = c.attempts?.[attempt - 1];
  return stored === undefined ? { output: c.output, exitCode: c.exitCode } : { output: stored.output, exitCode: stored.exitCode };
}

/** Judges one rubric check again, with the id and attempt details the runner gives repeated checks. */
async function judgeAgain(slot: Slot, c: CaseResult, input: string, opts: RejudgeOptions): Promise<CheckResult> {
  const { output, exitCode } = outputOf(c, slot.attempt);
  const ctx: AssertionContext = { caseId: c.caseId, index: slot.index, output, exitCode, judge: opts.judge, input };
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

interface PlannedCase {
  c: CaseResult;
  suiteCase: SuiteCase;
  groups: Slot[][];
}

async function rejudgeCase({ c, suiteCase, groups }: PlannedCase, opts: RejudgeOptions): Promise<CaseOutcome> {
  // The input the agent saw, as stored; v1 results did not store it, so the suite's input is used.
  const input = c.input ?? suiteCase.input;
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
 * the summary, reliability and verdict with the suite's threshold. Throws a UsageError when the results and the suite
 * do not match. Runs no command.
 */
export async function rejudgeRun(run: RunResult, config: SuiteConfig, opts: RejudgeOptions): Promise<RejudgeOutcome> {
  if (run.suite !== config.name) throw new UsageError(`the results are from suite "${run.suite}" but the suite file is "${config.name}". Use the suite file the run used.`);
  const suiteCases = new Map(config.cases.map((c) => [c.id, c]));
  // Every case is matched before the first judge call, so a mismatch costs nothing.
  const planned: PlannedCase[] = run.cases.map((c) => {
    const suiteCase = suiteCases.get(c.caseId);
    if (suiteCase === undefined) throw new UsageError(`case "${c.caseId}" in the results is not in the suite file. Use the suite file the run used.`);
    return { c, suiteCase, groups: planCase(c, suiteCase) };
  });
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
