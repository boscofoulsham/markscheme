// Mean, sample variance and quantiles.

/** Arithmetic mean; null for an empty list. */
export function mean(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  let total = 0;
  for (const x of xs) total += x;
  return total / xs.length;
}

/** Sample variance (n - 1 denominator); null when fewer than 2 values. Uses the two-pass form for accuracy. */
export function variance(xs: readonly number[]): number | null {
  const centre = mean(xs);
  if (centre === null || xs.length < 2) return null;
  let squares = 0;
  for (const x of xs) squares += (x - centre) ** 2;
  return squares / (xs.length - 1);
}

/**
 * Percentile with linear interpolation between closest ranks (type 7, as in R and NumPy). q in [0, 1].
 * `sorted` must be non-empty and in ascending order; a RangeError is thrown otherwise.
 */
export function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) throw new RangeError("quantile needs at least one value");
  if (!Number.isFinite(q) || q < 0 || q > 1) throw new RangeError(`q must be between 0 and 1, got ${q}`);
  for (let i = 1; i < sorted.length; i++) {
    if (!((sorted[i - 1] as number) <= (sorted[i] as number))) {
      throw new RangeError("quantile needs values sorted in ascending order");
    }
  }
  const position = (sorted.length - 1) * q;
  const below = Math.floor(position);
  const lower = sorted[below] as number;
  const upper = sorted[Math.min(below + 1, sorted.length - 1)] as number;
  return lower + (position - below) * (upper - lower);
}

/** Sorts a copy in ascending numeric order. */
export function sortedAscending(xs: readonly number[]): number[] {
  return [...xs].sort((x, y) => x - y);
}

/** Two-sided percentile interval (alpha / 2 and 1 - alpha / 2 quantiles) of bootstrap replicates. */
export function percentileInterval(replicates: readonly number[], alpha: number): { lo: number; hi: number } {
  const sorted = sortedAscending(replicates);
  return { lo: quantile(sorted, alpha / 2), hi: quantile(sorted, 1 - alpha / 2) };
}
