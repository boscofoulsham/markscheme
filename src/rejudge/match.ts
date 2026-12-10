// Matches a results.json against the suite file before rejudge calls any judge. results.json comes from the job that
// ran the agent, so it is checked against the suite file rather than trusted: every case of the suite must be there
// and no other, each with the number of attempts the suite asks for and one check per assertion in every attempt.
// Without this, deleting a case (or one attempt of it) from results.json would remove its judged checks from the
// verdict, and rejudge would pass a run that never judged them.
//
// Checks are matched to the suite's assertions by position: the runner writes one check per assertion, in order, for
// every attempt, so check j of a case belongs to attempt floor(j / n) + 1 and assertion j mod n, where n is the case's
// assertion count. Each check's id and kind must agree with that assertion.
//
// `run --repeat <k>` replaces the suite's repeat for every case that has no fixed output (src/cli.ts), and results.json
// records it as repeatOverride. That record comes from the agent's job, so it is never used to decide how many
// attempts a case must have: writing a smaller one would drop attempts. The counts come from the suite file and the
// --repeat given to rejudge. The recorded repeatOverride must agree with that --repeat, or give every case the same
// count, or rejudge stops and says which --repeat to pass. A case that runs once must store no attempts, as the
// runner writes it: stored attempts would count the case towards the suite's pass^k (see checkAttemptCounts).

import { MAX_REPEAT } from "../config.ts";
import { UsageError } from "../errors.ts";
import type { Assertion, CaseResult, CheckResult, RunResult, SuiteCase, SuiteConfig } from "../types.ts";

/** One stored check and the assertion and attempt it belongs to. */
export interface Slot {
  check: CheckResult;
  assertion: Assertion;
  index: number;
  attempt: number;
}

/** A stored case, the suite case it belongs to, and its checks grouped by attempt. */
export interface PlannedCase {
  c: CaseResult;
  suiteCase: SuiteCase;
  groups: Slot[][];
}

/** Ending of every refusal: what to do about it. */
const ADVICE = "Use the suite file the run used, and the results.json that run wrote.";

/** A check id split into its base and the "@<attempt>" suffix that repeated runs add, when there is one. */
function splitId(id: string): { base: string; attempt: number | null } {
  const m = /^(.*)@(\d+)$/.exec(id);
  return m === null ? { base: id, attempt: null } : { base: m[1] as string, attempt: Number(m[2]) };
}

/** Attempts in a stored case: one group of checks per attempt, or the stored attempts when the case has no assertions. */
function attemptCount(c: CaseResult, n: number): number {
  return n === 0 ? (c.attempts?.length ?? 1) : c.checks.length / n;
}

/**
 * The stored checks of a case paired with the suite's assertions, grouped by attempt. Throws a UsageError when the
 * checks do not line up with the assertions (a check missing, moved or renamed, or an attempt suffix that names
 * another attempt), or when a repeated case did not store every attempt's output.
 */
export function planCase(c: CaseResult, suiteCase: SuiteCase): Slot[][] {
  const n = suiteCase.assert.length;
  const mismatch = (detail: string) => new UsageError(`case "${c.caseId}" in the results does not match the suite file (${detail}). ${ADVICE}`);
  if (n === 0 && c.checks.length > 0) throw mismatch(`the suite has no assertions but the results have ${c.checks.length} checks`);
  if (n > 0 && (c.checks.length === 0 || c.checks.length % n !== 0)) throw mismatch(`${c.checks.length} checks for ${n} assertions`);
  const attempts = attemptCount(c, n);
  if (c.attempts === undefined && attempts > 1) {
    throw new UsageError(`case "${c.caseId}" has ${attempts} attempts but results.json does not store the output of each, so it cannot be judged again`);
  }
  if (c.attempts !== undefined && c.attempts.length !== attempts) throw mismatch(`checks for ${attempts} attempts but ${c.attempts.length} stored attempts`);
  if (c.attempts?.some((a, i) => a.attempt !== i + 1)) throw mismatch("the stored attempts are not numbered 1, 2, 3 and so on");
  const groups: Slot[][] = Array.from({ length: attempts }, () => []);
  c.checks.forEach((check, j) => {
    const index = j % n;
    const attempt = Math.floor(j / n) + 1;
    const assertion = suiteCase.assert[index] as Assertion;
    const expected = `case:${c.caseId}/${assertion.type}#${index}`;
    const id = splitId(check.id);
    if (id.base !== expected) throw mismatch(`check ${j + 1} is "${check.id}", the suite expects "${expected}"`);
    // The id is right but the kind is not, so name the kinds: the ids would read the same.
    if (check.kind !== assertion.type) throw mismatch(`check ${j + 1} has kind "${check.kind}", the suite expects kind "${assertion.type}"`);
    if (id.attempt !== null && id.attempt !== attempt) throw mismatch(`check ${j + 1} is "${check.id}", but it is in the place of attempt ${attempt}`);
    (groups[attempt - 1] as Slot[]).push({ check, assertion, index, attempt });
  });
  return groups;
}

/** The attempts the suite file gives a case: its own repeat, else the suite's, else 1. */
export function suiteAttempts(suiteCase: SuiteCase, config: SuiteConfig): number {
  return suiteCase.repeat ?? config.repeat ?? 1;
}

/** True when `run --repeat` replaces this case's repeat: src/cli.ts keeps a case's own repeat only when it has a fixed output. */
function repeatFlagApplies(suiteCase: SuiteCase): boolean {
  return suiteCase.output === undefined || suiteCase.repeat === undefined;
}


