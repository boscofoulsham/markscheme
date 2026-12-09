// Compares two runs case by case and applies the statistical tests. Pure functions, no I/O.
import { attemptScore } from "../runner.ts";
import { mcnemar, pairedBootstrap, seededRng, signFlipTest } from "../stats/index.ts";
import type { CheckResult } from "../types.ts";
import type { ComparableRun } from "./load.ts";

/** A score change smaller than this counts as no change. */
export const SCORE_EPSILON = 1e-9;
/** Fewer shared cases than this gets a warning. */
export const MIN_SHARED_CASES = 10;
/** With several attempts, a case counts as passed at this pass rate or higher. */
export const ATTEMPT_PASS_RATE = 0.5;
/** Fewer cases with a changed score than this are never called a significant change. */
export const MIN_CHANGED_CASES = 5;

/** "unscored": in both runs, but no check ran in at least one of them, so the case is left out of every test. */
export type Change = "fixed" | "regressed" | "improved" | "worsened" | "same" | "unscored" | "added" | "removed";
export type Verdict = "regression" | "improvement" | "no significant change";
export type FailPolicy = "none" | "significant" | "any";

export interface CaseOutcome {
  /** Null when no check ran (with attempts: when no attempt had a check that ran). */
  score: number | null;
  passed: boolean;
  /** True when the score is the pass rate over several attempts. */
  fromAttempts: boolean;
}

export interface CaseComparison {
  caseId: string;
  baseline: CaseOutcome | null;
  candidate: CaseOutcome | null;
  change: Change;
}

export interface CompareOptions {
  alpha: number;
  iterations: number;
  seed: number;
}

/** pass^k of one run: the share of cases that passed on every one of k attempts. */
export interface RunReliability {
  k: number;
  passHatK: number;
}

export interface Comparison {
  cases: CaseComparison[];
  counts: Record<Change, number>;
  shared: number;
  /** McNemar's test on pass or fail. Shown for information; the verdict does not use it. */
  mcnemar: ReturnType<typeof mcnemar>;
  /** The test behind the verdict: a paired sign-flip test on case score differences (candidate minus baseline). */
  signFlip: ReturnType<typeof signFlipTest>;
  /** Paired bootstrap of the mean score difference. Only its interval is shown, as the size of the change. */
  bootstrap: ReturnType<typeof pairedBootstrap>;
  /** Cases in both runs that have a score in both, which is what McNemar, the sign-flip test and the bootstrap use. */
  scoredPairs: number;
  alpha: number;
  verdict: Verdict;
  verdictReason: string;
  usesAttempts: boolean;
  baselineOverall: number | null;
  candidateOverall: number | null;
  baselinePassed: number;
  candidatePassed: number;
  warnings: string[];
  /** pass^k of each run, or null for a run without repeat. For information: the verdict does not use it. */
  reliability: { baseline: RunReliability | null; candidate: RunReliability | null };
}

type RunCase = ComparableRun["cases"][number];

/** At most this many characters of a case id or other text from a results file are quoted in a message. */
const MAX_QUOTED = 80;

/** Untrusted text from a results file, quoted with control characters escaped and cut to MAX_QUOTED characters. */
export function quoted(text: string): string {
  return JSON.stringify(text.length > MAX_QUOTED ? `${text.slice(0, MAX_QUOTED)}...` : text);
}

/**
 * A stored check in the shape the runner's scoring functions (summarise, attemptScore) take. They read only status,
 * score, weight and judged, so the other fields are left empty. A check without judged counts as deterministic. Only
 * a skipped check may lack a score (see verify.ts), and its score is never read, so a missing score becomes 0.
 */
export function asCheckResult(k: RunCase["checks"][number]): CheckResult {
  return { id: "", kind: k.kind ?? "", message: "", status: k.status, score: k.score ?? 0, weight: k.weight, judged: k.judged ?? false };
}

/**
 * Case score and pass status. Several attempts use the pass rate over attempts where a check ran. Otherwise the
 * runner's attemptScore gives them: the mean check score weighted by check weight, as in the run summary, and a pass
 * when every check that ran passed.
 */
