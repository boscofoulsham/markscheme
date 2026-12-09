// Tuple sampling for markscheme synth, and the coverage report for a set of tuples.
//
// A tuple holds one value index per dimension. When the full cross product is no larger than the requested count,
// every tuple is used. Otherwise sampling is seeded, stratified and greedy. Each new row is the best of a few
// seeded candidates. Each candidate takes, per dimension, one of the values used least so far, and the candidate
// that adds the most value pairs not yet seen wins. Rows are never repeated.
//
// Why every value is covered: for the first M rows (M = the largest dimension's size) the largest dimension
// still has unused values, so every candidate is a new tuple and the least-used rule is never relaxed. Within
// those rows each dimension uses every value once before any value twice, so all values appear. Later rows
// relax the rule only when every candidate repeats an earlier row. The sample is returned in cross-product order.

import type { Rng } from "../stats/rng.ts";
import { seededRng } from "../stats/rng.ts";
import type { Dimension } from "./dimensions.ts";

export type Tuple = readonly number[];

export interface Sample {
  tuples: Tuple[];
  /** "full": the whole cross product; "sampled": a seeded stratified sample. */
  mode: "full" | "sampled";
  crossProduct: number;
}

/** Candidates scored for each row. */
const CANDIDATES_PER_ROW = 32;

function tupleKey(tuple: Tuple): string {
  return tuple.join(",");
}

