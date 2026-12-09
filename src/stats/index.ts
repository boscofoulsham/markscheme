// Statistics used by calibration, reliability and comparison. Pure functions, no dependencies.
// CONTRACT written by the lead: signatures are fixed; the stats builder implements them and may add
// helpers in other files under src/stats/. Every function is tested against textbook or hand-computed values.

/** A random number generator returning floats in [0, 1). */
export type Rng = () => number;

/** Deterministic generator (mulberry32) so splits and bootstraps are reproducible from a seed. */
export function seededRng(seed: number): Rng {
  void seed;
  throw new Error("not implemented");
}

export function mean(xs: readonly number[]): number | null {
  void xs;
  throw new Error("not implemented");
}

/** Sample variance (n - 1 denominator); null when fewer than 2 values. */
export function variance(xs: readonly number[]): number | null {
  void xs;
  throw new Error("not implemented");
}

/** Percentile with linear interpolation between closest ranks (type 7, as in R and NumPy). q in [0, 1]. */
export function quantile(sorted: readonly number[], q: number): number {
  void sorted;
  void q;
  throw new Error("not implemented");
}

/** Wilson score interval for successes out of n. z defaults to 1.959964 (95%). n = 0 gives { p: 0, lo: 0, hi: 1 }. */
export function wilson(successes: number, n: number, z?: number): { p: number; lo: number; hi: number } {
  void successes;
  void n;
  void z;
  throw new Error("not implemented");
}

/** Binomial coefficient as a float (exact for the sizes used here). */
export function choose(n: number, k: number): number {
  void n;
  void k;
  throw new Error("not implemented");
}

/** Unbiased pass@k (Chen et al. 2021): 1 - C(n - c, k) / C(n, k). Needs 1 <= k <= n. */
export function passAtK(n: number, c: number, k: number): number {
  void n;
  void c;
  void k;
  throw new Error("not implemented");
}

/** pass^k (Yao et al. 2024, tau-bench): C(c, k) / C(n, k), the chance that k attempts all pass. Needs 1 <= k <= n. */
export function passHatK(n: number, c: number, k: number): number {
  void n;
  void c;
  void k;
  throw new Error("not implemented");
}

export interface Confusion {
  tp: number;
  fp: number;
  tn: number;
  fn: number;
}

/** truth = human says pass; pred = judge says pass. */
export function confusion(pairs: ReadonlyArray<{ truth: boolean; pred: boolean }>): Confusion {
  void pairs;
  throw new Error("not implemented");
}

/** TPR, TNR, accuracy and Cohen's kappa; each null when undefined (zero denominator). */
export function classify(c: Confusion): { tpr: number | null; tnr: number | null; accuracy: number | null; kappa: number | null } {
  void c;
  throw new Error("not implemented");
}

/** Cohen's kappa for a 2x2 table; null when expected agreement is 1. */
export function cohensKappa(c: Confusion): number | null {
  void c;
  throw new Error("not implemented");
}

/** Rogan-Gladen corrected prevalence (p_obs + tnr - 1) / (tpr + tnr - 1), clipped to [0, 1]. Null when tpr + tnr <= 1. */
export function roganGladen(observed: number, tpr: number, tnr: number): number | null {
  void observed;
  void tpr;
  void tnr;
  throw new Error("not implemented");
}

/**
 * Bias-corrected pass rate with a percentile bootstrap interval: each iteration resamples the labelled
 * test pairs (for TPR and TNR) and the unlabelled judge verdicts (for p_obs) with replacement, then
 * applies Rogan-Gladen. Iterations where the correction is undefined are dropped (and counted).
 */
export function correctedPassRate(opts: {
  testPairs: ReadonlyArray<{ truth: boolean; pred: boolean }>;
  unlabelledPreds: readonly boolean[];
  iterations?: number;
  alpha?: number;
  rng?: Rng;
}): { observed: number; corrected: number | null; lo: number | null; hi: number | null; iterations: number; dropped: number } {
  void opts;
  throw new Error("not implemented");
}

/**
 * Deterministic stratified split by label: shuffles each stratum with seededRng(seed), then cuts it by
 * the fractions (rounding so every item lands in exactly one split).
 */
export function stratifiedSplit<T>(
  items: readonly T[],
  stratum: (item: T) => string,
  fractions: { train: number; dev: number; test: number },
  seed: number,
): { train: T[]; dev: T[]; test: T[] } {
  void items;
  void stratum;
  void fractions;
  void seed;
  throw new Error("not implemented");
}

/**
 * McNemar's test on discordant pairs: b = pass in A and fail in B, c = fail in A and pass in B.
 * Exact two-sided binomial test when b + c < 25, otherwise chi-square with continuity correction.
 */
export function mcnemar(b: number, c: number): { b: number; c: number; statistic: number | null; pValue: number; method: "exact" | "chi2-cc" } {
  void b;
  void c;
  throw new Error("not implemented");
}

/**
 * Paired bootstrap on per-item score differences (b[i] - a[i]): mean difference, percentile interval and
 * a two-sided p-value (twice the smaller tail share of resampled means at or beyond 0, capped at 1).
 */
export function pairedBootstrap(
  a: readonly number[],
  b: readonly number[],
  opts?: { iterations?: number; alpha?: number; rng?: Rng },
): { meanDiff: number; lo: number; hi: number; pValue: number; iterations: number } {
  void a;
  void b;
  void opts;
  throw new Error("not implemented");
}
