// Judged checks that one run skipped and the other judged. A skipped check is left out of the case score, so without
// care a case whose rubric failed in the baseline and was skipped in the candidate (no judge key, a rate limit) would
// look fixed, and a judged regression would not show at all. compare finds such cases here, scores them in both runs
// on their deterministic checks only, and lists them. Under a gate, the candidate's skips fail it (see gate in
// analyse.ts).
// Pure functions, no I/O.

import type { ComparableRun } from "./load.ts";

type StoredCheck = ComparableRun["cases"][number]["checks"][number];

/**
 * The kinds of check that can be skipped: those a judge decides. The runner skips an llm-rubric check when no judge
 * is available, and markscheme copy skips its tone and claim checks. Every other kind always runs.
 */
export const SKIPPABLE_KINDS: readonly string[] = ["llm-rubric", "tone", "claim"];

/**
 * True for a check a judge decides: marked judged, or of a kind in SKIPPABLE_KINDS. The kind counts as well as the
 * flag, so a file that leaves judged out cannot have its rubrics treated as deterministic checks.
 */
export function isJudgedCheck(k: Pick<StoredCheck, "judged" | "kind">): boolean {
  return k.judged === true || (k.kind !== undefined && SKIPPABLE_KINDS.includes(k.kind));
}

/**
 * Judged checks of one shared case that one run skipped while the other run judged at least one check of that case.
 * Checks are not matched one by one: any judged check that ran on one side counts, so the rule errs towards finding
 * a gap.
 */
export interface JudgingGap {
  /** Judged checks the candidate skipped, when the baseline judged at least one check of this case; otherwise 0. */
  candidateSkipped: number;
  /** Judged checks the baseline skipped, when the candidate judged at least one check of this case; otherwise 0. */
  baselineSkipped: number;
}

function judgedRan(checks: readonly StoredCheck[]): number {
  return checks.filter((k) => k.status !== "skipped" && isJudgedCheck(k)).length;
}

/** Only judged checks are ever skipped (verify.ts refuses any other skipped check), so every skip counts here. */
function skipped(checks: readonly StoredCheck[]): number {
  return checks.filter((k) => k.status === "skipped").length;
}

/** The gap between the two runs' checks of one case, or null when neither run skipped a check the other judged. */
export function judgingGap(baseline: readonly StoredCheck[], candidate: readonly StoredCheck[]): JudgingGap | null {
  const candidateSkipped = judgedRan(baseline) > 0 ? skipped(candidate) : 0;
  const baselineSkipped = judgedRan(candidate) > 0 ? skipped(baseline) : 0;
  return candidateSkipped === 0 && baselineSkipped === 0 ? null : { candidateSkipped, baselineSkipped };
}

/** The checks a case is compared on when its runs have a judging gap: every check that is not judged. */
export function deterministicChecks<T extends Pick<StoredCheck, "judged" | "kind">>(checks: readonly T[]): T[] {
  return checks.filter((k) => !isJudgedCheck(k));
}
