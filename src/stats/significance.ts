// Significance tests for comparing two runs: McNemar's test and a paired bootstrap.

import type { Rng } from "./rng.ts";
import { mean, percentileInterval } from "./descriptive.ts";
import { choose } from "./proportions.ts";
import { chiSquare1Survival } from "./special.ts";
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

function resampledMean(values: readonly number[], rng: Rng): number {
  let total = 0;
  for (let i = 0; i < values.length; i++) total += values[randomIndex(rng, values.length)] as number;
  return total / values.length;
}

/**
 * Paired bootstrap on per-item score differences (b[i] - a[i]): mean difference, percentile interval and
 * a two-sided p-value (twice the smaller tail share of resampled means at or beyond 0, capped at 1).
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
