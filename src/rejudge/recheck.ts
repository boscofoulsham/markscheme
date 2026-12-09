// How rejudge treats the checks it does not send to a judge. results.json comes from the job that ran the agent, so
// a stored check is never trusted for its weight, its judged flag or (where rejudge has the inputs) its status:
// - weight and judged always come from the suite file's assertion;
// - a deterministic check is evaluated again on the stored output and exit code, with the runner's own
//   evaluateAssertion, and the lower of the stored and recomputed result counts (see lowerOf). So a recompute can
//   lower a check but never raise it, and a stored status changed to a pass does not count;
// - a trajectory check is evaluated again on the attempt's trace files, again taking the lower of the two. When a
//   stored trace file cannot be found inside the suite folder or the results folder, the check becomes an error (see
//   notReadAgain). Only a caller that gives rejudgeRun no folders at all gets the stored status back, with a note in
//   its message (see keptFromResults).
//
// The stored output is not always the output the checks saw in the run. Before results.json is written, every secret
// in it is replaced with "***" (redactText in src/secrets.ts), and a privacy-leak check that did not pass has the
// runner mask what it found with stars. Hiding text can turn a failed check into a pass (a not-contains check of the
// hidden password), and a passed check into a fail (a contains check of a URL with a password). On such an output
// (see hidesText), the stored status alone could raise a check, so checkOnHiddenOutput keeps a pass only where
// hiding text cannot have caused it, and otherwise makes the check an error that says why.
//
// A masked attempt is one whose stored output the runner masked because a privacy-leak check did not pass. rejudge
// tells it from the statuses and from the output itself (see looksMasked), as a forged status alone would hide it.
// The leak is gone from a masked output, so a privacy-leak check cannot be run again on it: a stored fail or error is
// kept, and any other status becomes an error (see leakNotCheckedAgain). A forged pass therefore never counts.

import { MIN_LEAK_PIECE_CHARS } from "../assertions/memory.ts";
import { isTrajectoryType } from "../assertions/trajectory.ts";
import { REDACTED } from "../secrets.ts";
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

/**
 * True when the stored output holds "***", the mark that redaction leaves where it removed a secret. Any "***" may be
 * one: a secret taken from the environment is replaced wherever it appears, so the mark can sit anywhere in the text.
 * Masking by a privacy-leak check leaves at least MIN_MASKED_STARS stars, so a masked output usually holds it too.
 */
export function hidesText(output: string): boolean {
  return output.includes(REDACTED);
}

/**
 * True when hiding text with stars cannot turn this check from fail to pass, so a pass on the stored copy is a pass
 * on the output the run saw. Hiding only replaces text with stars, so text with no star in it that the copy contains
 * was in the full output too. That holds for:
 * - exit-code and trajectory checks, which do not read the output;
 * - contains with a value that holds no "*";
 * - icontains with a value that holds no "*" and no small sigma. Lower-casing turns a capital sigma before a star
 *   into a final sigma, so a star can change what the lower-cased text contains.
 * Every other check (not-contains, regex, equals, lengths, JSON, spelling and the rest) can pass on the copy only
 * because something is hidden.
 */
export function hidingCannotRaise(assertion: Assertion): boolean {
  if (assertion.type === "exit-code" || isTrajectoryType(assertion.type)) return true;
  if (typeof assertion.value !== "string") return false;
  if (assertion.type === "contains") return !assertion.value.includes("*");
  if (assertion.type === "icontains") return !/[*\u03c3\u03c2]/u.test(assertion.value.toLowerCase());
  return false;
}

/** Why a check on an output with hidden text counts as an error: it passes on the copy, but may only because of what is hidden. */
export const HIDDEN_MAY_RAISE =
  "the stored output hides text as *** (a redacted secret or a masked leak), and this check could pass on it only because of what is hidden, so rejudge cannot confirm the run's pass and counts it as an error";

/** Why a check on an output with hidden text counts as an error: it fails on the copy, but the run may have passed it on the full output. */
export const HIDDEN_FAILS_ON_COPY =
  "this check fails on the stored output, which hides text as *** (a redacted secret or a masked leak). The run may have passed it on the full output, but rejudge cannot confirm that, so it counts as an error";

/** A check decided on an output with hidden text, and whether rejudge could confirm it. */
export interface HiddenOutputCheck {
  check: CheckResult;
  /** False when the check became an error because rejudge could not confirm the run's result on the stored copy. */
  confirmed: boolean;
}

/**
 * Decides a recomputed check whose stored output hides text (see hidesText), so that nothing in results.json can
 * make it pass where the run failed it:
 * - a stored fail or error is kept (the lower of the two, as lowerOf gives);
 * - a recomputed error stands;
 * - a recomputed pass stands only when hiding text cannot have caused it (see hidingCannotRaise);
 * - otherwise the check becomes an error that says rejudge could not confirm it. That includes an honest pass that
 *   fails on the copy, such as a contains check of a URL whose password was redacted: rejudge cannot tell it from a
 *   forged pass, so it reports it rather than guess.
 * `stored` must already carry the suite's id, kind, weight and judged.
 */
export function checkOnHiddenOutput(stored: CheckResult, recomputed: CheckResult, assertion: Assertion): HiddenOutputCheck {
  if (stored.status === "fail" || stored.status === "error") return { check: lowerOf(stored, recomputed), confirmed: true };
  if (recomputed.status === "error") return { check: recomputed, confirmed: true };
  if (recomputed.status === "pass" && hidingCannotRaise(assertion)) return { check: lowerOf(stored, recomputed), confirmed: true };
  return { check: errorFor(stored, recomputed.status === "pass" ? HIDDEN_MAY_RAISE : HIDDEN_FAILS_ON_COPY), confirmed: false };
}
