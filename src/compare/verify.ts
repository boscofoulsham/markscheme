// A results file is untrusted data: anyone can edit it, and the agent's own job writes it. So compare does not use
// the figures it stores. It recomputes them from the file's checks with the functions the runner uses (attemptScore,
// summarise and suiteReliability): each attempt's pass or fail, the overall score, the count of skipped judged checks
// and pass^k with its k. The comparison and every gate read only the recomputed figures. Each stored figure that
// differs is listed, so compare can warn about it. Pure functions, no I/O.

import { UsageError } from "../errors.ts";
import { suiteReliability } from "../reliability/index.ts";
import { attemptScore } from "../runner.ts";
import { summarise } from "../score.ts";
import type { AttemptResult, CaseResult } from "../types.ts";
import { asCheckResult } from "./analyse.ts";
import type { ComparableRun } from "./load.ts";

/**
 * A stored figure further than this from the recomputed one differs. The runner writes the figures it computed, and
 * JSON keeps every digit, so a file markscheme wrote matches exactly; this only allows for rounding.
 */
export const STORED_TOLERANCE = 1e-9;

type StoredCase = ComparableRun["cases"][number];
type StoredCheck = StoredCase["checks"][number];
type Reliability = NonNullable<ComparableRun["reliability"]>;

/** A run with every figure recomputed, and one line for each stored figure that differed. */
export interface RecomputedRun {
  run: ComparableRun;
  mismatches: string[];
}

function sameScore(a: number | null, b: number | null): boolean {
  return a === null || b === null ? a === b : Math.abs(a - b) <= STORED_TOLERANCE;
}

function scoreText(score: number | null): string {
  return score === null ? "no score (no check ran)" : String(score);
}

function outcomeText(passed: boolean | null): string {
  if (passed === null) return "not scored (no check ran)";
  return passed ? "a pass" : "a fail";
}

function reliabilityText(r: Reliability | undefined): string {
  return r === undefined ? "none" : `pass^k ${r.passHatK} with k = ${r.k}`;
}

/**
 * The checks of each stored attempt, by the attempt number the runner puts in each check's details. A check without
 * one, or with a number the case has no attempt for, leaves nothing to recompute the attempt from, so the file is
 * refused with a UsageError. `where` names the file in the message.
 */
function checksByAttempt(c: StoredCase, attempts: number, where: string): StoredCheck[][] {
  const groups: StoredCheck[][] = Array.from({ length: attempts }, () => []);
  c.checks.forEach((k, j) => {
    const attempt = k.details?.attempt;
    const group = attempt === undefined ? undefined : groups[attempt - 1];
    if (group === undefined) {
      const problem = attempt === undefined ? "does not say which attempt it belongs to" : `names attempt ${attempt}, but the case stores ${attempts}`;
      throw new UsageError(`${where} cannot be compared: check ${j + 1} of case "${c.caseId}" ${problem}, so the attempts cannot be scored from their checks`);
    }
    group.push(k);
  });
  return groups;
}

/** The case with each attempt's passed recomputed by attemptScore from that attempt's checks. */
function recomputeAttempts(c: StoredCase, where: string, mismatches: string[]): StoredCase {
  if (c.attempts === undefined || c.attempts.length === 0) return c;
  const groups = checksByAttempt(c, c.attempts.length, where);
  const attempts = c.attempts.map((stored, i) => {
    const { passed } = attemptScore((groups[i] ?? []).map(asCheckResult));
    if (stored.passed !== passed) mismatches.push(`attempt ${i + 1} of case "${c.caseId}" is stored as ${outcomeText(stored.passed)}, but its checks give ${outcomeText(passed)}`);
    return { ...stored, passed };
  });
  return { ...c, attempts };
}

/** The summary figures compare reads, recomputed with summarise over every check, as the runner does. */
function recomputeSummary(run: ComparableRun, mismatches: string[]): ComparableRun["summary"] {
  const { overall, judgeSkipped } = summarise(run.cases.flatMap((c) => c.checks.map(asCheckResult)));
  const stored = run.summary;
  if (!sameScore(stored.overall, overall)) mismatches.push(`summary.overall is ${scoreText(stored.overall)}, but the checks give ${scoreText(overall)}`);
  if (stored.judgeSkipped !== judgeSkipped) mismatches.push(`summary.judgeSkipped is ${stored.judgeSkipped}, but the checks have ${judgeSkipped} skipped judged checks`);
  return { overall, judgeSkipped };
}

/**
 * A stored case in the shape suiteReliability takes. pass^k and its k depend only on each attempt's passed; the other
 * fields feed figures compare does not read, so they are left empty.
 */
function asCaseResult(c: StoredCase): CaseResult {
  const result: CaseResult = { caseId: c.caseId, output: "", exitCode: null, durationMs: 0, checks: [] };
  if (c.attempts !== undefined) {
    result.attempts = c.attempts.map((a, i): AttemptResult => ({ attempt: i + 1, output: "", exitCode: null, durationMs: 0, score: null, passed: a.passed }));
  }
  return result;
}

/**
 * pass^k and its k, recomputed with suiteReliability from the recomputed attempts, for a run that stores them. A run
 * that stores none gets none, as compare shows pass^k only for runs that stored it, but when its attempts give a
 * pass^k the missing figure is listed as a mismatch.
 */
function recomputeReliability(run: ComparableRun, cases: readonly StoredCase[], mismatches: string[]): Reliability | undefined {
  const full = suiteReliability(cases.map(asCaseResult));
  const recomputed = full === undefined ? undefined : { k: full.k, passHatK: full.passHatK };
  const stored = run.reliability;
  const same = stored === undefined || recomputed === undefined ? stored === recomputed : stored.k === recomputed.k && sameScore(stored.passHatK, recomputed.passHatK);
  if (!same) mismatches.push(`reliability is ${reliabilityText(stored)}, but the attempts give ${reliabilityText(recomputed)}`);
  return stored === undefined ? undefined : recomputed;
}

/**
 * The run with each attempt's pass or fail, its summary and its reliability replaced by figures recomputed from its
 * checks, and the stored figures that differed. Throws a UsageError when an attempt's checks cannot be found.
 * `where` names the file in that message.
 */
export function recomputeFigures(run: ComparableRun, where: string): RecomputedRun {
  const mismatches: string[] = [];
  const cases = run.cases.map((c) => recomputeAttempts(c, where, mismatches));
  const summary = recomputeSummary(run, mismatches);
  const reliability = recomputeReliability(run, cases, mismatches);
  return { run: { ...run, cases, summary, reliability }, mismatches };
}
