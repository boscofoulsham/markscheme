// Bench statistics. The unit is always the case: repeats are averaged first, intervals resample whole cases,
// and arms are compared on the differences over the cases they share. Pure functions.

import { erfc, mean, quantile, seededRng, signFlipTest } from "../stats/index.ts";
import type { BenchArm, BenchCase, BenchComparison, Summary } from "./schema.ts";

export const ALPHA = 0.05;
export const POWER = 0.8;
const ITERATIONS = 2000;

export type Metric = BenchComparison["metric"];

export function caseValue(c: BenchCase, metric: Metric): number | null {
  if (metric === "quality") return c.quality;
  if (metric === "ms") return c.ms;
  return c.inputTokens === null || c.outputTokens === null ? null : c.inputTokens + c.outputTokens;
}

/** Mean of one value per case, with a percentile bootstrap 95% interval that resamples whole cases. */
export function summariseCases(values: readonly number[], seed: number): Summary | null {
  const m = mean(values);
  if (m === null) return null;
  if (values.length < 2) return { mean: m, lo: null, hi: null, n: values.length };
  const rng = seededRng(seed);
  const means = Array.from({ length: ITERATIONS }, () => {
    let total = 0;
    for (let i = 0; i < values.length; i++) total += values[Math.floor(rng() * values.length)]!;
    return total / values.length;
  }).sort((x, y) => x - y);
  return { mean: m, lo: quantile(means, ALPHA / 2), hi: quantile(means, 1 - ALPHA / 2), n: values.length };
}

/** Holm's step-down adjustment; the result is in the input's order. */
export function holm(ps: readonly number[]): number[] {
  const order = ps.map((p, i) => ({ p, i })).sort((x, y) => x.p - y.p);
  const out = new Array<number>(ps.length);
  let floor = 0;
  order.forEach(({ p, i }, rank) => {
    floor = Math.max(floor, Math.min(1, (ps.length - rank) * p));
    out[i] = floor;
  });
  return out;
}

export function normalQuantile(p: number): number {
  let lo = -10;
  let hi = 10;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (erfc(-mid / Math.SQRT2) / 2 < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * The paired difference these cases had an 80% chance of showing, at the strictest Holm step (alpha / tests).
 * A normal approximation from the spread of the observed differences, never below `sdFloor`. The sign-flip test
 * cannot go below p = 2^(1 - changed cases), so with fewer than minChangedCases cases nothing could show.
 */
export function detectable(diffs: readonly number[], tests: number, alpha: number, sdFloor = 0): { difference: number | null; minChangedCases: number } {
  const level = alpha / Math.max(1, tests);
  const minChangedCases = Math.floor(Math.log2(2 / level)) + 1;
  const n = diffs.length;
  if (n < minChangedCases) return { difference: null, minChangedCases };
  const m = mean(diffs)!;
  const sd = Math.max(sdFloor, Math.sqrt(diffs.reduce((t, d) => t + (d - m) ** 2, 0) / (n - 1)));
  return { difference: sd === 0 ? null : ((normalQuantile(1 - level / 2) + normalQuantile(POWER)) * sd) / Math.sqrt(n), minChangedCases };
}

/** True when the arm has results that may be scored and compared. */
export const measured = (a: BenchArm): boolean => a.status === "complete" || a.status === "incomplete";

/** b minus a on every case both arms have a value for. */
export function sharedDiffs(a: readonly BenchCase[], b: readonly BenchCase[], metric: Metric): number[] {
  const byId = new Map(b.map((c) => [c.caseId, c]));
  return a.flatMap((x) => {
    const y = byId.get(x.caseId);
    const va = caseValue(x, metric);
    const vb = y === undefined ? null : caseValue(y, metric);
    return va === null || vb === null ? [] : [vb - va];
  });
}

/** Token counts from different labs' tools are not the same unit. */
export const tokensComparable = (a: BenchArm, b: BenchArm): boolean => a.lab !== null && a.lab === b.lab && (a.lab !== "other" || a.adapter === b.adapter);

interface Pair {
  a: BenchArm;
  b: BenchArm;
}

/**
 * Sign-flip test, Holm-corrected across the given pairs, for one metric over one set of cases. Higher quality
 * wins; lower time and fewer tokens win.
 */
export function comparePairs(pairs: readonly Pair[], metric: Metric, scope: string, seed = 1): BenchComparison[] {
  const rows = pairs.map(({ a, b }) => {
    const inScope = (arm: BenchArm) => (scope === "all" ? arm.cases : arm.cases.filter((c) => c.kind === scope));
    const usable = metric !== "tokens" || tokensComparable(a, b);
    const diffs = usable ? sharedDiffs(inScope(a), inScope(b), metric) : [];
    const n = sharedDiffs(inScope(a), inScope(b), metric).length;
    return { a, b, usable, diffs, n };
  });
  const tested = rows.filter((r) => r.diffs.length > 0);
  const results = tested.map((r) => signFlipTest(r.diffs, { rng: seededRng(seed) }));
  const adjusted = holm(results.map((r) => r.pTwoSided));
  return rows.map((r) => {
    const i = tested.indexOf(r);
    const base = { scope, metric, a: r.a.id, b: r.b.id, n: r.n };
    if (i < 0) {
      const verdict = r.usable ? ("no clear difference" as const) : ("not comparable" as const);
      return { ...base, meanDiff: null, lo: null, hi: null, p: null, pAdjusted: null, verdict, detectable: null, minChangedCases: null };
    }
    const spread = summariseCases(r.diffs, seed)!;
    const better = (spread.mean > 0) === (metric === "quality") ? ("b better" as const) : ("a better" as const);
    const power = detectable(r.diffs, tested.length, ALPHA, metric === "quality" ? 1 / Math.sqrt(r.diffs.length) : 0);
    return {
      ...base,
      meanDiff: spread.mean,
      lo: spread.lo,
      hi: spread.hi,
      p: results[i]!.pTwoSided,
      pAdjusted: adjusted[i]!,
      verdict: adjusted[i]! < ALPHA && spread.mean !== 0 ? better : ("no clear difference" as const),
      detectable: power.difference,
      minChangedCases: power.minChangedCases,
    };
  });
}

/** Every pair of measured arms, for every metric, over all cases and within each job kind. */
export function compareAll(arms: readonly BenchArm[], kinds: readonly string[], seed: number): BenchComparison[] {
  const scored = arms.filter(measured);
  const pairs = scored.flatMap((a, i) => scored.slice(i + 1).map((b) => ({ a, b })));
  const scopes = kinds.length > 1 ? ["all", ...kinds] : ["all"];
  return scopes.flatMap((scope) => (["quality", "ms", "tokens"] as const).flatMap((metric) => comparePairs(pairs, metric, scope, seed)));
}
