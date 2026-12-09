// Significance tests for comparing two runs: McNemar's test, a paired sign-flip permutation test and a paired bootstrap.

import type { Rng } from "./rng.ts";
import { mean, percentileInterval } from "./descriptive.ts";
import { choose } from "./proportions.ts";
import { chiSquare1Survival } from "./special.ts";
import { seededRng } from "./rng.ts";
import { bootstrapSettings, randomIndex, requireFinite, requireInteger } from "./validate.ts";

/** Below this many discordant pairs McNemar's test uses the exact binomial form. */
const EXACT_BELOW = 25;

/** P(X <= m) for X ~ Binomial(n, 0.5). */
function binomialHalfCdf(m: number, n: number): number {
  let total = 0;
  for (let i = 0; i <= m; i++) total += choose(n, i);
  return total / 2 ** n;
}

/**
 * McNemar's test on discordant pairs: b = pass in A and fail in B, c = fail in A and pass in B.
 * Exact two-sided binomial test when b + c < 25, otherwise chi-square with continuity correction.
 *
 * - Exact: p = min(1, 2 * P(X <= min(b, c))) with X ~ Binomial(b + c, 0.5); statistic is null. b + c = 0 gives p 1.
 * - Chi-square: statistic = max(0, |b - c| - 1)^2 / (b + c) and p = P(chi-square(1) >= statistic), computed as
 *   erfc(sqrt(statistic / 2)). The max(0, ...) only matters when b = c, where the plain Edwards correction would
 *   over-correct to (0 - 1)^2; with it, b = c gives statistic 0 and p 1, as the exact test does.
 * b and c must be non-negative integers; a RangeError is thrown otherwise.
 */
export function mcnemar(b: number, c: number): { b: number; c: number; statistic: number | null; pValue: number; method: "exact" | "chi2-cc" } {
  requireInteger("b", b, 0);
  requireInteger("c", c, 0);
  const discordant = b + c;
  if (discordant < EXACT_BELOW) {
    const pValue = Math.min(1, 2 * binomialHalfCdf(Math.min(b, c), discordant));
    return { b, c, statistic: null, pValue, method: "exact" };
  }
  const statistic = Math.max(0, Math.abs(b - c) - 1) ** 2 / discordant;
  return { b, c, statistic, pValue: chiSquare1Survival(statistic), method: "chi2-cc" };
}

/** Up to this many non-zero differences the sign-flip test enumerates all 2^n sign patterns. */
export const SIGN_FLIP_EXACT_MAX = 16;
/** Differences at most this far from 0 count as no change in the sign-flip test. */
export const ZERO_DIFFERENCE = 1e-9;

export interface SignFlipResult {
  /** Differences whose absolute value is above ZERO_DIFFERENCE. Only these can flip sign. */
  nonZero: number;
  /** Mean of all differences, zeros included. */
  meanDiff: number;
  /** P(|S*| >= |S|), where S is the sum of the non-zero differences and S* the sum after random sign flips. */
  pTwoSided: number;
  /** P(S* <= S) when S < 0, P(S* >= S) when S > 0, and 1 when S = 0. */
  pOneSided: number;
  method: "exact" | "monte-carlo";
  /** Sign patterns used: 2^nonZero when exact, the number of random draws for Monte Carlo. */
  patterns: number;
}

/** Sums of |d| with every sign pattern, indexed by bitmask (bit i set means +|d_i|). */
function allSignedSums(magnitudes: readonly number[]): Float64Array {
  const count = 2 ** magnitudes.length;
  const sums = new Float64Array(count);
  sums[0] = -magnitudes.reduce((total, m) => total + m, 0);
  for (let mask = 1; mask < count; mask++) {
    const lowest = mask & -mask;
    sums[mask] = (sums[mask ^ lowest] as number) + 2 * (magnitudes[31 - Math.clz32(lowest)] as number);
  }
  return sums;
}

function randomSignedSum(magnitudes: readonly number[], rng: Rng): number {
  let total = 0;
  for (const m of magnitudes) total += rng() < 0.5 ? -m : m;
  return total;
}

/**
 * Paired sign-flip permutation test (Fisher's randomisation test for paired data) on differences such as
 * candidate score minus baseline score per case. Under the null hypothesis each difference is as likely to be
 * positive as negative, so the observed sum S is compared with the sums after flipping signs at random.
 *
 * - Differences within ZERO_DIFFERENCE of 0 are dropped: they carry no sign. nonZero counts the rest.
 * - Exact when nonZero <= SIGN_FLIP_EXACT_MAX (all 2^n patterns, the observed one included), so on differences of
 *   0, -1 and +1 it equals the exact McNemar test: two-sided 6 vs 0 gives 0.03125, 7 vs 1 gives 0.0703125.
 * - Otherwise Monte Carlo with `iterations` random patterns (default 10000): p = (count + 1) / (iterations + 1),
 *   which never reaches 0. rng defaults to seededRng(1), so results are reproducible.
 * - Comparisons allow a relative tolerance of 1e-9, so sums that differ only by rounding count as equal.
 * - No non-zero differences, or a sum of 0, gives both p-values 1.
 * Every difference must be finite (RangeError otherwise).
 */
