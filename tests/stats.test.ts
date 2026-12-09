import { describe, expect, it } from "vitest";
import { choose, erfc, mean, passAtK, passHatK, quantile, seededRng, variance, wilson } from "../src/stats/index.ts";
import { chiSquare1Survival } from "../src/stats/special.ts";

describe("seededRng", () => {
  it("matches the mulberry32 reference output", () => {
    // First output of the reference JavaScript mulberry32 for seed 0.
    expect(seededRng(0)()).toBe(0.26642920868471265);
  });
  it("gives the same stream for the same seed and a different one for another seed", () => {
    const first = seededRng(42);
    const second = seededRng(42);
    const a = Array.from({ length: 5 }, first);
    expect(Array.from({ length: 5 }, second)).toEqual(a);
    expect(Array.from({ length: 5 }, seededRng(43))).not.toEqual(a);
  });
  it("returns floats in [0, 1) with a mean near 0.5", () => {
    const rng = seededRng(7);
    const draws = Array.from({ length: 10000 }, rng);
    expect(draws.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(mean(draws)).toBeCloseTo(0.5, 1);
  });
  it("rejects a non-integer seed", () => {
    expect(() => seededRng(1.5)).toThrow(RangeError);
    expect(() => seededRng(Number.NaN)).toThrow(RangeError);
  });
});

describe("mean and variance", () => {
  it("match textbook values", () => {
    // Mean 5; squared deviations 9+1+1+1+0+0+4+16 = 32; sample variance 32 / 7.
    const xs = [2, 4, 4, 4, 5, 5, 7, 9];
    expect(mean(xs)).toBe(5);
    expect(variance(xs)).toBeCloseTo(32 / 7, 10);
  });
  it("are null when undefined", () => {
    expect(mean([])).toBeNull();
    expect(variance([])).toBeNull();
    expect(variance([3])).toBeNull();
  });
  it("gives zero variance for constant values", () => {
    expect(variance([0.1, 0.1, 0.1])).toBeCloseTo(0, 15);
  });
});

describe("quantile (type 7)", () => {
  it("interpolates between closest ranks", () => {
    // Position (n - 1) q: 0.75 -> 1 + 0.75 * (2 - 1) = 1.75.
    expect(quantile([1, 2, 3, 4], 0.25)).toBeCloseTo(1.75, 10);
    expect(quantile([1, 2, 3, 4], 0.5)).toBeCloseTo(2.5, 10);
    // Position 2.7 -> 7 + 0.7 * (15 - 7) = 12.6 (numpy.quantile gives the same).
    expect(quantile([1, 3, 7, 15], 0.9)).toBeCloseTo(12.6, 10);
  });
  it("returns the ends at q = 0 and q = 1 and the value for a single item", () => {
    expect(quantile([1, 2, 3, 4], 0)).toBe(1);
    expect(quantile([1, 2, 3, 4], 1)).toBe(4);
    expect(quantile([7], 0.3)).toBe(7);
  });
  it("rejects empty, unsorted or out-of-range input", () => {
    expect(() => quantile([], 0.5)).toThrow(RangeError);
    expect(() => quantile([2, 1], 0.5)).toThrow(RangeError);
    expect(() => quantile([1, 2], 1.5)).toThrow(RangeError);
    expect(() => quantile([1, 2], -0.1)).toThrow(RangeError);
  });
});

describe("wilson", () => {
  // Hand check with z = 1.959964, z^2 = 3.841459:
  // 8/10: denominator 1 + 0.3841459 = 1.3841459; centre (0.8 + 0.1920730) / 1.3841459 = 0.716739;
  //   half width (1.959964 / 1.3841459) * sqrt(0.016 + 0.0096036) = 1.416011 * 0.160011 = 0.226578,
  //   giving [0.490161, 0.943317].
  // 0/10: centre 0.192073 / 1.3841459 = 0.138767 and half width 1.416011 * 0.0979980 = 0.138767, giving [0, 0.277533].
  // 81/263: p = 0.307985; denominator 1.0146063; centre 0.3152882 / 1.0146063 = 0.310749;
  //   half width 1.931748 * sqrt(0.00081037 + 0.00001388) = 1.931748 * 0.0287098 = 0.055460, giving [0.255289, 0.366209].
  it("matches hand-computed intervals", () => {
    const cases: Array<[number, number, number, number]> = [
      [8, 10, 0.4902, 0.9433],
      [0, 10, 0, 0.2775],
      [10, 10, 0.7225, 1],
      [81, 263, 0.2553, 0.3662],
    ];
    for (const [successes, n, lo, hi] of cases) {
      const interval = wilson(successes, n);
      expect(interval.p).toBeCloseTo(successes / n, 10);
      expect(interval.lo).toBeCloseTo(lo, 4);
      expect(interval.hi).toBeCloseTo(hi, 4);
    }
  });
  it("is exactly 0 or 1 at the ends", () => {
    expect(wilson(0, 10).lo).toBe(0);
    expect(wilson(10, 10).hi).toBe(1);
  });
  it("gives [0, 1] when n is 0", () => {
    expect(wilson(0, 0)).toEqual({ p: 0, lo: 0, hi: 1 });
  });
  it("widens with a larger z", () => {
    const narrow = wilson(8, 10, 1);
    const wide = wilson(8, 10, 3);
    expect(wide.hi - wide.lo).toBeGreaterThan(narrow.hi - narrow.lo);
  });
  it("rejects invalid counts and z", () => {
    expect(() => wilson(11, 10)).toThrow(RangeError);
    expect(() => wilson(-1, 10)).toThrow(RangeError);
    expect(() => wilson(1.5, 10)).toThrow(RangeError);
    expect(() => wilson(1, 10, 0)).toThrow(RangeError);
  });
});

describe("choose", () => {
  it("matches known binomial coefficients", () => {
    expect(choose(5, 2)).toBe(10);
    expect(choose(10, 3)).toBe(120);
    expect(choose(52, 5)).toBe(2598960);
    expect(choose(40, 20)).toBe(137846528820);
    expect(choose(7, 0)).toBe(1);
    expect(choose(7, 7)).toBe(1);
  });
  it("is 0 when k > n and rejects negative or fractional input", () => {
    expect(choose(3, 4)).toBe(0);
    expect(() => choose(-1, 0)).toThrow(RangeError);
    expect(() => choose(5, 1.5)).toThrow(RangeError);
  });
});

describe("passAtK and passHatK", () => {
  // [n, c, k, pass@k, pass^k]. Hand check: (5, 2, 2) pass@k = 1 - C(3,2)/C(5,2) = 1 - 3/10 = 0.7,
  // pass^k = C(2,2)/C(5,2) = 0.1; (10, 3, 5) pass@k = 1 - C(7,5)/C(10,5) = 1 - 21/252 = 0.9167;
  // (5, 4, 3) pass^k = C(4,3)/C(5,3) = 4/10 = 0.4.
  const cases: Array<[number, number, number, number, number]> = [
    [5, 2, 1, 0.4, 0.4],
    [5, 2, 2, 0.7, 0.1],
    [5, 2, 3, 0.9, 0],
    [10, 3, 5, 0.9167, 0],
    [5, 4, 3, 1, 0.4],
    [5, 0, 1, 0, 0],
    [5, 5, 5, 1, 1],
  ];
  it.each(cases)("n=%i c=%i k=%i", (n, c, k, atK, hatK) => {
    expect(passAtK(n, c, k)).toBeCloseTo(atK, 4);
    expect(passHatK(n, c, k)).toBeCloseTo(hatK, 4);
  });
  it("agrees with the binomial form", () => {
    for (let c = 0; c <= 20; c++) {
      expect(passAtK(20, c, 4)).toBeCloseTo(1 - choose(20 - c, 4) / choose(20, 4), 12);
      expect(passHatK(20, c, 4)).toBeCloseTo(choose(c, 4) / choose(20, 4), 12);
    }
  });
  it("rejects out-of-range or fractional arguments", () => {
    for (const fn of [passAtK, passHatK]) {
      expect(() => fn(5, 2, 0)).toThrow(RangeError);
      expect(() => fn(5, 2, 6)).toThrow(RangeError);
      expect(() => fn(5, 6, 1)).toThrow(RangeError);
      expect(() => fn(5, -1, 1)).toThrow(RangeError);
      expect(() => fn(0, 0, 1)).toThrow(RangeError);
      expect(() => fn(5, 2.5, 1)).toThrow(RangeError);
    }
  });
});

describe("erfc", () => {
  // Reference values from Python's math.erfc.
  const reference: Array<[number, number]> = [
    [0, 1],
    [0.5, 0.4795001221869535],
    [1, 0.15729920705028513],
    [2, 0.004677734981047265],
    [3, 2.2090496998585438e-5],
    [5, 1.5374597944280351e-12],
    [-0.3, 1.3286267594591274],
    [-1, 1.842700792949715],
  ];
  it.each(reference)("erfc(%d) is within 1.2e-7 relative error", (x, expected) => {
    expect(Math.abs(erfc(x) - expected) / expected).toBeLessThan(1.2e-7);
  });
  it("gives the chi-square(1) survival function", () => {
    expect(chiSquare1Survival(3.841459)).toBeCloseTo(0.05, 6);
    expect(chiSquare1Survival(0)).toBe(1);
  });
});
