import { describe, expect, it } from "vitest";
import { detectable, holm, normalQuantile, summariseCases } from "../src/bench/analyse.ts";

describe("bench statistics", () => {
  it("applies the Holm step-down correction", () => {
    const adjusted = holm([0.01, 0.04, 0.03]);
    [0.03, 0.06, 0.06].forEach((v, i) => expect(adjusted[i]).toBeCloseTo(v));
    expect(holm([0.8, 0.9])).toEqual([1, 1]);
    expect(holm([])).toEqual([]);
  });

  it("inverts the normal distribution", () => {
    expect(normalQuantile(0.975)).toBeCloseTo(1.95996, 3);
    expect(normalQuantile(0.8)).toBeCloseTo(0.84162, 3);
  });

  it("says when too few cases could detect anything, and otherwise how large a difference", () => {
    expect(detectable([1, 0, 0, 0], 1, 0.05)).toMatchObject({ difference: null, minChangedCases: 6 });
    const d = detectable(Array.from({ length: 16 }, (_, i) => (i % 2 ? 1 : -1)), 1, 0.05);
    expect(d.difference).toBeCloseTo(((1.95996 + 0.84162) * 1.0328) / 4, 2);
    // Identical results do not mean that any difference at all would have been seen.
    expect(detectable(new Array(16).fill(0), 1, 0.05, 1 / 4).difference).toBeGreaterThan(0.1);
  });

  it("resamples whole cases", () => {
    const s = summariseCases([0, 1, 0, 1], 1)!;
    expect(s.mean).toBe(0.5);
    expect(s.lo!).toBeLessThan(0.5);
    expect(s.hi!).toBeGreaterThan(0.5);
    expect(summariseCases([1], 1)).toEqual({ mean: 1, lo: null, hi: null, n: 1 });
    expect(summariseCases([], 1)).toBeNull();
  });
});
