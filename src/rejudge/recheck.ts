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
// (see hidesText) the lower of the stored and recomputed result still counts, as everywhere else, so a check the run
// failed stays failed. A recomputed pass is kept: the agent's job writes the stored output, so it could print an
// output that passes anyway, and hiding text gives it nothing more. A stored pass that fails on the copy becomes an
// error that says why (see checkOnHiddenOutput), never a silent fail, because the run may have passed it on the full
// output. Privacy-leak checks follow the same rule on an output that is not masked.
//
// A masked attempt is one whose stored output the runner masked: the runner masks only when one of the attempt's
// privacy-leak checks failed or ended in an error, so rejudge tells a masked attempt from those stored statuses alone
// (see outputWasMasked). The leak is gone from a masked output, so a privacy-leak check cannot be run again on it: a
// stored fail or error is kept, and any other status becomes an error (see leakNotCheckedAgain). Stars in the output
// are not taken as masking. A stored privacy-leak fail changed to a pass makes the attempt look unmasked, so the check
// runs again on the masked copy, where the leak is gone, and passes. That gains nothing: the agent's job could as well
// have printed the masked copy, which passes in the run too.

import { RUNNER_NOTES } from "../runner.ts";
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
 * `check` with the runner's note from the stored check, such as the note that a background process held the output
 * open (see RUNNER_NOTES in src/runner.ts). Only those exact notes are carried over, so results.json cannot add text
 * of its own, and a note changes no status or score. A check that already has a note keeps it.
 */
export function withRunnerNote(check: CheckResult, stored: CheckResult): CheckResult {
  const note = stored.details?.note;
  if (typeof note !== "string" || !RUNNER_NOTES.includes(note) || check.details?.note !== undefined) return check;
  return { ...check, details: { ...(check.details ?? {}), note } };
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
 * True when the runner masked this attempt's output: one of its stored privacy-leak checks failed or ended in an
 * error, the only times the runner masks (see maskLeakedAttempt in src/assertions/memory.ts).
 */
export function outputWasMasked(stored: readonly CheckResult[]): boolean {
  return stored.some((c) => c.kind === "privacy-leak" && (c.status === "fail" || c.status === "error"));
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
 * Honest text holds it too (a Markdown rule such as "****", or "***bold italic***"). That costs nothing: when nothing
 * was hidden, the stored copy is the text the run checked, so each check gets its run's result again, and only a
 * stored pass that the text does not support (a forged one) becomes an error.
 */
export function hidesText(output: string): boolean {
  return output.includes(REDACTED);
}

/** Why a check on an output with hidden text counts as an error: it fails on the copy, but the run may have passed it on the full output. */
export const HIDDEN_FAILS_ON_COPY =
  "this check fails on the stored output, which hides text as *** (a redacted secret or a masked leak). The run may have passed it on the full output, but rejudge cannot confirm that, so it counts as an error";

/** A check decided on an output with hidden text, and whether rejudge could confirm it. */
export interface HiddenOutputCheck {
  check: CheckResult;
  /** False when the check became an error because it passed in the run but fails on the stored copy. */
  confirmed: boolean;
}

/**
 * Decides a recomputed check whose stored output hides text (see hidesText). The lower of the two counts (see
 * lowerOf), so a stored fail or error is kept and a recomputed fail or error stands. The one exception is a stored
 * pass that fails on the copy, such as a contains check of a URL whose password was redacted: the run may have passed
 * it on the full output, so it becomes an error that says so rather than a fail.
 * `stored` must already carry the suite's id, kind, weight and judged.
 */
export function checkOnHiddenOutput(stored: CheckResult, recomputed: CheckResult): HiddenOutputCheck {
  if (stored.status === "pass" && recomputed.status === "fail") return { check: errorFor(stored, HIDDEN_FAILS_ON_COPY), confirmed: false };
  return { check: lowerOf(stored, recomputed), confirmed: true };
}
