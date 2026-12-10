// Compares two runs case by case and applies the statistical tests. Pure functions, no I/O.
import { attemptScore } from "../runner.ts";
import { summarise } from "../score.ts";
import { mcnemar, pairedBootstrap, seededRng, signFlipTest } from "../stats/index.ts";
import type { CheckResult } from "../types.ts";
import type { ComparableRun } from "./load.ts";
import { deterministicChecks, judgingGap } from "./skipped.ts";
import type { JudgingGap } from "./skipped.ts";

/** A score change smaller than this counts as no change. */
export const SCORE_EPSILON = 1e-9;
/** Fewer shared cases than this gets a warning. */
export const MIN_SHARED_CASES = 10;
/** With several attempts, a case counts as passed at this pass rate or higher. */
export const ATTEMPT_PASS_RATE = 0.5;
/** Fewer cases with a changed score than this are never called a significant change. */
export const MIN_CHANGED_CASES = 5;

/**
 * "unscored": in both runs, but with no score over the checks compared in at least one of them (see NoScoreCause), so
 * the case is left out of every test.
 */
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

/**
 * What a shared case's score measures, the same in both runs. "pass rate": the share of its attempts that passed,
 * used when the case ran several times in both runs. "check score": its check scores weighted by check weight, used
 * otherwise. For a case that ran several times, that is over the checks of all its attempts, as the run summary
 * counts them. So a case that ran several times in one run and once in the other is scored the same way in both.
 */
export type Measure = "pass rate" | "check score";

/**
 * Why a case has no score in a run, over the checks compared: it has no checks, all its checks were skipped, or its
 * checks ran but have weight 0 ("ran with weight 0" when the rest were skipped). Scored by pass rate, only the first
 * two apply, as an attempt pass rate does not read weights.
 */
export type NoScoreCause = "no checks" | "all skipped" | "weight 0" | "ran with weight 0";

export interface CaseComparison {
  caseId: string;
  /** With a judging gap, the outcomes are those of the case's checks that are not judged, in both runs. */
  baseline: CaseOutcome | null;
  candidate: CaseOutcome | null;
  change: Change;
  /** Judged checks that one run skipped and the other judged (see skipped.ts), or null when there are none. */
  judgingGap: JudgingGap | null;
  /** Why the outcome on each side has no score, or null when it has one or the case is not in that run. */
  noScore: { baseline: NoScoreCause | null; candidate: NoScoreCause | null };
  /** What the score measures (see Measure). For a case in one run only, what that run's own score measures. */
  measure: Measure;
  /** True for a shared case that ran several times in one run and once in the other, so it is scored by check score. */
  repeatedInOneRun: boolean;
}

