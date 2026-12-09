import { describe, expect, it } from "vitest";
import { mcnemar, pairedBootstrap, seededRng, signFlipTest } from "../src/stats/index.ts";

/** b differences of -1, c of +1 and some zeros, as McNemar sees pass or fail changes. */
function discordant(b: number, c: number, zeros = 3): number[] {
  return [...Array<number>(b).fill(-1), ...Array<number>(c).fill(1), ...Array<number>(zeros).fill(0)];
}

describe("signFlipTest", () => {
  // On differences of 0 and +-1 the exact sign-flip test is the exact McNemar test.
  const vectors: Array<[number, number, number]> = [
    [6, 0, 0.03125],
    [7, 1, 0.0703125],
    [4, 0, 0.125],
    [2, 9, 0.0654296875],
    [3, 10, 0.09228515625],
  ];
  it.each(vectors)("equals exact McNemar for b=%i c=%i", (b, c, p) => {
    const result = signFlipTest(discordant(b, c));
    expect(result.method).toBe("exact");
    expect(result.nonZero).toBe(b + c);
    expect(result.patterns).toBe(2 ** (b + c));
    expect(result.pTwoSided).toBe(p);
    expect(result.pTwoSided).toBe(mcnemar(b, c).pValue);
    expect(result.pOneSided).toBe(p / 2);
  });

  it("matches full enumeration in Python for mixed differences", () => {
    // Python, exact fractions over all 2^8 patterns: two-sided 46/256 = 0.1796875, one-sided 23/256.
    const result = signFlipTest([-0.3, 0.1, -0.2, -0.5, 0.05, -0.4, 0.25, -0.15]);
    expect(result.pTwoSided).toBe(0.1796875);
    expect(result.pOneSided).toBe(0.08984375);
    expect(result.meanDiff).toBeCloseTo(-0.14375, 12);
  });

  it("matches enumeration for the bundled compare example (11 changed cases)", () => {
    // Python, exact fractions: two-sided 374/2048, one-sided 187/2048.
    const diffs = [...Array<number>(6).fill(-0.25), -0.5, 0.25, 0.25, 0.25, -0.25, ...Array<number>(19).fill(0)];
    const result = signFlipTest(diffs);
    expect(result.pTwoSided).toBe(374 / 2048);
    expect(result.pOneSided).toBe(187 / 2048);
    expect(result.meanDiff).toBeCloseTo(-0.05, 12);
  });

  it("gives a single changed case p = 1, where the bootstrap interval collapses to zero width", () => {
    expect(signFlipTest([-1])).toMatchObject({ nonZero: 1, pTwoSided: 1, pOneSided: 0.5 });
    expect(pairedBootstrap([1], [0])).toMatchObject({ lo: -1, hi: -1 });
  });

  it("treats three tiny equal drops as three coin flips (p = 0.25), not as certainty", () => {
    expect(signFlipTest([-0.01, -0.01, -0.01])).toMatchObject({ pTwoSided: 0.25, pOneSided: 0.125 });
    expect(pairedBootstrap([0.5, 0.5, 0.5], [0.49, 0.49, 0.49]).hi).toBeLessThan(0);
  });

  it("counts sums equal up to rounding as equally extreme", () => {
    // Python with exact fractions: 74 of 128 patterns are at least as extreme, 37 on the lower side. A plain float
    // comparison finds only 68, because sums such as 0.1 + 0.7 come out a hair below 0.8.
    const result = signFlipTest([0.1, 0.2, -0.3, -0.4, -0.5, -0.6, 0.7]);
    expect(result.pTwoSided).toBe(74 / 128);
    expect(result.pOneSided).toBe(37 / 128);
  });

  it("drops differences within 1e-9 of zero", () => {
    expect(signFlipTest([1e-12, -1e-10, 0.5]).nonZero).toBe(1);
  });

  it("gives p 1 for no differences, all zeros, or a zero sum", () => {
    expect(signFlipTest([])).toMatchObject({ nonZero: 0, meanDiff: 0, pTwoSided: 1, pOneSided: 1 });
    expect(signFlipTest([0, 0, 0])).toMatchObject({ nonZero: 0, pTwoSided: 1, pOneSided: 1 });
    expect(signFlipTest([0.5, -0.5, 1, -1])).toMatchObject({ nonZero: 4, pTwoSided: 1, pOneSided: 1 });
  });

  it("switches to Monte Carlo above 16 non-zero differences, close to the exact answer", () => {
    const exact16 = signFlipTest(discordant(12, 4));
    expect(exact16.method).toBe("exact");
    const result = signFlipTest(discordant(14, 6), { iterations: 20000 });
    expect(result.method).toBe("monte-carlo");
    expect(result.patterns).toBe(20000);
    // Exact McNemar for 14 vs 6 is 0.1153; Monte Carlo standard error at 20000 draws is about 0.0023.
    expect(Math.abs(result.pTwoSided - mcnemar(14, 6).pValue)).toBeLessThan(0.01);
    expect(result.pOneSided).toBeLessThan(result.pTwoSided);
  });

  it("never gives a Monte Carlo p of 0", () => {
    const result = signFlipTest(Array<number>(40).fill(-1), { iterations: 100 });
    expect(result.pTwoSided).toBe(1 / 101);
    expect(result.pOneSided).toBe(1 / 101);
  });

  it("is reproducible by default and for a seed", () => {
    const diffs = Array.from({ length: 30 }, (_, i) => ((i * 7) % 5) / 10 - 0.25);
    expect(signFlipTest(diffs)).toEqual(signFlipTest(diffs));
    expect(signFlipTest(diffs, { rng: seededRng(4) })).toEqual(signFlipTest(diffs, { rng: seededRng(4) }));
  });

  it("rejects non-finite differences and bad iteration counts", () => {
    expect(() => signFlipTest([Number.NaN])).toThrow(RangeError);
    expect(() => signFlipTest([1], { iterations: 0 })).toThrow(RangeError);
    expect(() => signFlipTest([1], { iterations: 2.5 })).toThrow(RangeError);
  });
});
