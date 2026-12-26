// How large a loss of quality a set of cases could have shown: found by simulating the sign-flip test itself.

import { mean, seededRng } from "../stats/index.ts";

const POWER = 0.8;
const RUNS = 1000;
const STEPS = 9;

/** The sign-flip test cannot go below p = 2^(1 - changed cases), so fewer changes than this never reach `level`. */
export const minChangedCases = (level: number): number => Math.floor(Math.log2(2 / level)) + 1;

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/**
 * The exact two-sided sign-flip p-value for whole-number differences, as a lookup from |sum|. It is what
 * signFlipTest works out (or estimates, above 16 changes), fast enough to simulate with.
 */
function pValues(magnitudes: readonly number[]): (sum: number) => number {
  const total = magnitudes.reduce((a, b) => a + b, 0);
  let chance = new Float64Array(2 * total + 1);
  chance[total] = 1;
  let reach = 0;
  for (const m of magnitudes) {
    const next = new Float64Array(2 * total + 1);
    for (let s = total - reach; s <= total + reach; s++) {
      const half = chance[s]! / 2;
      if (half === 0) continue;
      next[s - m]! += half;
      next[s + m]! += half;
    }
    chance = next;
    reach += m;
  }
  const atLeast = new Float64Array(total + 2);
  for (let s = total; s >= 0; s--) atLeast[s] = atLeast[s + 1]! + chance[total + s]! + (s === 0 ? 0 : chance[total - s]!);
  return (sum) => Math.min(1, atLeast[Math.abs(sum)]!);
}

function tester(): (diffs: readonly number[]) => number {
  const cache = new Map<string, (sum: number) => number>();
  return (diffs) => {
    const sizes = diffs.filter((d) => d !== 0).map(Math.abs).sort((a, b) => a - b);
    if (sizes.length === 0) return 1;
    const unit = sizes.reduce(gcd);
    const small = sizes.map((s) => s / unit);
    const key = small.join();
    let p = cache.get(key);
    if (!p) cache.set(key, (p = pValues(small)));
    return p(diffs.reduce((a, b) => a + b, 0) / unit);
  };
}

/**
 * The smallest mean loss of quality that the test finds 80% of the time at `level`, when one arm fails outright on
 * a random share of the cases the other scored `base` on. The arms' own disagreements (`diffs`) stay in as noise,
 * each with a random sign. Never below minChangedCases / n; null when even losing every case would not be found.
 */
export function detectableLoss(base: readonly number[], diffs: readonly number[], level: number, seed: number): number | null {
  const n = base.length;
  const need = minChangedCases(level);
  if (n < need) return null;
  // Whole-number scores keep the exact test quick; scores with many different values are rounded more coarsely.
  const grid = new Set([...base, ...diffs.map(Math.abs)]).size > 6 ? 10 : 60;
  const scores = base.map((s) => Math.round(s * grid));
  const noise = diffs.map((d) => Math.round(d * grid));
  const pOf = tester();
  const power = (share: number): number => {
    const rng = seededRng(seed);
    let found = 0;
    for (let run = 0; run < RUNS; run++) {
      const drawn = scores.map((s, i) => {
        const lost = rng() < share;
        const sign = rng() < 0.5 ? -1 : 1;
        return lost ? -s : sign * noise[i]!;
      });
      if (pOf(drawn) < level) found++;
    }
    return found / RUNS;
  };
  if (power(1) < POWER) return null;
  let low = 0;
  let high = 1;
  for (let i = 0; i < STEPS; i++) {
    const mid = (low + high) / 2;
    if (power(mid) < POWER) low = mid;
    else high = mid;
  }
  return Math.max(need / n, high * mean(base)!);
}
