// Bounded concurrency shared by the runner (cases) and live calibration (judge calls).

/**
 * Runs fn over items with at most `limit` calls in flight. A limit below 1 or not a whole number is rounded down,
 * with at least one call in flight. Results keep the input order. A rejected call rejects the whole result, as
 * Promise.all does.
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T, index);
    }
  }
  const workers = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
  await Promise.all(Array.from({ length: Math.min(workers, Math.max(1, items.length)) }, worker));
  return results;
}
