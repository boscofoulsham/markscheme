import { describe, expect, it } from "vitest";
import { comparePairs, holm, summariseCosts, summariseDiffs, summariseScores } from "../src/bench/analyse.ts";
import { detectableLoss, minChangedCases } from "../src/bench/power.ts";
import { signFlipTest } from "../src/stats/index.ts";

const ones = (n: number) => new Array<number>(n).fill(1);
const none = (n: number) => new Array<number>(n).fill(0);

/** A second generator, so the check does not lean on the one the code uses. */
function lcg(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 48271) % 2147483647) / 2147483647;
}

/** Power of the real sign-flip test when each passed case is lost with probability q. */
function power(base: readonly number[], q: number, level: number, runs: number, rng: () => number): number {
  let hits = 0;
  for (let i = 0; i < runs; i++) if (signFlipTest(base.map((s) => (rng() < q ? -s : 0)), { iterations: 4000 }).pTwoSided < level) hits++;
  return hits / runs;
}

describe("bench statistics", () => {
  it("applies the Holm step-down correction", () => {
    const adjusted = holm([0.01, 0.04, 0.03]);
    [0.03, 0.06, 0.06].forEach((v, i) => expect(adjusted[i]).toBeCloseTo(v));
    expect(holm([0.8, 0.9])).toEqual([1, 1]);
    expect(holm([])).toEqual([]);
  });

  it("knows how many cases must change before the test can say anything", () => {
    expect(minChangedCases(0.05)).toBe(6);
    expect(minChangedCases(0.05 / 15)).toBe(10);
    expect(signFlipTest(ones(10)).pTwoSided).toBeLessThan(0.05 / 15);
    expect(signFlipTest(ones(9)).pTwoSided).toBeGreaterThan(0.05 / 15);
  });

  it("prints a detectable loss that an independent simulation finds about 80% of the time", () => {
    for (const [n, tests] of [[36, 15], [12, 1], [24, 3], [60, 6]] as const) {
      const level = 0.05 / tests;
      const d = detectableLoss(ones(n), none(n), level, 1)!;
      expect(d).toBeGreaterThanOrEqual(minChangedCases(level) / n);
      const got = power(ones(n), d, level, 1000, lcg(n));
      expect(got).toBeGreaterThan(0.75);
      expect(got).toBeLessThan(0.88);
      expect(power(ones(n), d * 0.75, level, 500, lcg(n + 1))).toBeLessThan(0.7);
    }
  });

  it("says no loss could have shown with too few cases, or too few that could be lost", () => {
    expect(detectableLoss(ones(5), none(5), 0.05, 1)).toBeNull();
    expect(detectableLoss(ones(9), none(9), 0.05 / 15, 1)).toBeNull();
    expect(detectableLoss([...ones(4), 0, 0, 0, 0], none(8), 0.05, 1)).toBeNull();
  });

  it("needs a larger loss when the arms already disagree at random", () => {
    const noisy = Array.from({ length: 36 }, (_, i) => (i < 6 ? 1 : i < 12 ? -1 : 0));
    expect(detectableLoss(ones(36), noisy, 0.05, 1)!).toBeGreaterThan(detectableLoss(ones(36), none(36), 0.05, 1)!);
  });

  it("gives no interval below 6 cases, and never a zero-width one", () => {
    for (const f of [summariseScores, (v: number[]) => summariseCosts(v, 1), (v: number[]) => summariseDiffs(v, "quality")]) {
      expect(f([])).toBeNull();
      expect(f([1, 0, 1, 1, 1])).toMatchObject({ mean: 0.8, lo: null, hi: null, n: 5 });
      const s = f(ones(8))!;
      expect(s.lo === null || s.hi! > s.lo).toBe(true);
    }
    expect(summariseScores(ones(36))!.lo!).toBeCloseTo(0.904, 2);
    expect(summariseScores(ones(36))!.hi).toBe(1);
  });

  it("covers the true mean close to 95% of the time", () => {
    const rng = lcg(7);
    const normal = () => Math.sqrt(-2 * Math.log(rng())) * Math.cos(2 * Math.PI * rng());
    const coverage = (draw: () => number, truth: number, f: (v: number[]) => { lo: number | null; hi: number | null } | null) => {
      let hits = 0;
      for (let i = 0; i < 400; i++) {
        const s = f(Array.from({ length: 12 }, draw))!;
        if (s.lo! <= truth && s.hi! >= truth) hits++;
      }
      return hits / 400;
    };
    expect(coverage(() => Math.exp(0.6 * normal()), Math.exp(0.18), (v) => summariseCosts(v, 1))).toBeGreaterThan(0.9);
    expect(coverage(() => Number(rng() < 0.8), 0.8, summariseScores)).toBeGreaterThan(0.92);
    expect(coverage(normal, 0, (v) => summariseDiffs(v, "ms"))).toBeGreaterThan(0.92);
    expect(coverage(() => (rng() < 0.3 ? -1 : 0), -0.3, (v) => summariseDiffs(v, "quality"))).toBeGreaterThan(0.92);
  });

  it("compares time only on cases that both arms answered", () => {
    const mk = (id: string, ms: number, errored: number[]) => ({
      id,
      adapter: "claude" as const,
      lab: "anthropic" as const,
      cases: Array.from({ length: 8 }, (_, i) => ({ caseId: `c${i}`, kind: "k", attempts: 1, errors: errored.includes(i) ? 1 : 0, timeouts: 0, unjudged: 0, quality: 1, passRate: 1, ms: ms + i, inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 })),
    });
    const [row] = comparePairs([{ a: mk("a", 100, [0]) as never, b: mk("b", 900, [1]) as never }], "ms", "all");
    expect(row).toMatchObject({ n: 6, meanDiff: 800, detectable: null });
  });
});