/** The shared cases in which one run skipped judged checks that the other run judged. */
export interface SkippedJudged {
  /** Case ids, in case order. */
  cases: string[];
  /** The judged checks this run skipped in those cases. */
  checks: number;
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
  /** True when a case in either run ran several times, so the 50% attempt rule decides whether it passed. */
  usesAttempts: boolean;
  /** Shared cases that ran several times in one run and once in the other, in case order (see Measure). */
  repeatedInOneRun: string[];
  baselineOverall: number | null;
  candidateOverall: number | null;
  baselinePassed: number;
  candidatePassed: number;
  warnings: string[];
  /** pass^k of each run, or null for a run without repeat. For information: the verdict does not use it. */
  reliability: { baseline: RunReliability | null; candidate: RunReliability | null };
  /**
   * Judged checks skipped in one run and judged in the other, by the run that skipped them. Those cases are compared
   * on their deterministic checks only; leftOut counts the ones that have none, so no score over the checks compared.
   */
  skippedJudged: { candidate: SkippedJudged; baseline: SkippedJudged; leftOut: number };
  /**
   * The overall scores over the checks compared: the checks of the shared cases that have a score in both runs (the
   * scoredPairs cases), without the judged checks of cases with a judging gap. Cases in only one run are left out,
   * so added cases cannot lift the candidate's score. Equal to baselineOverall and candidateOverall when both runs
   * have the same cases, all scored, and no gap. The any gate reads these.
   */
  comparedOverall: { baseline: number | null; candidate: number | null };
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

/** The pass rate over attempts where a check ran. An attempt with passed null ran no check, so it is left out. */
function fromAttempts(passes: ReadonlyArray<boolean | null>): CaseOutcome {
  const scored = passes.filter((p) => p !== null);
  if (scored.length === 0) return { score: null, passed: false, fromAttempts: true };
  const rate = scored.filter((p) => p).length / scored.length;
  return { score: rate, passed: rate >= ATTEMPT_PASS_RATE, fromAttempts: true };
}

/** Each attempt's pass or fail recomputed from its checks that are not judged, found by details.attempt. */
function deterministicAttemptPasses(c: RunCase, attempts: number): Array<boolean | null> {
  const checks = deterministicChecks(c.checks);
  return Array.from({ length: attempts }, (_, i) => attemptScore(checks.filter((k) => k.details?.attempt === i + 1).map(asCheckResult)).passed);
}

/** The number of attempts the case stores; 0 for a case that ran once. */
function attemptCount(c: RunCase): number {
  return c.attempts?.length ?? 0;
}

/** What a case's score measures in a run of its own: the pass rate when it ran several times. */
function ownMeasure(c: RunCase): Measure {
  return attemptCount(c) > 0 ? "pass rate" : "check score";
}

/**
 * The measure a shared case is compared on, the same in both runs and the same either way round: the attempt pass
 * rate when it ran several times in both runs, otherwise the check score. A run that used repeat and one that did not
 * have no pass rate in common, as one try of a case that passes 3 of 4 checks scores 0.75 by checks and 0 as an
 * attempt. Both have a check score, and a case run several times gives the mean over its attempts' checks, which
 * estimates the same thing as the check score of one run.
 */
export function caseMeasure(baseline: RunCase, candidate: RunCase): Measure {
  return attemptCount(baseline) > 0 && attemptCount(candidate) > 0 ? "pass rate" : "check score";
}

/**
 * Case score and pass status. A case that ran several times passes when at least ATTEMPT_PASS_RATE of the attempts
 * where a check ran passed. Its score is that pass rate, or with measure "check score" the mean score of the checks
 * of all its attempts, weighted by check weight, from the runner's attemptScore as in the run summary. A case that
 * ran once gets both from attemptScore: that weighted mean, and a pass when every check that ran passed. measure
 * defaults to the case's own (ownMeasure) and only matters for a case that ran several times. With judgedLeftOut, only
 * the checks that are not judged count, so a case with a judging gap is scored on the same kind of checks in both runs.
 */
export function caseOutcome(c: RunCase, judgedLeftOut = false, measure: Measure = ownMeasure(c)): CaseOutcome {
  const { score, passed } = attemptScore((judgedLeftOut ? deterministicChecks(c.checks) : c.checks).map(asCheckResult));
  const attempts = attemptCount(c);
  // When no check ran, score and passed are null: the case has no score and does not pass.
  if (attempts === 0) return { score, passed: passed === true, fromAttempts: false };
  const byAttempts = fromAttempts(judgedLeftOut ? deterministicAttemptPasses(c, attempts) : (c.attempts ?? []).map((a) => a.passed));
  return measure === "pass rate" ? byAttempts : { score, passed: byAttempts.passed, fromAttempts: false };
}

/**
 * Why the case has no score over the checks compared (see caseOutcome), or null when it has one. With judgedLeftOut,
 * only its checks that are not judged count, and those are never skipped.
 */
export function noScoreCause(c: RunCase, judgedLeftOut = false, measure: Measure = ownMeasure(c)): NoScoreCause | null {
  if (caseOutcome(c, judgedLeftOut, measure).score !== null) return null;
  const checks = judgedLeftOut ? deterministicChecks(c.checks) : c.checks;
  const ran = checks.filter((k) => k.status !== "skipped").length;
  if (checks.length === 0) return "no checks";
  if (ran === 0) return "all skipped";
  return ran === checks.length ? "weight 0" : "ran with weight 0";
}

/**
 * The cause as a clause about one case ("it has no checks") or several ("they have no checks"). With
 * deterministicOnly, it is about the checks that are not judged, as for a case with a judging gap.
 */
export function noScoreClause(cause: NoScoreCause, many: boolean, deterministicOnly = false): string {
  const checks = deterministicOnly ? "deterministic checks" : "checks";
  const [it, its, has] = many ? ["they", "their", "have"] : ["it", "its", "has"];
  const clauses: Record<NoScoreCause, string> = {
    "no checks": `${it} ${has} no ${checks}`,
    "all skipped": `all ${its} ${checks} were skipped`,
    "weight 0": `${its} ${checks} have weight 0`,
    "ran with weight 0": `${its} ${checks} that ran have weight 0 and the rest were skipped`,
  };
  return clauses[cause];
}

/**
 * The causes of a group of unscored cases: one clause when they share it ("their checks have weight 0"), otherwise a
 * count for each ("6 because their checks have weight 0, 2 because they have no checks"), in order of first use.
 */
export function noScoreBreakdown(causes: ReadonlyArray<{ cause: NoScoreCause; deterministicOnly: boolean }>): string {
  const groups = new Map<string, { cause: NoScoreCause; deterministicOnly: boolean; count: number }>();
  for (const c of causes) {
    const key = `${c.cause}/${c.deterministicOnly}`;
    const group = groups.get(key) ?? { ...c, count: 0 };
    group.count += 1;
    groups.set(key, group);
  }
  const list = [...groups.values()];
  const [only] = list;
  if (list.length === 1 && only !== undefined) return noScoreClause(only.cause, causes.length > 1, only.deterministicOnly);
  return list.map((g) => `${g.count} because ${noScoreClause(g.cause, g.count > 1, g.deterministicOnly)}`).join(", ");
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

/** One case of one run, scored on the checks and the measure the comparison uses for it. */
function sideOutcome(c: RunCase | undefined, judgedLeftOut: boolean, measure: Measure): { outcome: CaseOutcome | null; cause: NoScoreCause | null } {
  if (c === undefined) return { outcome: null, cause: null };
  return { outcome: caseOutcome(c, judgedLeftOut, measure), cause: noScoreCause(c, judgedLeftOut, measure) };
}

/**
 * Pairs the cases by id. A shared case is scored on one measure in both runs (caseMeasure), so the same results give
 * the same score whether or not a run used repeat. A shared case with a judging gap is scored in both runs on its
 * checks that are not judged, so a skipped rubric can neither hide a regression nor turn a failed rubric into a fix.
 */
function matchCases(base: ComparableRun, cand: ComparableRun): CaseComparison[] {
  const baseById = new Map(base.cases.map((c) => [c.caseId, c]));
  const candById = new Map(cand.cases.map((c) => [c.caseId, c]));
  const ids = [...new Set([...baseById.keys(), ...candById.keys()])];
  return ids.map((caseId) => {
    const b = baseById.get(caseId);
    const c = candById.get(caseId);
    const shared = b !== undefined && c !== undefined;
    const gap = shared ? judgingGap(b.checks, c.checks) : null;
    const measure = shared ? caseMeasure(b, c) : ownMeasure((b ?? c) as RunCase);
    const baseline = sideOutcome(b, gap !== null, measure);
    const candidate = sideOutcome(c, gap !== null, measure);
    const repeatedInOneRun = shared && (attemptCount(b) > 0) !== (attemptCount(c) > 0);
    const noScore = { baseline: baseline.cause, candidate: candidate.cause };
    return { caseId, baseline: baseline.outcome, candidate: candidate.outcome, change: classify(baseline.outcome, candidate.outcome), judgingGap: gap, noScore, measure, repeatedInOneRun };
  });
}

function skippedBy(cases: readonly CaseComparison[], side: "baselineSkipped" | "candidateSkipped"): SkippedJudged {
  const hit = cases.filter((c) => (c.judgingGap?.[side] ?? 0) > 0);
  return { cases: hit.map((c) => c.caseId), checks: hit.reduce((n, c) => n + (c.judgingGap?.[side] ?? 0), 0) };
}

/**
 * The overall score of a run over the `scored` cases only (shared, with a score in both runs), computed with
 * summarise. A case with a judging gap counts only its checks that are not judged, as its case score does.
 */
function comparedOverall(run: ComparableRun, scored: readonly CaseComparison[]): number | null {
  const hasGap = new Map(scored.map((c) => [c.caseId, c.judgingGap !== null]));
  const checks = run.cases.flatMap((c) => {
    const gap = hasGap.get(c.caseId);
    if (gap === undefined) return [];
    return gap ? deterministicChecks(c.checks) : c.checks;
  });
  return summarise(checks.map(asCheckResult)).overall;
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

/**
 * Shared cases with no score over all their checks in the run on `side`, on the measure they are compared on, with
 * why; a judging gap does not change this count.
 */
function unscoredWarning(run: ComparableRun, both: readonly CaseComparison[], side: "baseline" | "candidate"): string[] {
  const measures = new Map(both.map((c) => [c.caseId, c.measure]));
  const causes = run.cases.flatMap((c) => {
    const measure = measures.get(c.caseId);
    const cause = measure === undefined ? null : noScoreCause(c, false, measure);
    return cause === null ? [] : [{ cause, deterministicOnly: false }];
  });
  const count = causes.length;
  if (count === 0) return [];
  return [`${count} ${count === 1 ? "case was" : "cases were"} not scored in the ${side} (${noScoreBreakdown(causes)}); ${count === 1 ? "it is" : "they are"} left out of every test`];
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

function scoringWarnings(base: ComparableRun, cand: ComparableRun, both: readonly CaseComparison[], scored: readonly CaseComparison[]): string[] {
  return [...unscoredWarning(base, both, "baseline"), ...unscoredWarning(cand, both, "candidate"), ...hiddenRegressionWarning(scored)];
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
  const gaps = both.filter((c) => c.judgingGap !== null);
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
    usesAttempts: [...base.cases, ...cand.cases].some((c) => attemptCount(c) > 0),
    repeatedInOneRun: cases.filter((c) => c.repeatedInOneRun).map((c) => c.caseId),
    baselineOverall: base.summary.overall,
    candidateOverall: cand.summary.overall,
    // Each run's own passed cases, over all its checks, as in its run summary.
    baselinePassed: base.cases.filter((c) => caseOutcome(c).passed).length,
    candidatePassed: cand.cases.filter((c) => caseOutcome(c).passed).length,
    warnings: [...mismatchWarnings(base, "baseline"), ...mismatchWarnings(cand, "candidate"), ...warningsFor(base, cand, both.length), ...scoringWarnings(base, cand, both, scored), ...reliabilityWarnings(reliability.baseline, reliability.candidate)],
    reliability,
    skippedJudged: { candidate: skippedBy(gaps, "candidateSkipped"), baseline: skippedBy(gaps, "baselineSkipped"), leftOut: gaps.filter((c) => c.change === "unscored").length },
    comparedOverall: { baseline: comparedOverall(base, scored), candidate: comparedOverall(cand, scored) },
  };
}

export interface GateOptions {
  /**
   * When true, baseline cases missing from the candidate, and shared cases the baseline scored and the candidate did
   * not, do not fail the gate (they still get a warning).
   */
  allowMissing: boolean;
  /**
   * When true, judged checks the candidate skipped where the baseline judged them do not fail the gate. Those cases
   * are still compared on their deterministic checks only, and listed.
   */
  allowSkipped?: boolean;
}

/** At most this many missing case ids are named when missing cases fail the gate; the rest are counted. */
export const MAX_MISSING_LISTED = 10;

/** A score as a percentage with one decimal, so that a small drop still shows two different numbers. */
function percent(score: number): string {
  return `${(score * 100).toFixed(1)}%`;
}

/**
 * Why the any policy fails, or null. It fails on any shared case that went from pass to fail or kept its pass or
 * fail with a lower score (a failed retrieval check that scored lower, a lower attempt pass rate). Without such a
 * case it still fails when the overall score over the shared, scored cases dropped, for example because a check's
 * weight changed. Cases in only one run never count: added ones cannot lift a drop out of sight, and missing ones
 * fail the gate on their own (missingReason). No test is involved.
 */
function anyReason(result: Comparison): string | null {
  const { regressed, worsened } = result.counts;
  const reasons: string[] = [];
  if (regressed > 0) reasons.push(`${regressed} ${plural(regressed, "case", "cases")} went from pass to fail`);
  if (worsened > 0) reasons.push(`${worsened} ${plural(worsened, "case", "cases")} kept ${plural(worsened, "its", "their")} pass or fail but scored lower`);
  if (reasons.length > 0) return reasons.join("; ");
  // Over the checks compared, so judged checks that only one run judged neither lower nor raise it.
  const { baseline: b, candidate: c } = result.comparedOverall;
  if (b === null || c === null || c >= b - SCORE_EPSILON) return null;
  const shared = `${result.scoredPairs} ${plural(result.scoredPairs, "case", "cases")} scored in both runs`;
  return `the overall score over the ${shared} dropped from ${percent(b)} to ${percent(c)}`;
}

function regressionReason(policy: FailPolicy, result: Comparison): string | null {
  if (policy === "significant" && result.verdict === "regression") return `significant regression, ${result.verdictReason}`;
  return policy === "any" ? anyReason(result) : null;
}

/** The first MAX_MISSING_LISTED case ids, quoted, with a count of the rest. */
export function listedIds(ids: readonly string[]): string {
  const shown = ids.slice(0, MAX_MISSING_LISTED).map(quoted).join(", ");
  return ids.length > MAX_MISSING_LISTED ? `${shown} and ${ids.length - MAX_MISSING_LISTED} more` : shown;
}

/** Why missing cases fail the gate, naming the first MAX_MISSING_LISTED, or null when none is missing. */
function missingReason(result: Comparison): string | null {
  const missing = result.cases.filter((c) => c.change === "removed").map((c) => c.caseId);
  if (missing.length === 0) return null;
  const one = missing.length === 1;
  return `${missing.length} baseline ${one ? "case is" : "cases are"} missing from the candidate (${listedIds(missing)}), and a dropped case could hide a regression; use --allow-missing if ${one ? "it was" : "they were"} removed on purpose`;
}

/**
 * Why shared cases that have a score in the baseline and none in the candidate fail the gate, or null when there are
 * none. Setting a regressed case's checks to weight 0, or removing them, takes it out of every test as surely as
 * deleting it, so such cases fail the gate as missing ones do. The outcomes are those compared, so a case with a
 * judging gap counts here only when its deterministic checks lost their score; a gap alone has its own rule
 * (skippedReason). A case unscored in the baseline and scored in the candidate never counts.
 */
function unscoredReason(result: Comparison): string | null {
  const lost = result.cases.filter((c) => c.noScore.baseline === null && c.baseline !== null && c.noScore.candidate !== null);
  if (lost.length === 0) return null;
  const one = lost.length === 1;
  const causes = lost.map((c) => ({ cause: c.noScore.candidate as NoScoreCause, deterministicOnly: c.judgingGap !== null }));
  return `${lost.length} ${one ? "case has" : "cases have"} a score in the baseline and none in the candidate (${listedIds(lost.map((c) => c.caseId))}; ${noScoreBreakdown(causes)}), and a case with no score could hide a regression; use --allow-missing if that was on purpose`;
}

/**
 * Why judged checks the candidate skipped fail the gate, or null when it skipped none that the baseline judged. A
 * judged regression in those cases cannot be seen, so a passing verdict would claim more than compare knows.
 */
function skippedReason(result: Comparison): string | null {
  const { cases, checks } = result.skippedJudged.candidate;
  if (cases.length === 0) return null;
  const one = cases.length === 1;
  return `the candidate skipped ${checks} judged ${plural(checks, "check", "checks")} in ${cases.length} ${plural(cases.length, "case", "cases")} that the baseline judged (${listedIds(cases)}), so a judged regression there would not show; judge the candidate again, or use --allow-skipped to compare ${one ? "that case on its" : "those cases on their"} deterministic checks only`;
}

/**
 * Whether the policy fails the build, and why. Under significant or any, it also fails when the candidate skipped
 * judged checks that the baseline judged, unless options.allowSkipped is set, and when baseline cases are missing from
 * the candidate or have no score in it, unless options.allowMissing is set. The policy none never fails.
 */
export function gate(policy: FailPolicy, result: Comparison, options: GateOptions = { allowMissing: false }): { failed: boolean; reason: string } {
  if (policy === "none") return { failed: false, reason: "" };
  const reasons = [
    regressionReason(policy, result),
    options.allowSkipped === true ? null : skippedReason(result),
    options.allowMissing ? null : missingReason(result),
    options.allowMissing ? null : unscoredReason(result),
  ].filter((r) => r !== null);
  return { failed: reasons.length > 0, reason: reasons.join("; ") };
}
