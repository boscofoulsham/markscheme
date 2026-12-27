// Bench statistics. The unit is always the case: repeats are averaged first, and arms are compared on the
// differences over the cases they share. Pure functions.

import { mean, quantile, seededRng, signFlipTest, variance } from "../stats/index.ts";
import { detectableLoss, minChangedCases } from "./power.ts";
import type { BenchArm, BenchCase, BenchComparison, Summary } from "./schema.ts";

export const ALPHA = 0.05;
/** An interval from fewer cases than this would claim more than it knows. */
export const MIN_INTERVAL_CASES = 6;
const ITERATIONS = 2000;
const Z = 1.959964;

export type Metric = BenchComparison["metric"];

export function caseValue(c: BenchCase, metric: Metric): number | null {
  if (metric === "quality") return c.quality;
  if (metric === "ms") return c.ms;
  return c.inputTokens === null || c.outputTokens === null ? null : c.inputTokens + c.outputTokens;
}

const answered = (c: BenchCase): boolean => c.errors < c.attempts;

function withInterval(values: readonly number[], limits: (m: number) => [number, number] | null): Summary | null {
  const m = mean(values);
  if (m === null) return null;
  const found = values.length < MIN_INTERVAL_CASES ? null : limits(m);
  return { mean: m, lo: found?.[0] ?? null, hi: found?.[1] ?? null, n: values.length };
}

/** The 97.5% point of Student's t (Cornish-Fisher expansion; within 0.01 from 5 degrees of freedom up). */
export function t975(df: number): number {
  const z = Z;
  return z + (z ** 3 + z) / (4 * df) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df ** 2) + (3 * z ** 7 + 19 * z ** 5 + 17 * z ** 3 - 15 * z) / (384 * df ** 3);
}

function tLimits(values: readonly number[], m: number): [number, number] | null {
  const half = t975(values.length - 1) * Math.sqrt(variance(values)! / values.length);
  return half === 0 ? null : [m - half, m + half];
}

/** Pass rates and scores from 0 to 1: Wilson's interval with one trial per case, which partial scores only make wider than needed. */
export function summariseScores(values: readonly number[]): Summary | null {
  return withInterval(values, (p) => {
    const n = values.length;
    const centre = (p + Z ** 2 / (2 * n)) / (1 + Z ** 2 / n);
    const half = (Z / (1 + Z ** 2 / n)) * Math.sqrt((p * (1 - p)) / n + Z ** 2 / (4 * n * n));
    return [p === 0 ? 0 : Math.max(0, centre - half), p === 1 ? 1 : Math.min(1, centre + half)];
  });
}

/**
 * Times and token counts, which have a long right tail: a bootstrap-t interval that resamples whole cases. Identical
 * figures give no interval, since there is no spread to build one from.
 */
export function summariseCosts(values: readonly number[], seed: number): Summary | null {
  return withInterval(values, (m) => {
    const n = values.length;
    const plain = tLimits(values, m);
    if (!plain) return null;
    const error = Math.sqrt(variance(values)! / n);
    const rng = seededRng(seed);
    const ratios = Array.from({ length: ITERATIONS }, () => {
      const draw = values.map(() => values[Math.floor(rng() * n)]!);
      const off = mean(draw)! - m;
      return off === 0 ? 0 : off / Math.max(Math.sqrt(variance(draw)! / n), error * 1e-3);
    }).sort((x, y) => x - y);
    return [Math.max(0, m - quantile(ratios, 1 - ALPHA / 2) * error), m - quantile(ratios, ALPHA / 2) * error];
  });
}

