// A results file is untrusted data: anyone can edit it, and the agent's own job writes it. So compare does not use
// the figures it stores. It recomputes them from the file's checks with the functions the runner uses (attemptScore,
// summarise and suiteReliability): each attempt's pass or fail, the overall score, the count of skipped judged checks
// and pass^k with its k. The comparison and every gate read only the recomputed figures. Each stored figure that
// differs is listed, so compare can warn about it. The checks' statuses, kinds and weights are trusted, as compare
// has no suite file, but a score its status rules out, a skipped check of a kind that is never skipped, or an
// unbounded weight makes the file unusable.
// Pure functions, no I/O.

import { UsageError } from "../errors.ts";
import { suiteReliability } from "../reliability/index.ts";
import { attemptScore } from "../runner.ts";
import { summarise } from "../score.ts";
import type { AttemptResult, CaseResult } from "../types.ts";
import { asCheckResult, quoted } from "./analyse.ts";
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

/**
 * The largest check weight compare accepts. Weights come from the file, so this keeps every weighted sum finite (a
 * weight near the largest number would turn the case scores into NaN) and stops one check from drowning the rest.
 */
export const MAX_CHECK_WEIGHT = 1_000_000;

/** The only kind the runner scores between 0 and 1: a retrieval check scores the mean of its metrics. */
const PARTIAL_SCORE_KIND = "retrieval";

/**
 * Why a check's score cannot go with its status under the runner's rules, or null when it can. The runner scores
 * an error 0, and a skipped check 0 (compare also accepts no score, as the score of a skipped check is never read).
 * A retrieval check scores the mean of its metrics: a pass may score anything from 0 to 1 (0 when every minimum is
 * 0), and a fail scores below 1, as at least one metric is below its minimum. Every other kind, llm-rubric included,
 * scores 1 for a pass and 0 for a fail. A check with no kind follows that rule too.
 */
export function scoreProblem(k: Pick<StoredCheck, "status" | "score" | "kind">): string | null {
  const { status, score } = k;
  if (status === "skipped") return score === undefined || score === null || score === 0 ? null : `is skipped but has the score ${score}; a skipped check has no score`;
  if (score === undefined || score === null) return `has status ${status} but no score`;
  if (status === "error") return score === 0 ? null : `is an error but has the score ${score}; an error scores 0`;
  if (k.kind === PARTIAL_SCORE_KIND) {
    return status === "fail" && score >= 1 ? `has status fail but the score ${score}; a failed retrieval check scores below 1` : null;
  }
  const expected = status === "pass" ? 1 : 0;
  if (score === expected) return null;
  const which = k.kind === undefined ? "a check with no kind" : "a check of this kind";
  return `has status ${status} but the score ${score}; ${which} scores 1 for a pass and 0 for a fail`;
}

/**
 * The kinds of check that can be skipped: those a judge decides. The runner skips an llm-rubric check when no judge
 * is available, and markscheme copy skips its tone and claim checks. Every other kind always runs.
 */
export const SKIPPABLE_KINDS: readonly string[] = ["llm-rubric", "tone", "claim"];

/**
 * Why a check cannot be skipped, or null when it is not skipped or its kind is in SKIPPABLE_KINDS. A check with no
 * kind cannot be skipped either. A skipped check is left out of the score, so a skipped deterministic check would turn
 * a failure into no result at all.
 */
export function skipProblem(k: Pick<StoredCheck, "status" | "kind">): string | null {
  if (k.status !== "skipped" || (k.kind !== undefined && SKIPPABLE_KINDS.includes(k.kind))) return null;
  return `is skipped, but only judged checks (${SKIPPABLE_KINDS.join(", ")}) are ever skipped`;
}

function weightProblem(weight: number): string | null {
  return weight <= MAX_CHECK_WEIGHT ? null : `has the weight ${weight}; compare accepts weights from 0 to ${MAX_CHECK_WEIGHT}`;
}

/**
 * Throws a UsageError naming the file, case and check for the first check whose score its status rules out (see
 * scoreProblem), that is skipped though its kind is never skipped (see skipProblem), or whose weight is above
 * MAX_CHECK_WEIGHT. Such a file was not written by the runner as it stands, and its checks would turn failures into
 * credit. `where` names the file in the message.
 */
export function refuseInconsistentChecks(run: ComparableRun, where: string): void {
  for (const c of run.cases) {
    c.checks.forEach((k, j) => {
      const problem = scoreProblem(k) ?? skipProblem(k) ?? weightProblem(k.weight);
      if (problem === null) return;
      const kind = k.kind === undefined ? "no kind" : `kind ${quoted(k.kind)}`;
      throw new UsageError(`${where} cannot be compared: check ${j + 1} (${kind}) of case ${quoted(c.caseId)} ${problem}`);
    });
  }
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
