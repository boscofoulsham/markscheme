// Pass rates: Wilson intervals, binomial coefficients, pass@k and pass^k.

import { requireInteger } from "./validate.ts";

/**
 * Wilson score interval for successes out of n. z defaults to 1.959964 (95%). n = 0 gives { p: 0, lo: 0, hi: 1 }.
 * successes and n must be integers with 0 <= successes <= n, and z must be positive; a RangeError is thrown otherwise.
 * lo is exactly 0 when successes = 0 and hi is exactly 1 when successes = n.
 */
export function wilson(successes: number, n: number, z = 1.959964): { p: number; lo: number; hi: number } {
  requireInteger("n", n, 0);
  requireInteger("successes", successes, 0, n);
  if (!Number.isFinite(z) || z <= 0) throw new RangeError(`z must be a positive number, got ${z}`);
  if (n === 0) return { p: 0, lo: 0, hi: 1 };
  const p = successes / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denominator;
  const halfWidth = (z / denominator) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return {
    p,
    lo: successes === 0 ? 0 : Math.max(0, centre - halfWidth),
    hi: successes === n ? 1 : Math.min(1, centre + halfWidth),
  };
}

/**
 * Binomial coefficient as a float (exact for the sizes used here). n and k must be non-negative integers;
 * k > n gives 0. Each step of the multiplicative form is itself a binomial coefficient, so results are exact
 * while they stay below 2^53.
 */
export function choose(n: number, k: number): number {
  requireInteger("n", n, 0);
  requireInteger("k", k, 0);
  if (k > n) return 0;
  const smaller = Math.min(k, n - k);
  let result = 1;
  for (let i = 1; i <= smaller; i++) result = (result * (n - smaller + i)) / i;
  return result;
}

function requireAttempts(n: number, c: number, k: number): void {
  requireInteger("n", n, 1);
  requireInteger("c", c, 0, n);
  requireInteger("k", k, 1, n);
}

/**
 * Unbiased pass@k (Chen et al. 2021): 1 - C(n - c, k) / C(n, k). Needs 1 <= k <= n and 0 <= c <= n, all integers
 * (RangeError otherwise). Computed in the numerically stable product form 1 - prod_{i = n-c+1..n} (1 - k / i),
 * which is 1 when n - c < k.
 */
export function passAtK(n: number, c: number, k: number): number {
  requireAttempts(n, c, k);
  if (n - c < k) return 1;
  let allFail = 1;
  for (let i = n - c + 1; i <= n; i++) allFail *= 1 - k / i;
  return 1 - allFail;
}

/**
 * pass^k (Yao et al. 2024, tau-bench): C(c, k) / C(n, k), the chance that k attempts all pass. Needs 1 <= k <= n and
 * 0 <= c <= n, all integers (RangeError otherwise). 0 when c < k. Computed as prod_{i = 0..k-1} (c - i) / (n - i).
 */
export function passHatK(n: number, c: number, k: number): number {
  requireAttempts(n, c, k);
  if (c < k) return 0;
  let allPass = 1;
  for (let i = 0; i < k; i++) allPass *= (c - i) / (n - i);
  return allPass;
}