/** Paired differences: a t interval for time and tokens, and Bonett and Price's adjusted interval for quality. */
export function summariseDiffs(diffs: readonly number[], metric: Metric): Summary | null {
  return withInterval(diffs, (m) => {
    if (metric !== "quality") return tLimits(diffs, m);
    // One more win and one more loss than were seen, so that arms with no difference still get a width.
    const n = diffs.length + 2;
    const centre = (m * diffs.length) / n;
    const half = Z * Math.sqrt(((diffs.reduce((t, d) => t + d * d, 0) + 2) / n - centre ** 2) / n);
    return [Math.max(-1, centre - half), Math.min(1, centre + half)];
  });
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

/** True when the arm has results that may be scored and compared. */
export const measured = (a: BenchArm): boolean => a.status === "complete" || a.status === "incomplete";

interface Shared {
  a: number;
  b: number;
}

/** Both arms' values on every case they both have one for. Time and tokens need an answer from both. */
export function sharedValues(a: readonly BenchCase[], b: readonly BenchCase[], metric: Metric): Shared[] {
  const byId = new Map(b.map((c) => [c.caseId, c]));
  return a.flatMap((x) => {
    const y = byId.get(x.caseId);
    if (y === undefined || (metric !== "quality" && !(answered(x) && answered(y)))) return [];
    const va = caseValue(x, metric);
    const vb = caseValue(y, metric);
    return va === null || vb === null ? [] : [{ a: va, b: vb }];
  });
}

/** Token counts from different labs' tools are not the same unit. */
export const tokensComparable = (a: BenchArm, b: BenchArm): boolean => a.lab !== null && a.lab === b.lab && (a.lab !== "other" || a.adapter === b.adapter);

export interface Pair {
  a: BenchArm;
  b: BenchArm;
}

export const allPairs = (arms: readonly BenchArm[]): Pair[] => arms.flatMap((a, i) => arms.slice(i + 1).map((b) => ({ a, b })));

/**
 * Sign-flip test, Holm-corrected across the given pairs, for one metric over one set of cases. Higher quality
 * wins; lower time and fewer tokens win. The loss that could have shown is simulated for quality only: no honest
 * figure was found for time and tokens. It uses the strictest Holm step (alpha over the number of pairs).
 */
export function comparePairs(pairs: readonly Pair[], metric: Metric, scope: string, seed = 1, power = false): BenchComparison[] {
  const rows = pairs.map(({ a, b }) => {
    const inScope = (arm: BenchArm) => (scope === "all" ? arm.cases : arm.cases.filter((c) => c.kind === scope));
    const usable = metric !== "tokens" || tokensComparable(a, b);
    const shared = sharedValues(inScope(a), inScope(b), metric);
    return { a, b, usable, shared, diffs: usable ? shared.map((s) => s.b - s.a) : [] };
  });
  const tested = rows.filter((r) => r.diffs.length > 0);
  const results = tested.map((r) => signFlipTest(r.diffs, { rng: seededRng(seed) }));
  const adjusted = holm(results.map((r) => r.pTwoSided));
  const level = ALPHA / Math.max(1, tested.length);
  return rows.map((r) => {
    const i = tested.indexOf(r);
    const base = { scope, metric, a: r.a.id, b: r.b.id, n: r.shared.length };
    if (i < 0) {
      const verdict = r.usable ? ("no clear difference" as const) : ("not comparable" as const);
      return { ...base, meanDiff: null, lo: null, hi: null, p: null, pAdjusted: null, verdict, detectable: null, minChangedCases: null };
    }
    const spread = summariseDiffs(r.diffs, metric)!;
    const better = (spread.mean > 0) === (metric === "quality") ? ("b better" as const) : ("a better" as const);
    const start = r.shared.map((s) => (spread.mean > 0 ? s.b : s.a));
    return {
      ...base,
      meanDiff: spread.mean,
      lo: spread.lo,
      hi: spread.hi,
      p: results[i]!.pTwoSided,
      pAdjusted: adjusted[i]!,
      verdict: adjusted[i]! < ALPHA && spread.mean !== 0 ? better : ("no clear difference" as const),
      detectable: power && metric === "quality" ? detectableLoss(start, r.diffs, level, seed) : null,
      minChangedCases: minChangedCases(level),
    };
  });
}

/** Every pair of measured arms, for every metric, over all cases and within each job kind. */
export function compareAll(arms: readonly BenchArm[], kinds: readonly string[], seed: number): BenchComparison[] {
  const pairs = allPairs(arms.filter(measured));
  const scopes = kinds.length > 1 ? ["all", ...kinds] : ["all"];
  return scopes.flatMap((scope) => (["quality", "ms", "tokens"] as const).flatMap((metric) => comparePairs(pairs, metric, scope, seed, true)));
}
