// Compares two runs case by case and applies the statistical tests. Pure functions, no I/O.
import { mcnemar, pairedBootstrap, seededRng } from "../stats/index.ts";
import type { ComparableRun } from "./load.ts";

/** A score change smaller than this counts as no change. */
export const SCORE_EPSILON = 1e-9;
/** Fewer shared cases than this gets a warning. */
export const MIN_SHARED_CASES = 10;
/** With several attempts, a case counts as passed at this pass rate or higher. */
export const ATTEMPT_PASS_RATE = 0.5;

export type Change = "fixed" | "regressed" | "improved" | "worsened" | "same" | "added" | "removed";
export type Verdict = "regression" | "improvement" | "no significant change";
export type FailPolicy = "none" | "significant" | "any";

export interface CaseOutcome {
  /** Null when no check ran. */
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

export interface Comparison {
  cases: CaseComparison[];
  counts: Record<Change, number>;
  shared: number;
  mcnemar: ReturnType<typeof mcnemar>;
  bootstrap: ReturnType<typeof pairedBootstrap>;
  /** Cases in both runs that have a score in both, which is what the bootstrap uses. */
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
}

type RunCase = ComparableRun["cases"][number];

/** Case score and pass status. Several attempts use the attempt pass rate; otherwise the mean check score. */
export function caseOutcome(c: RunCase): CaseOutcome {
  if (c.attempts !== undefined && c.attempts.length > 0) {
    const rate = c.attempts.filter((a) => a.passed).length / c.attempts.length;
    return { score: rate, passed: rate >= ATTEMPT_PASS_RATE, fromAttempts: true };
  }
  const ran = c.checks.filter((k) => k.status !== "skipped");
  if (ran.length === 0) return { score: null, passed: false, fromAttempts: false };
  const total = ran.reduce((sum, k) => sum + (k.status === "error" ? 0 : k.score), 0);
  return { score: total / ran.length, passed: ran.every((k) => k.status === "pass"), fromAttempts: false };
}

export function classify(baseline: CaseOutcome | null, candidate: CaseOutcome | null): Change {
  if (baseline === null) return "added";
  if (candidate === null) return "removed";
  if (!baseline.passed && candidate.passed) return "fixed";
  if (baseline.passed && !candidate.passed) return "regressed";
  if (baseline.score !== null && candidate.score !== null) {
    const diff = candidate.score - baseline.score;
    if (diff > SCORE_EPSILON) return "improved";
    if (diff < -SCORE_EPSILON) return "worsened";
  }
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

function decide(
  test: ReturnType<typeof mcnemar>,
  boot: ReturnType<typeof pairedBootstrap>,
  alpha: number,
): { verdict: Verdict; reason: string } {
  const worseByMcnemar = test.pValue < alpha && test.b > test.c;
  const betterByMcnemar = test.pValue < alpha && test.c > test.b;
  const worseByBootstrap = boot.iterations > 0 && boot.hi < 0;
  const betterByBootstrap = boot.iterations > 0 && boot.lo > 0;
  const worse = worseByMcnemar || worseByBootstrap;
  const better = betterByMcnemar || betterByBootstrap;
  if (worse && better) return { verdict: "no significant change", reason: "the two tests point in opposite directions, so neither is trusted on its own" };
  const triggers = (mc: boolean, bs: boolean, side: "below" | "above"): string =>
    [mc ? `McNemar's test (p = ${formatP(test.pValue)}, below ${alpha})` : "", bs ? `the paired bootstrap (the ${Math.round((1 - alpha) * 100)}% interval is entirely ${side} zero)` : ""]
      .filter((t) => t !== "")
      .join(" and ");
  if (worse) return { verdict: "regression", reason: `triggered by ${triggers(worseByMcnemar, worseByBootstrap, "below")}` };
  if (better) return { verdict: "improvement", reason: `triggered by ${triggers(betterByMcnemar, betterByBootstrap, "above")}` };
  return { verdict: "no significant change", reason: `McNemar's test gave p = ${formatP(test.pValue)} and the bootstrap interval includes zero, at alpha ${alpha}` };
}

export function formatP(p: number): string {
  return p < 0.0001 ? "<0.0001" : p.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function warningsFor(base: ComparableRun, cand: ComparableRun, shared: number): string[] {
  const warnings: string[] = [];
  if (shared < MIN_SHARED_CASES) warnings.push(`only ${shared} case${shared === 1 ? " is" : "s are"} in both runs: too few cases for the tests to detect much`);
  if (base.suite !== cand.suite) warnings.push(`the runs used different suites ("${base.suite}" and "${cand.suite}")`);
  if (base.judge.id !== cand.judge.id) warnings.push(`the runs used different judges (${base.judge.id ?? "none"} and ${cand.judge.id ?? "none"})`);
  if (base.summary.judgeSkipped > 0) warnings.push(`the baseline skipped ${base.summary.judgeSkipped} judged check${base.summary.judgeSkipped === 1 ? "" : "s"}`);
  if (cand.summary.judgeSkipped > 0) warnings.push(`the candidate skipped ${cand.summary.judgeSkipped} judged check${cand.summary.judgeSkipped === 1 ? "" : "s"}`);
  return warnings;
}

/** Compares a baseline run with a candidate run. Cases are matched by caseId. */
export function compareRuns(base: ComparableRun, cand: ComparableRun, opts: CompareOptions): Comparison {
  const cases = matchCases(base, cand);
  const counts: Record<Change, number> = { fixed: 0, regressed: 0, improved: 0, worsened: 0, same: 0, added: 0, removed: 0 };
  for (const c of cases) counts[c.change] += 1;
  const both = cases.filter((c) => c.baseline !== null && c.candidate !== null);
  const test = mcnemar(counts.regressed, counts.fixed);
  const scored = both.filter((c) => c.baseline?.score != null && c.candidate?.score != null);
  const boot = pairedBootstrap(
    scored.map((c) => c.baseline?.score as number),
    scored.map((c) => c.candidate?.score as number),
    { iterations: opts.iterations, alpha: opts.alpha, rng: seededRng(opts.seed) },
  );
  const { verdict, reason } = decide(test, boot, opts.alpha);
  const warnings = warningsFor(base, cand, both.length);
  if (both.length > scored.length) warnings.push(`${both.length - scored.length} shared case${both.length - scored.length === 1 ? " has" : "s have"} no score in one run and is left out of the bootstrap`);
  return {
    cases,
    counts,
    shared: both.length,
    mcnemar: test,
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
    warnings,
  };
}

/** Whether the policy fails the build, and why. */
export function gate(policy: FailPolicy, result: Comparison): { failed: boolean; reason: string } {
  if (policy === "significant" && result.verdict === "regression") return { failed: true, reason: `significant regression, ${result.verdictReason}` };
  if (policy === "any") {
    if (result.counts.regressed > 0) return { failed: true, reason: `${result.counts.regressed} case${result.counts.regressed === 1 ? "" : "s"} went from pass to fail` };
    const { baselineOverall: b, candidateOverall: c } = result;
    if (b !== null && c !== null && c < b - SCORE_EPSILON) return { failed: true, reason: "the overall score dropped" };
  }
  return { failed: false, reason: "" };
}
