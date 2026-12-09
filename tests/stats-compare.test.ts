import { describe, expect, it } from "vitest";
import { mcnemar, pairedBootstrap, seededRng, stratifiedSplit } from "../src/stats/index.ts";

describe("mcnemar (exact)", () => {
  // p = 2 * P(X <= min(b, c)) with X ~ Binomial(b + c, 0.5). For (2, 9): 2 * (1 + 11 + 55) / 2^11 = 134 / 2048.
  const cases: Array<[number, number, number]> = [
    [2, 9, 0.0654],
    [3, 10, 0.0923],
    [0, 5, 0.0625],
    [1, 6, 0.125],
    [5, 5, 1],
  ];
  it.each(cases)("b=%i c=%i", (b, c, p) => {
    const result = mcnemar(b, c);
    expect(result.method).toBe("exact");
    expect(result.statistic).toBeNull();
    expect(result.pValue).toBeCloseTo(p, 4);
  });
  it("is symmetric in b and c", () => {
    expect(mcnemar(9, 2).pValue).toBe(mcnemar(2, 9).pValue);
  });
  it("gives p 1 with no discordant pairs", () => {
    expect(mcnemar(0, 0)).toEqual({ b: 0, c: 0, statistic: null, pValue: 1, method: "exact" });
  });
});

describe("mcnemar (chi-square with continuity correction)", () => {
  it("matches the textbook example b=121, c=59", () => {
    // (|121 - 59| - 1)^2 / 180 = 3721 / 180 = 20.6722; P(chi-square(1) >= 20.6722) = 5.4501e-6.
    const result = mcnemar(121, 59);
    expect(result.method).toBe("chi2-cc");
    expect(result.statistic).toBeCloseTo(20.6722, 4);
    expect(Math.abs(result.pValue - 5.450095e-6) / 5.450095e-6).toBeLessThan(1e-4);
  });
  it("switches from exact to chi-square at 25 discordant pairs", () => {
    // 24 pairs: 2 * (1 + 24 + 276 + 2024 + 10626 + 42504) / 2^24 = 0.0066108.
    const exact = mcnemar(5, 19);
    expect(exact.method).toBe("exact");
    expect(exact.pValue).toBeCloseTo(0.0066108, 6);
    // 25 pairs: (15 - 1)^2 / 25 = 7.84; Python erfc(sqrt(3.92)) = 0.00511026.
    const chi2 = mcnemar(5, 20);
    expect(chi2.method).toBe("chi2-cc");
    expect(chi2.statistic).toBeCloseTo(7.84, 10);
    expect(chi2.pValue).toBeCloseTo(0.00511026, 6);
  });
  it("gives statistic 0 and p 1 when b equals c", () => {
    expect(mcnemar(15, 15)).toMatchObject({ statistic: 0, pValue: 1, method: "chi2-cc" });
  });
  it("rejects negative or fractional counts", () => {
    expect(() => mcnemar(-1, 3)).toThrow(RangeError);
    expect(() => mcnemar(1.5, 3)).toThrow(RangeError);
  });
});