/** Cross-product order, so a sample reads in the same order as the full cross product. */
function compareTuples(a: Tuple, b: Tuple): number {
  for (let i = 0; i < a.length; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return 0;
}

function product(sizes: readonly number[]): number {
  return sizes.reduce((n, m) => n * m, 1);
}

/** Every tuple of the cross product, in order, with the last dimension changing fastest. */
export function fullCrossProduct(sizes: readonly number[]): Tuple[] {
  let rows: number[][] = [[]];
  for (const m of sizes) rows = rows.flatMap((row) => Array.from({ length: m }, (_, v) => [...row, v]));
  return rows;
}

function pairKeys(tuple: Tuple): string[] {
  const keys: string[] = [];
  for (let a = 0; a < tuple.length; a++) {
    for (let b = a + 1; b < tuple.length; b++) keys.push(`${a}:${tuple[a]}|${b}:${tuple[b]}`);
  }
  return keys;
}

/** Picks uniformly among the values of one dimension that have the lowest count so far. */
function leastUsedValue(counts: readonly number[], rng: Rng): number {
  const lowest = Math.min(...counts);
  const options = counts.flatMap((c, v) => (c === lowest ? [v] : []));
  return options[Math.floor(rng() * options.length)] as number;
}

/** A tuple not in `used`: random draws first, then the first unused tuple in cross-product order. */
function unusedTuple(sizes: readonly number[], used: ReadonlySet<string>, rng: Rng): Tuple {
  for (let i = 0; i < CANDIDATES_PER_ROW; i++) {
    const draw = sizes.map((m) => Math.floor(rng() * m));
    if (!used.has(tupleKey(draw))) return draw;
  }
  // Odometer walk. It ends within used.size + 1 steps, and the caller ensures some tuple is unused.
  const digits = sizes.map(() => 0);
  while (used.has(tupleKey(digits))) {
    let d = digits.length - 1;
    while (d >= 0 && digits[d] === (sizes[d] as number) - 1) digits[d--] = 0;
    if (d < 0) throw new Error("every tuple is already used");
    digits[d] = (digits[d] as number) + 1;
  }
  return digits;
}

function increment(counts: number[], index: number): void {
  counts[index] = (counts[index] ?? 0) + 1;
}

class SampleState {
  readonly rows: Tuple[] = [];
  readonly used = new Set<string>();
  readonly pairs = new Set<string>();
  readonly counts: number[][];

  constructor(sizes: readonly number[]) {
    this.counts = sizes.map((m) => new Array<number>(m).fill(0));
  }

  add(tuple: Tuple): void {
    this.rows.push(tuple);
    this.used.add(tupleKey(tuple));
    for (const key of pairKeys(tuple)) this.pairs.add(key);
    tuple.forEach((v, d) => increment(this.counts[d] as number[], v));
  }

  newPairs(tuple: Tuple): number {
    return pairKeys(tuple).filter((key) => !this.pairs.has(key)).length;
  }
}

function bestNextRow(state: SampleState, sizes: readonly number[], rng: Rng): Tuple {
  let best: Tuple | undefined;
  let bestGain = -1;
  for (let i = 0; i < CANDIDATES_PER_ROW; i++) {
    const candidate = state.counts.map((counts) => leastUsedValue(counts, rng));
    if (state.used.has(tupleKey(candidate))) continue;
    const gain = state.newPairs(candidate);
    if (gain > bestGain) {
      best = candidate;
      bestGain = gain;
    }
  }
  return best ?? unusedTuple(sizes, state.used, rng);
}

/** The smallest count that can cover every value of every dimension. */
export function minimumCount(sizes: readonly number[]): number {
  return Math.max(...sizes);
}

/** Why `count` tuples cannot cover every value, or undefined when they can (or the full cross product fits). */
export function countProblem(sizes: readonly number[], count: number): string | undefined {
  if (product(sizes) <= count || count >= minimumCount(sizes)) return undefined;
  return `${count} tuples cannot cover every value: the largest dimension has ${minimumCount(sizes)} values`;
}

/**
 * Chooses tuples: the whole cross product when it has `count` tuples or fewer, otherwise `count` distinct tuples
 * by seeded stratified sampling that covers every value at least once. Throws a RangeError when sampling is
 * needed and `count` is below minimumCount(sizes).
 */
export function sampleTuples(sizes: readonly number[], count: number, seed: number): Sample {
  if (sizes.length === 0 || sizes.some((m) => !Number.isInteger(m) || m < 1)) throw new RangeError("every dimension needs at least one value");
  if (!Number.isInteger(count) || count < 1) throw new RangeError(`count must be a whole number of 1 or more, got ${count}`);
  const crossProduct = product(sizes);
  if (crossProduct <= count) return { tuples: fullCrossProduct(sizes), mode: "full", crossProduct };
  const problem = countProblem(sizes, count);
  if (problem !== undefined) throw new RangeError(problem);
  const rng = seededRng(seed);
  const state = new SampleState(sizes);
  while (state.rows.length < count) state.add(bestNextRow(state, sizes, rng));
  return { tuples: [...state.rows].sort(compareTuples), mode: "sampled", crossProduct };
}

export interface ValueCount {
  value: string;
  count: number;
}

export interface DimensionCoverage {
  dimension: string;
  values: ValueCount[];
}

export interface PairCoverage {
  dimensions: [string, string];
  covered: number;
  total: number;
}

export interface CoverageReport {
  tuples: number;
  perDimension: DimensionCoverage[];
  /** Values that appear in no tuple, as "dimension=value". */
  missing: string[];
  /** One entry per pair of dimensions; empty with a single dimension. */
  pairs: PairCoverage[];
  pairsCovered: number;
  pairsTotal: number;
}

/** Per-value counts and value-pair coverage of `tuples` over `dimensions`. */
export function coverageOf(dimensions: readonly Dimension[], tuples: readonly Tuple[]): CoverageReport {
  const counts = dimensions.map((d) => new Array<number>(d.values.length).fill(0));
  for (const tuple of tuples) tuple.forEach((v, d) => increment(counts[d] as number[], v));
  const perDimension = dimensions.map((d, i) => ({
    dimension: d.name,
    values: d.values.map((v, j) => ({ value: v.name, count: (counts[i] as number[])[j] as number })),
  }));
  const missing = perDimension.flatMap((d) => d.values.filter((v) => v.count === 0).map((v) => `${d.dimension}=${v.value}`));
  const pairs: PairCoverage[] = [];
  for (let a = 0; a < dimensions.length; a++) {
    for (let b = a + 1; b < dimensions.length; b++) {
      const seen = new Set(tuples.map((t) => `${t[a]}|${t[b]}`));
      const da = dimensions[a] as Dimension;
      const db = dimensions[b] as Dimension;
      pairs.push({ dimensions: [da.name, db.name], covered: seen.size, total: da.values.length * db.values.length });
    }
  }
  return {
    tuples: tuples.length,
    perDimension,
    missing,
    pairs,
    pairsCovered: pairs.reduce((n, p) => n + p.covered, 0),
    pairsTotal: pairs.reduce((n, p) => n + p.total, 0),
  };
}
