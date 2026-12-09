// Deterministic stratified train / dev / test split.

import type { Rng } from "./rng.ts";
import { seededRng } from "./rng.ts";
import { randomIndex } from "./validate.ts";

type SplitName = "train" | "dev" | "test";
const SPLITS: readonly SplitName[] = ["train", "dev", "test"];

function requireFractions(fractions: Record<SplitName, number>): void {
  for (const name of SPLITS) {
    const value = fractions[name];
    if (!Number.isFinite(value) || value < 0) throw new RangeError(`fraction ${name} must be a number of at least 0, got ${value}`);
  }
  const total = fractions.train + fractions.dev + fractions.test;
  if (Math.abs(total - 1) > 1e-9) throw new RangeError(`fractions must sum to 1, got ${total}`);
}

/** In-place Fisher-Yates shuffle. */
function shuffle<T>(items: T[], rng: Rng): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomIndex(rng, i + 1);
    [items[i], items[j]] = [items[j] as T, items[i] as T];
  }
}

/** Remainders are compared at 1e-9 resolution, so shares that differ only by float rounding count as equal. */
const REMAINDER_SCALE = 1e9;

/**
 * Splits size items by the fractions with largest-remainder rounding, so the counts sum exactly to size.
 * Each split gets the floor of its share; leftover items go to the largest remainders, ties in train, dev, test order.
 * Remainders are rounded to 1e-9 before comparing: 0.4 * 7 is 2.8000000000000003 but 0.4 * 7 from another fraction
 * could come out as 2.7999999999999998, and those must tie.
 */
export function splitCounts(size: number, fractions: Record<SplitName, number>): Record<SplitName, number> {
  const shares = SPLITS.map((name) => {
    const exact = fractions[name] * size;
    return { name, floor: Math.floor(exact), remainder: Math.round((exact - Math.floor(exact)) * REMAINDER_SCALE) };
  });
  const counts = { train: 0, dev: 0, test: 0 };
  for (const { name, floor } of shares) counts[name] = floor;
  let leftover = size - counts.train - counts.dev - counts.test;
  // Array.prototype.sort is stable, so equal remainders keep the train, dev, test order.
  const byRemainder = [...shares].sort((x, y) => y.remainder - x.remainder);
  for (const { name } of byRemainder) {
    if (leftover <= 0) break;
    counts[name]++;
    leftover--;
  }
  return counts;
}

function groupByStratum<T>(items: readonly T[], stratum: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = stratum(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/**
 * Deterministic stratified split by label: shuffles each stratum with seededRng(seed), then cuts it by
 * the fractions (rounding so every item lands in exactly one split).
 *
 * Strata are visited in sorted key order (by UTF-16 code unit) and share one generator, so the same items in the
 * same order with the same seed always give the same split. Within a stratum the counts use largest-remainder
 * rounding, so 10 items at 0.2 / 0.4 / 0.4 give exactly 2 / 4 / 4. Fractions must each be at least 0 and sum to
 * 1 (within 1e-9); a RangeError is thrown otherwise. Each output lists strata in sorted key order.
 */
export function stratifiedSplit<T>(
  items: readonly T[],
  stratum: (item: T) => string,
  fractions: { train: number; dev: number; test: number },
  seed: number,
): { train: T[]; dev: T[]; test: T[] } {
  requireFractions(fractions);
  const rng = seededRng(seed);
  const groups = groupByStratum(items, stratum);
  const result: { train: T[]; dev: T[]; test: T[] } = { train: [], dev: [], test: [] };
  for (const key of [...groups.keys()].sort()) {
    const group = groups.get(key) as T[];
    shuffle(group, rng);
    const counts = splitCounts(group.length, fractions);
    let start = 0;
    for (const name of SPLITS) {
      result[name].push(...group.slice(start, start + counts[name]));
      start += counts[name];
    }
  }
  return result;
}