describe("pairedBootstrap", () => {
  it("gives [1, 1] and a small p-value when every item improves by 1", () => {
    const result = pairedBootstrap([0, 0, 0, 0], [1, 1, 1, 1], { iterations: 999 });
    expect(result).toMatchObject({ meanDiff: 1, lo: 1, hi: 1, iterations: 999 });
    // No resampled mean is at or below 0, so p = 2 * 1 / 1000.
    expect(result.pValue).toBeCloseTo(0.002, 10);
  });
  it("gives p 1 when nothing changed", () => {
    expect(pairedBootstrap([0.2, 0.5, 1], [0.2, 0.5, 1])).toMatchObject({ meanDiff: 0, lo: 0, hi: 0, pValue: 1 });
  });
  it("finds a clear improvement with an interval above 0", () => {
    const baseline = Array.from({ length: 40 }, (_, i) => 0.4 + (i % 5) * 0.05);
    const candidate = baseline.map((score, i) => score + 0.1 + ((i % 3) - 1) * 0.05);
    const result = pairedBootstrap(baseline, candidate);
    // i % 3 is 0 for 14 items (-0.05), 1 for 13 (0) and 2 for 13 (+0.05): mean 0.1 - 0.05 / 40.
    expect(result.meanDiff).toBeCloseTo(0.1 - 0.05 / 40, 10);
    expect(result.lo).toBeGreaterThan(0);
    expect(result.hi).toBeGreaterThan(result.lo);
    expect(result.pValue).toBeLessThan(0.01);
    expect(result.iterations).toBe(5000);
  });
  it("finds a regression with an interval below 0", () => {
    const result = pairedBootstrap([1, 1, 1, 1, 1, 1, 1, 1], [0, 1, 0, 0, 1, 0, 0, 0], { iterations: 2000 });
    expect(result.meanDiff).toBeCloseTo(-0.75, 10);
    expect(result.hi).toBeLessThan(0);
    expect(result.pValue).toBeLessThan(0.05);
  });
  it("is reproducible by default and with the same seed", () => {
    const a = [0.1, 0.4, 0.9, 0.3, 0.7];
    const b = [0.3, 0.2, 1, 0.6, 0.7];
    expect(pairedBootstrap(a, b)).toEqual(pairedBootstrap(a, b));
    expect(pairedBootstrap(a, b, { rng: seededRng(1) })).toEqual(pairedBootstrap(a, b));
    expect(pairedBootstrap(a, b, { rng: seededRng(3) })).toEqual(pairedBootstrap(a, b, { rng: seededRng(3) }));
  });
  it("narrows the interval with a larger alpha", () => {
    const a = [0.1, 0.4, 0.9, 0.3, 0.7, 0.2];
    const b = [0.3, 0.2, 1, 0.6, 0.7, 0.5];
    const wide = pairedBootstrap(a, b, { alpha: 0.01 });
    const narrow = pairedBootstrap(a, b, { alpha: 0.5 });
    expect(narrow.hi - narrow.lo).toBeLessThan(wide.hi - wide.lo);
  });
  it("handles empty input", () => {
    expect(pairedBootstrap([], [])).toEqual({ meanDiff: 0, lo: 0, hi: 0, pValue: 1, iterations: 0 });
  });
  it("rejects unequal lengths, non-finite scores and bad settings", () => {
    expect(() => pairedBootstrap([1], [1, 2])).toThrow(RangeError);
    expect(() => pairedBootstrap([Number.NaN], [1])).toThrow(RangeError);
    expect(() => pairedBootstrap([1], [Infinity])).toThrow(RangeError);
    expect(() => pairedBootstrap([1], [1], { iterations: 1.5 })).toThrow(RangeError);
    expect(() => pairedBootstrap([1], [1], { alpha: 0 })).toThrow(RangeError);
  });
});

describe("stratifiedSplit", () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ id: i, label: i < 10 ? "pass" : "fail" }));
  const byLabel = (item: { label: string }) => item.label;
  const fractions = { train: 0.2, dev: 0.4, test: 0.4 };
  const countLabel = (list: Array<{ label: string }>, label: string) => list.filter((item) => item.label === label).length;

  it("cuts each stratum exactly by the fractions", () => {
    const split = stratifiedSplit(items, byLabel, fractions, 1);
    for (const label of ["pass", "fail"]) {
      expect([countLabel(split.train, label), countLabel(split.dev, label), countLabel(split.test, label)]).toEqual([2, 4, 4]);
    }
  });
  it("puts every item in exactly one split", () => {
    const split = stratifiedSplit(items, byLabel, fractions, 1);
    const ids = [...split.train, ...split.dev, ...split.test].map((item) => item.id).sort((x, y) => x - y);
    expect(ids).toEqual(items.map((item) => item.id));
  });
  it("uses largest-remainder rounding for uneven sizes", () => {
    // 7 items: exact shares 1.4 / 2.8 / 2.8; floors 1 / 2 / 2; the two leftovers go to the 0.8 remainders.
    const seven = items.slice(0, 7);
    const split = stratifiedSplit(seven, byLabel, fractions, 1);
    expect([split.train.length, split.dev.length, split.test.length]).toEqual([1, 3, 3]);
  });
  it("is deterministic for a seed and shuffles differently for another seed", () => {
    expect(stratifiedSplit(items, byLabel, fractions, 5)).toEqual(stratifiedSplit(items, byLabel, fractions, 5));
    expect(stratifiedSplit(items, byLabel, fractions, 5)).not.toEqual(stratifiedSplit(items, byLabel, fractions, 6));
  });
  it("does not depend on the order strata first appear in", () => {
    const reversedStrata = [...items.slice(10), ...items.slice(0, 10)];
    expect(stratifiedSplit(reversedStrata, byLabel, fractions, 1)).toEqual(stratifiedSplit(items, byLabel, fractions, 1));
  });
  it("handles empty input and a single split", () => {
    expect(stratifiedSplit([], byLabel, fractions, 1)).toEqual({ train: [], dev: [], test: [] });
    const allTest = stratifiedSplit(items, byLabel, { train: 0, dev: 0, test: 1 }, 1);
    expect(allTest.test).toHaveLength(20);
  });
  it("rejects fractions that do not sum to 1 or are negative", () => {
    expect(() => stratifiedSplit(items, byLabel, { train: 0.2, dev: 0.4, test: 0.3 }, 1)).toThrow(RangeError);
    expect(() => stratifiedSplit(items, byLabel, { train: -0.2, dev: 0.6, test: 0.6 }, 1)).toThrow(RangeError);
    expect(() => stratifiedSplit(items, byLabel, { train: Number.NaN, dev: 0.5, test: 0.5 }, 1)).toThrow(RangeError);
  });
});
