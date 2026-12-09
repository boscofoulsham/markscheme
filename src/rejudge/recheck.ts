// How rejudge treats the checks it does not send to a judge. results.json comes from the job that ran the agent, so
// a stored check is never trusted for its weight, its judged flag or (where rejudge has the inputs) its status:
// - weight and judged always come from the suite file's assertion;
// - a deterministic check is evaluated again on the stored output and exit code, with the runner's own
//   evaluateAssertion, and that status replaces the stored one;
// - a trajectory check is evaluated again on the attempt's trace files. When a stored trace file cannot be found
//   inside the suite folder or the results folder, the check becomes an error (see notReadAgain). Only a caller that
//   gives rejudgeRun no folders at all gets the stored status back, with a note in its message (see keptFromResults).
// Two inputs can differ from what the runner saw, so there the lower of the stored and recomputed result counts:
// the output of a masked attempt, and trajectory checks (a trace file the runner could not read is not in the stored
// list, so its error would be lost). The lower of the two can only lower a check, never raise it.
//
// A masked attempt is one whose stored output the runner masked because a privacy-leak check did not pass. rejudge
// tells it from the statuses and from the output itself (see looksMasked), as a forged status alone would hide it.
// The leak is gone from a masked output, so a privacy-leak check cannot be run again on it: a stored fail or error is
// kept, and any other status becomes an error (see leakNotCheckedAgain). A forged pass therefore never counts.

import { MIN_LEAK_PIECE_CHARS } from "../assertions/memory.ts";
import type { Assertion, CheckResult } from "../types.ts";

/** Added to the message of a trajectory check whose status rejudge took from results.json (rejudgeRun without traceDirs). */
export const FROM_RESULTS_NOTE = "status taken from results.json: rejudge was given no folders to read the trace files from";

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
 * A trajectory check kept from results.json because rejudgeRun was given no folders to read its traces from, with a
 * note saying so. The markscheme rejudge command always gives them. A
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

/**
 * The shortest run of stars the runner's masking leaves (see maskSensitive and leakPieceMasker in
 * src/assertions/memory.ts). A match under 16 characters becomes one star per character, a longer one keeps its first
 * and last two characters with 12 stars between them, and a piece of a leak (at least MIN_LEAK_PIECE_CHARS
 * characters) becomes one star per character. No built-in category matches fewer than 5 characters, so every mask
 * they cause holds a run this long. A custom pattern that matches 1 to 3 characters leaves a shorter run.
 */
export const MIN_MASKED_STARS = MIN_LEAK_PIECE_CHARS;

const MASKED_RUN = new RegExp(`\\*{${MIN_MASKED_STARS},}`);

/** True when the output holds a run of at least MIN_MASKED_STARS stars, the shape the runner's masking leaves. */
export function looksMasked(output: string): boolean {
  return MASKED_RUN.test(output);
}

/**
 * True when the runner masked this attempt's output: one of its stored privacy-leak checks did not pass, or the
 * output holds a run of stars the runner's masking leaves. The second catches a stored fail changed to a pass.
 */
export function outputWasMasked(stored: readonly CheckResult[], output: string): boolean {
  return stored.some((c) => c.kind === "privacy-leak" && (c.status === "fail" || c.status === "error")) || looksMasked(output);
}

/** The id, kind, weight, judged and (on a repeated case) attempt of a check, with every stored claim dropped. */
function errorFor(stored: CheckResult, message: string): CheckResult {
  const result: CheckResult = { id: stored.id, kind: stored.kind, status: "error", score: 0, weight: stored.weight, judged: stored.judged, message };
  const attempt = stored.details?.attempt;
  if (attempt !== undefined) result.details = { attempt };
  return result;
}

/**
 * A privacy-leak check on a masked output, which cannot be run again because the masking may have removed what it
 * looks for. A stored fail or error is kept. Any other status becomes an error, since results.json cannot be trusted
 * for it. That includes an honest pass of a second privacy-leak check on an attempt that another one failed.
 * `stored` must already carry the suite's id, kind, weight and judged.
 */
export function leakNotCheckedAgain(stored: CheckResult): CheckResult {
  if (stored.status === "fail" || stored.status === "error") return { ...stored, score: 0 };
  return errorFor(
    stored,
    `the stored output is masked, so this check cannot be run again on it, and its stored status (${stored.status}) is not trusted`,
  );
}

/**
 * A trajectory check whose trace files rejudge could not find, as an error that says why. The stored status is not
 * used. `stored` must already carry the suite's id, kind, weight and judged.
 */
export function notReadAgain(stored: CheckResult, problem: string): CheckResult {
  return errorFor(stored, `rejudge could not read this attempt's trace files again, so the check did not run: ${problem}`);
}