export function caseOutcome(c: RunCase): CaseOutcome {
  if (c.attempts !== undefined && c.attempts.length > 0) {
    // An attempt with passed null ran no check; it is left out of the pass rate.
    const scored = c.attempts.filter((a) => a.passed !== null);
    if (scored.length === 0) return { score: null, passed: false, fromAttempts: true };
    const rate = scored.filter((a) => a.passed === true).length / scored.length;
    return { score: rate, passed: rate >= ATTEMPT_PASS_RATE, fromAttempts: true };
  }
  const { score, passed } = attemptScore(c.checks.map(asCheckResult));
  // When no check ran, score and passed are null: the case has no score and does not pass.
  return { score, passed: passed === true, fromAttempts: false };
}

export function classify(baseline: CaseOutcome | null, candidate: CaseOutcome | null): Change {
  if (baseline === null) return "added";
  if (candidate === null) return "removed";
  if (baseline.score === null || candidate.score === null) return "unscored";
  if (!baseline.passed && candidate.passed) return "fixed";
  if (baseline.passed && !candidate.passed) return "regressed";
  const diff = candidate.score - baseline.score;
  if (diff > SCORE_EPSILON) return "improved";
  if (diff < -SCORE_EPSILON) return "worsened";
  return "same";
}

function matchCases(base: ComparableRun, cand: ComparableRun): CaseComparison[] {
  const baseById = new Map(base.cases.map((c) => [c.caseId, caseOutcome(c)]));
  const candById = new Map(cand.cases.map((c) => [c.caseId, caseOutcome(c)]));
  const ids = [...new Set([...baseById.keys(), ...candById.keys()])];
  return ids.map((caseId) => {
    const baseline = baseById.get(caseId) ?? null;
    const candidate = candById.get(caseId) ?? null;
    return { caseId, baseline, candidate, change: classify(baseline, candidate) };
  });
}

/** The confidence level for alpha as a percentage with at most one decimal, for example "95%" or "97.5%". */
export function confidenceLevel(alpha: number): string {
  return `${Number(((1 - alpha) * 100).toFixed(1))}%`;
}

/**
 * The verdict comes from one test, the paired sign-flip test on case scores: a regression when the mean difference
 * is below 0 and the two-sided p-value is below alpha, an improvement in the mirror case. Fewer than
 * MIN_CHANGED_CASES changed scores are never called significant.
 */
function decide(test: ReturnType<typeof signFlipTest>, scoredPairs: number, alpha: number): { verdict: Verdict; reason: string } {
  const none: Verdict = "no significant change";
  if (scoredPairs === 0) return { verdict: none, reason: "no shared case has a score in both runs, so there is nothing to test" };
  if (test.nonZero === 0) return { verdict: none, reason: "no shared case changed score" };
  if (test.nonZero < MIN_CHANGED_CASES) {
    const changed = `only ${test.nonZero} case${test.nonZero === 1 ? "" : "s"} changed score`;
    return { verdict: none, reason: `${changed}, and at least ${MIN_CHANGED_CASES} must change before a change can be called significant` };
  }
  const p = `the paired sign-flip test on case scores gave p = ${formatP(test.pTwoSided)} (two-sided, ${test.nonZero} cases changed score)`;
  if (test.pTwoSided >= alpha) return { verdict: none, reason: `${p}, not below alpha ${alpha}` };
  const direction = `mean score difference ${signed(test.meanDiff)}`;
  if (test.meanDiff < 0) return { verdict: "regression", reason: `${p}, below alpha ${alpha}, with ${direction}` };
  return { verdict: "improvement", reason: `${p}, below alpha ${alpha}, with ${direction}` };
}

/** A number with three decimals and an explicit sign. */
export function signed(x: number): string {
  return `${x > 0 ? "+" : ""}${x.toFixed(3)}`;
}

