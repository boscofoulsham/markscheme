import { describe, expect, it } from "vitest";
import { correctedPassRate } from "../src/stats/index.ts";

const pair = (truth: boolean, pred: boolean) => ({ truth, pred });

describe("correctedPassRate resamples within each human label", () => {
  it("never loses a label in a resample, so a split with one human fail drops nothing", () => {
    // Nine human passes (all judged pass) and one human fail (judged fail). Resampling all ten together would leave
    // out the only fail in about (9/10)^10 = 35% of resamples; within labels, every resample keeps it.
    const testPairs = [...Array.from({ length: 9 }, () => pair(true, true)), pair(false, false)];
    const unlabelledPreds = [true, false, true, true, false, true];
    const result = correctedPassRate({ testPairs, unlabelledPreds, iterations: 500 });
    expect(result.dropped).toBe(0);
    expect(result.corrected).toBeCloseTo(4 / 6, 12);
  });

  it("matches a numpy stratified bootstrap (200000 resamples) to two decimals", () => {
    // judgy README example repeated 3 times (24 test pairs) and its unlabelled verdicts 5 times (40).
    // numpy: 99.25% of resamples kept; 2.5% and 97.5% quantiles of the kept estimates 0.25 and 1.
    const truth = [1, 1, 0, 0, 1, 0, 1, 0];
    const pred = [1, 0, 0, 1, 1, 0, 1, 0];
    const testPairs = Array.from({ length: 24 }, (_, i) => pair(truth[i % 8] === 1, pred[i % 8] === 1));
    const unlabelledPreds = Array.from({ length: 40 }, (_, i) => [1, 1, 0, 1, 0, 1, 0, 1][i % 8] === 1);
    const result = correctedPassRate({ testPairs, unlabelledPreds, iterations: 40000 });
    expect(result.corrected).toBeCloseTo(0.75, 12);
    expect(1 - result.dropped / result.iterations).toBeCloseTo(0.9925, 2);
    expect(Math.abs((result.lo ?? 0) - 0.25)).toBeLessThan(0.02);
    expect(result.hi).toBe(1);
  });

  it("holds a TPR and TNR of exactly 1 fixed, so only the unlabelled verdicts vary", () => {
    const testPairs = [pair(true, true), pair(true, true), pair(false, false), pair(false, false)];
    const unlabelledPreds = Array.from({ length: 20 }, (_, i) => i < 10);
    const result = correctedPassRate({ testPairs, unlabelledPreds, iterations: 2000 });
    // With TPR = TNR = 1 the corrected rate is p_obs itself, so the interval is that of p_obs alone.
    expect(result.corrected).toBe(0.5);
    expect(result.dropped).toBe(0);
    expect(result.lo).toBeGreaterThan(0.2);
    expect(result.hi).toBeLessThan(0.8);
  });
});