export function signFlipTest(diffs: readonly number[], opts: { iterations?: number; rng?: Rng } = {}): SignFlipResult {
  requireFinite("diffs", diffs);
  const iterations = opts.iterations ?? 10000;
  requireInteger("iterations", iterations, 1);
  const meanDiff = mean(diffs) ?? 0;
  const magnitudes = diffs.filter((d) => Math.abs(d) > ZERO_DIFFERENCE).map(Math.abs);
  const observed = diffs.reduce((total, d) => (Math.abs(d) > ZERO_DIFFERENCE ? total + d : total), 0);
  const nonZero = magnitudes.length;
  const tolerance = 1e-9 * Math.max(1, magnitudes.reduce((total, m) => total + m, 0));
  const exact = nonZero <= SIGN_FLIP_EXACT_MAX;
  const result = { nonZero, meanDiff, method: exact ? ("exact" as const) : ("monte-carlo" as const) };
  if (Math.abs(observed) <= tolerance) return { ...result, pTwoSided: 1, pOneSided: 1, patterns: exact ? 2 ** nonZero : 0 };

  const asExtreme = (s: number): boolean => Math.abs(s) >= Math.abs(observed) - tolerance;
  const sameSide = (s: number): boolean => (observed < 0 ? s <= observed + tolerance : s >= observed - tolerance);
  if (exact) {
    const sums = allSignedSums(magnitudes);
    let twoSided = 0;
    let oneSided = 0;
    for (const s of sums) {
      if (asExtreme(s)) twoSided++;
      if (sameSide(s)) oneSided++;
    }
    return { ...result, pTwoSided: twoSided / sums.length, pOneSided: oneSided / sums.length, patterns: sums.length };
  }
  const rng = opts.rng ?? seededRng(1);
  let twoSided = 0;
  let oneSided = 0;
  for (let i = 0; i < iterations; i++) {
    const s = randomSignedSum(magnitudes, rng);
    if (asExtreme(s)) twoSided++;
    if (sameSide(s)) oneSided++;
  }
  return { ...result, pTwoSided: (twoSided + 1) / (iterations + 1), pOneSided: (oneSided + 1) / (iterations + 1), patterns: iterations };
}

function resampledMean(values: readonly number[], rng: Rng): number {
  let total = 0;
  for (let i = 0; i < values.length; i++) total += values[randomIndex(rng, values.length)] as number;
  return total / values.length;
}

/**
 * Paired bootstrap on per-item score differences (b[i] - a[i]): mean difference, percentile interval and
 * a two-sided p-value (twice the smaller tail share of resampled means at or beyond 0, capped at 1).
 *
 * Use the interval to show the size of a change, not to decide whether there is one: when every difference is
 * the same (for example one changed item among unchanged ones, or every item moving by 0.01), every resample has
 * the same mean, so the interval has zero width and the p-value is as small as it can be. signFlipTest is the test.
 *
 * Method: a is the baseline and b the candidate, so a positive difference means the candidate scored higher.
 * Each of B iterations (default 5000) resamples the n differences with replacement and records their mean.
 * lo and hi are the alpha / 2 and 1 - alpha / 2 quantiles (default alpha 0.05) of those B means. The p-value is
 * min(1, 2 * min((#{mean* <= 0} + 1) / (B + 1), (#{mean* >= 0} + 1) / (B + 1))); the + 1 terms keep it above 0,
 * so the smallest possible value is 2 / (B + 1). All-zero differences give p 1.
 * a and b must have the same length and hold finite numbers (RangeError otherwise). Empty arrays give
 * meanDiff 0, lo 0, hi 0, pValue 1 and iterations 0. rng defaults to seededRng(1), so results are reproducible.
 */
export function pairedBootstrap(
  a: readonly number[],
  b: readonly number[],
  opts: { iterations?: number; alpha?: number; rng?: Rng } = {},
): { meanDiff: number; lo: number; hi: number; pValue: number; iterations: number } {
  if (a.length !== b.length) throw new RangeError(`paired scores need equal lengths, got ${a.length} and ${b.length}`);
  requireFinite("a", a);
  requireFinite("b", b);
  const { iterations, alpha, rng } = bootstrapSettings(opts, 5000);
  const diffs = b.map((score, i) => score - (a[i] as number));
  const meanDiff = mean(diffs);
  if (meanDiff === null) return { meanDiff: 0, lo: 0, hi: 0, pValue: 1, iterations: 0 };

  const means = Array.from({ length: iterations }, () => resampledMean(diffs, rng));
  const atOrBelow = means.filter((m) => m <= 0).length;
  const atOrAbove = means.filter((m) => m >= 0).length;
  const tail = Math.min(atOrBelow + 1, atOrAbove + 1) / (iterations + 1);
  return { meanDiff, ...percentileInterval(means, alpha), pValue: Math.min(1, 2 * tail), iterations };
}
