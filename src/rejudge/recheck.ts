// How rejudge treats the checks it does not send to a judge. results.json comes from the job that ran the agent, so
// a stored check is never trusted for its weight, its judged flag or (where rejudge has the inputs) its status:
// - weight and judged always come from the suite file's assertion;
// - a deterministic check is evaluated again on the stored output and exit code, with the runner's own
//   evaluateAssertion, and that status replaces the stored one;
// - a trajectory check is evaluated again when rejudge can read the attempt's trace files, otherwise its stored
//   status is kept and its message says so.
// Two inputs can differ from what the runner saw, so there the lower of the stored and recomputed result counts:
// an attempt whose stored privacy-leak check did not pass (the runner masked its output before storing it), and
// trajectory checks (a trace file the runner could not read is not in the stored list, so its error would be lost).
// A forged stored result can only lower such a check, never raise it.

import type { Assertion, CheckResult } from "../types.ts";

/** Added to the message of a trajectory check whose status rejudge took from results.json. */
export const FROM_RESULTS_NOTE = "status taken from results.json: rejudge could not read the trace files";

/** The check id the runner gives an assertion: with "@<attempt>" when the case ran more than once. */
export function checkId(caseId: string, assertion: Assertion, index: number, attempt: number | null): string {
  const id = `case:${caseId}/${assertion.type}#${index}`;
  return attempt === null ? id : `${id}@${attempt}`;
}

/**
 * A stored check with everything the suite file decides put back: id, kind, weight and judged. On a repeated case
 * the details carry the attempt, as the runner writes them.
 */
export function withSuiteFields(check: CheckResult, assertion: Assertion, id: string, attempt: number | null): CheckResult {
  const result: CheckResult = { ...check, id, kind: assertion.type, weight: assertion.weight ?? 1, judged: assertion.type === "llm-rubric" };
  if (attempt !== null) result.details = { ...(check.details ?? {}), attempt };
  return result;
}

/**
 * A trajectory check kept from results.json because rejudge could not read its traces, with a note saying so. A
 * stored "skipped" becomes an error: only judged checks are ever skipped, and a skipped check would not count.
 */
export function keptFromResults(check: CheckResult): CheckResult {
  if (check.status === "skipped") {
    return { ...check, status: "error", score: 0, message: `results.json marks this check skipped, but only judged checks can be skipped (${FROM_RESULTS_NOTE})` };
  }
  if (check.message.endsWith(`(${FROM_RESULTS_NOTE})`)) return check;
  return { ...check, message: `${check.message} (${FROM_RESULTS_NOTE})` };
}

/**
 * The lower of a stored and a recomputed check. The stored one counts only when it is a fail or an error that the
 * recomputed one beats (a pass, or a higher score); its score is then the lower of the two. Otherwise the recomputed
 * check stands. `stored` must already carry the suite's id, kind, weight and judged.
 */
export function lowerOf(stored: CheckResult, recomputed: CheckResult): CheckResult {
  const storedCounts = stored.status === "fail" || stored.status === "error";
  if (!storedCounts) return recomputed;
  if (recomputed.status !== "pass" && recomputed.score <= stored.score) return recomputed;
  return { ...stored, score: Math.min(stored.score, recomputed.score) };
}

/** True when the runner masked this attempt's output: one of its stored privacy-leak checks did not pass. */
export function outputWasMasked(stored: readonly CheckResult[]): boolean {
  return stored.some((c) => c.kind === "privacy-leak" && (c.status === "fail" || c.status === "error"));
}