export function formatP(p: number): string {
  return p < 0.0001 ? "<0.0001" : p.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function warningsFor(base: ComparableRun, cand: ComparableRun, shared: number): string[] {
  const warnings: string[] = [];
  if (shared < MIN_SHARED_CASES) warnings.push(`only ${shared} case${shared === 1 ? " is" : "s are"} in both runs: too few cases for the tests to detect much`);
  const candidateIds = new Set(cand.cases.map((c) => c.caseId));
  const removed = base.cases.filter((c) => !candidateIds.has(c.caseId)).length;
  if (removed > 0) {
    warnings.push(
      `${removed} baseline case${removed === 1 ? " is" : "s are"} missing from the candidate and not counted in the test: check that no case was dropped to hide a regression`,
    );
  }
  if (base.suite !== cand.suite) warnings.push(`the runs used different suites ("${base.suite}" and "${cand.suite}")`);
  if (base.judge.id !== cand.judge.id) warnings.push(`the runs used different judges (${base.judge.id ?? "none"} and ${cand.judge.id ?? "none"})`);
  if (base.summary.judgeSkipped > 0) warnings.push(`the baseline skipped ${base.summary.judgeSkipped} judged check${base.summary.judgeSkipped === 1 ? "" : "s"}`);
  if (cand.summary.judgeSkipped > 0) warnings.push(`the candidate skipped ${cand.summary.judgeSkipped} judged check${cand.summary.judgeSkipped === 1 ? "" : "s"}`);
  return warnings;
}

/** At most this many stored figures that differ from the checks are listed for each run; the rest are counted. */
export const MAX_MISMATCH_WARNINGS = 10;

/** One warning for each stored figure that differed from the one recomputed from the checks (see verify.ts). */
function mismatchWarnings(run: ComparableRun, side: "baseline" | "candidate"): string[] {
  const mismatches = run.storedMismatches ?? [];
  const shown = mismatches.slice(0, MAX_MISMATCH_WARNINGS).map((m) => `in the ${side} file, ${m}; compare uses the value recomputed from the checks`);
  const more = mismatches.length - shown.length;
  if (more > 0) shown.push(`${more} more stored ${plural(more, "figure", "figures")} in the ${side} file ${plural(more, "differs", "differ")} from the checks`);
  return shown;
}

function runReliability(run: ComparableRun): RunReliability | null {
  return run.reliability === undefined ? null : { k: run.reliability.k, passHatK: run.reliability.passHatK };
}

function reliabilityWarnings(baseline: RunReliability | null, candidate: RunReliability | null): string[] {
  if (baseline === null || candidate === null || baseline.k === candidate.k) return [];
  return [`the runs used different repeat counts (k = ${baseline.k} and k = ${candidate.k}), so their pass^k values measure different things`];
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

function unscoredWarning(cases: readonly CaseComparison[], side: "baseline" | "candidate"): string[] {
  const count = cases.filter((c) => c[side]?.score === null).length;
  if (count === 0) return [];
  return [`${count} ${count === 1 ? "case was" : "cases were"} not scored in the ${side} (all checks skipped, for example no judge key); ${count === 1 ? "it is" : "they are"} left out of every test`];
}

/**
 * Cases that went from pass to fail with no lower score, for example because the failed check has weight 0. The
 * verdict test reads only scores, so it does not see them; the any gate does.
 */
function hiddenRegressionWarning(scored: readonly CaseComparison[]): string[] {
  const hidden = scored.filter((c) => c.change === "regressed" && (c.candidate?.score as number) >= (c.baseline?.score as number) - SCORE_EPSILON).map((c) => c.caseId);
  if (hidden.length === 0) return [];
  const shown = hidden.slice(0, 5).map(quoted).join(", ");
  const more = hidden.length > 5 ? ` and ${hidden.length - 5} more` : "";
  const one = hidden.length === 1;
  return [
    `${hidden.length} ${one ? "case" : "cases"} went from pass to fail without a lower score (${shown}${more}), for example because the failed check has weight 0, so the verdict test does not see ${one ? "it" : "them"}; --fail-on-regression any fails on ${one ? "it" : "them"}`,
  ];
}

function scoringWarnings(both: readonly CaseComparison[], scored: readonly CaseComparison[]): string[] {
  const warnings = [...unscoredWarning(both, "baseline"), ...unscoredWarning(both, "candidate"), ...hiddenRegressionWarning(scored)];
  const mixed = scored.filter((c) => c.baseline?.fromAttempts !== c.candidate?.fromAttempts).map((c) => c.caseId);
  if (mixed.length > 0) {
    const shown = mixed.slice(0, 5).map((id) => `"${id}"`).join(", ");
    const more = mixed.length > 5 ? ` and ${mixed.length - 5} more` : "";
    warnings.push(
      `${mixed.length} shared ${plural(mixed.length, "case is", "cases are")} scored by attempt pass rate in one run and by check scores in the other (${shown}${more}), so ${plural(mixed.length, "its", "their")} score differences mix two measures`,
    );
  }
  return warnings;
}

/** Compares a baseline run with a candidate run. Cases are matched by caseId. */
export function compareRuns(base: ComparableRun, cand: ComparableRun, opts: CompareOptions): Comparison {
  const cases = matchCases(base, cand);
  const counts: Record<Change, number> = { fixed: 0, regressed: 0, improved: 0, worsened: 0, same: 0, unscored: 0, added: 0, removed: 0 };
  for (const c of cases) counts[c.change] += 1;
  const both = cases.filter((c) => c.baseline !== null && c.candidate !== null);
  const scored = both.filter((c) => c.change !== "unscored");
  const baselineScores = scored.map((c) => c.baseline?.score as number);
  const candidateScores = scored.map((c) => c.candidate?.score as number);
  const signFlip = signFlipTest(
    candidateScores.map((score, i) => score - (baselineScores[i] as number)),
    { iterations: opts.iterations, rng: seededRng(opts.seed) },
  );
  const boot = pairedBootstrap(baselineScores, candidateScores, { iterations: opts.iterations, alpha: opts.alpha, rng: seededRng(opts.seed) });
  const { verdict, reason } = decide(signFlip, scored.length, opts.alpha);
  const reliability = { baseline: runReliability(base), candidate: runReliability(cand) };
  return {
    cases,
    counts,
    shared: both.length,
    mcnemar: mcnemar(counts.regressed, counts.fixed),
    signFlip,
    bootstrap: boot,
    scoredPairs: scored.length,
    alpha: opts.alpha,
    verdict,
    verdictReason: reason,
    usesAttempts: cases.some((c) => c.baseline?.fromAttempts === true || c.candidate?.fromAttempts === true),
    baselineOverall: base.summary.overall,
    candidateOverall: cand.summary.overall,
    baselinePassed: cases.filter((c) => c.baseline?.passed === true).length,
    candidatePassed: cases.filter((c) => c.candidate?.passed === true).length,
    warnings: [...mismatchWarnings(base, "baseline"), ...mismatchWarnings(cand, "candidate"), ...warningsFor(base, cand, both.length), ...scoringWarnings(both, scored), ...reliabilityWarnings(reliability.baseline, reliability.candidate)],
    reliability,
  };
}

export interface GateOptions {
  /** When true, baseline cases missing from the candidate do not fail the gate (they still get a warning). */
  allowMissing: boolean;
}

/** At most this many missing case ids are named when missing cases fail the gate; the rest are counted. */
export const MAX_MISSING_LISTED = 10;

function regressionReason(policy: FailPolicy, result: Comparison): string | null {
  if (policy === "significant" && result.verdict === "regression") return `significant regression, ${result.verdictReason}`;
  if (policy === "any") {
    // Any shared case from pass to fail, or a lower overall score, fails; no test is involved.
    if (result.counts.regressed > 0) return `${result.counts.regressed} case${result.counts.regressed === 1 ? "" : "s"} went from pass to fail`;
    const { baselineOverall: b, candidateOverall: c } = result;
    if (b !== null && c !== null && c < b - SCORE_EPSILON) return "the overall score dropped";
  }
  return null;
}

/** Why missing cases fail the gate, naming the first MAX_MISSING_LISTED, or null when none is missing. */
function missingReason(result: Comparison): string | null {
  const missing = result.cases.filter((c) => c.change === "removed").map((c) => c.caseId);
  if (missing.length === 0) return null;
  const shown = missing.slice(0, MAX_MISSING_LISTED).map(quoted).join(", ");
  const more = missing.length > MAX_MISSING_LISTED ? ` and ${missing.length - MAX_MISSING_LISTED} more` : "";
  const one = missing.length === 1;
  return `${missing.length} baseline ${one ? "case is" : "cases are"} missing from the candidate (${shown}${more}), and a dropped case could hide a regression; use --allow-missing if ${one ? "it was" : "they were"} removed on purpose`;
}

/**
 * Whether the policy fails the build, and why. Under significant or any, baseline cases missing from the candidate
 * fail it too, unless options.allowMissing is set. The policy none never fails.
 */
export function gate(policy: FailPolicy, result: Comparison, options: GateOptions = { allowMissing: false }): { failed: boolean; reason: string } {
  if (policy === "none") return { failed: false, reason: "" };
  const reasons = [regressionReason(policy, result), options.allowMissing ? null : missingReason(result)].filter((r) => r !== null);
  return { failed: reasons.length > 0, reason: reasons.join("; ") };
}