function quoted(ids: readonly string[]): string {
  return ids.map((id) => `"${id}"`).join(", ");
}

/** Refuses cases in the results that the suite does not have, and suite cases that the results lack. */
function checkCaseIds(run: RunResult, config: SuiteConfig): void {
  const suiteIds = new Set(config.cases.map((c) => c.id));
  const resultIds = new Set(run.cases.map((c) => c.caseId));
  const extra = run.cases.map((c) => c.caseId).filter((id) => !suiteIds.has(id));
  if (extra.length > 0) {
    const which = extra.length === 1 ? `case ${quoted(extra)} in the results is` : `cases ${quoted(extra)} in the results are`;
    throw new UsageError(`${which} not in the suite file. ${ADVICE}`);
  }
  const missing = config.cases.map((c) => c.id).filter((id) => !resultIds.has(id));
  if (missing.length > 0) {
    const which = missing.length === 1 ? `case ${quoted(missing)} of the suite file is` : `cases ${quoted(missing)} of the suite file are`;
    throw new UsageError(`${which} missing from the results, so ${missing.length === 1 ? "its" : "their"} checks would never be judged. ${ADVICE}`);
  }
}

/**
 * Refuses attempt counts other than those the suite file gives with rejudge's --repeat (see expectedAttempts), and
 * stored attempts on a case that runs once. The runner stores attempts only for a case that runs more than once, and
 * a case with stored attempts counts towards the suite's pass^k, so stored attempts on a case that runs once would
 * lower the suite's k to 1.
 */
function checkAttemptCounts(planned: readonly PlannedCase[], config: SuiteConfig, repeat: number | undefined): void {
  for (const p of planned) {
    const expected = expectedAttempts(p.suiteCase, config, repeat);
    const by = repeat !== undefined && repeatFlagApplies(p.suiteCase) ? `--repeat ${repeat}` : "the suite file";
    if (p.groups.length !== expected) {
      throw new UsageError(
        `case "${p.suiteCase.id}" has ${p.groups.length} attempt${p.groups.length === 1 ? "" : "s"} in the results, but ${by} runs it ${expected} time${expected === 1 ? "" : "s"}. ${ADVICE}`,
      );
    }
    if (expected === 1 && p.c.attempts !== undefined) {
      throw new UsageError(`case "${p.suiteCase.id}" has stored attempts in the results, but ${by} runs it once, and the runner stores attempts only for a case that runs more than once. ${ADVICE}`);
    }
  }
}

/** Attempts one case gets: `repeat` (a --repeat) when it overrides the suite (see cmdRun), otherwise the suite file's. */
export function expectedAttempts(suiteCase: SuiteCase, config: SuiteConfig, repeatOverride: number | undefined): number {
  return repeatOverride !== undefined && repeatFlagApplies(suiteCase) ? repeatOverride : suiteAttempts(suiteCase, config);
}

/** How a --repeat reads in a message: "--repeat 3", or "no --repeat". */
function repeatText(repeat: number | undefined): string {
  return repeat === undefined ? "no --repeat" : `--repeat ${repeat}`;
}

function isRepeat(k: number): boolean {
  return Number.isInteger(k) && k >= 1 && k <= MAX_REPEAT;
}

/**
 * Refuses a recorded repeatOverride that does not agree with rejudge's --repeat. They agree when they are equal, or
 * when both give every case of the suite the same number of attempts (for example a recorded --repeat 3 on a suite
 * with repeat: 3 and no case of its own repeat).
 */
function checkRepeatOverride(recorded: number | undefined, repeat: number | undefined, config: SuiteConfig): void {
  if (repeat !== undefined && !isRepeat(repeat)) throw new UsageError(`--repeat must be a whole number from 1 to ${MAX_REPEAT}, got ${repeat}`);
  if (recorded !== undefined && !isRepeat(recorded)) {
    throw new UsageError(`repeatOverride in the results must be a whole number from 1 to ${MAX_REPEAT}. ${ADVICE}`);
  }
  if (recorded === repeat) return;
  if (config.cases.every((c) => expectedAttempts(c, config, recorded) === expectedAttempts(c, config, repeat))) return;
  const advice = recorded === undefined ? "Run rejudge without --repeat" : `Pass --repeat ${recorded} to rejudge`;
  throw new UsageError(
    `results.json says the run used ${repeatText(recorded)}, but rejudge was given ${repeatText(repeat)}. ${advice} if that is what the run used: the attempt counts are taken from the suite file and rejudge's --repeat, not from results.json.`,
  );
}

/**
 * Pairs every case of the results with its suite case, in the results' order, after checking that the results cover
 * the suite exactly: the same suite name, every case and no other, every check of every attempt, and the attempt
 * counts the suite gives with `repeat` (the --repeat given to rejudge, which must agree with the run's recorded
 * repeatOverride). Throws a UsageError naming the first problem.
 */
export function planRun(run: RunResult, config: SuiteConfig, repeat?: number): PlannedCase[] {
  if (run.suite !== config.name) throw new UsageError(`the results are from suite "${run.suite}" but the suite file is "${config.name}". Use the suite file the run used.`);
  checkCaseIds(run, config);
  const suiteCases = new Map(config.cases.map((c) => [c.id, c]));
  const planned = run.cases.map((c) => {
    const suiteCase = suiteCases.get(c.caseId) as SuiteCase;
    return { c, suiteCase, groups: planCase(c, suiteCase) };
  });
  checkRepeatOverride(run.repeatOverride, repeat, config);
  checkAttemptCounts(planned, config, repeat);
  return planned;
}
