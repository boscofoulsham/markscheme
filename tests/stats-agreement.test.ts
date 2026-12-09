import { describe, expect, it } from "vitest";
import { classify, cohensKappa, confusion, correctedPassRate, roganGladen, seededRng } from "../src/stats/index.ts";
import type { Confusion } from "../src/stats/index.ts";

const pairsFrom = (labels: number[], preds: number[]) => labels.map((label, i) => ({ truth: label === 1, pred: preds[i] === 1 }));

/** Builds labelled pairs with the given counts in each cell. */
function pairsWith(c: Confusion) {
  const repeat = (n: number, truth: boolean, pred: boolean) => Array.from({ length: n }, () => ({ truth, pred }));
  return [...repeat(c.tp, true, true), ...repeat(c.fn, true, false), ...repeat(c.fp, false, true), ...repeat(c.tn, false, false)];
}

describe("confusion", () => {
  it("counts each cell with pass as the positive class", () => {
    const pairs = [
      { truth: true, pred: true },
      { truth: true, pred: false },
      { truth: false, pred: true },
      { truth: false, pred: false },
      { truth: false, pred: false },
    ];
    expect(confusion(pairs)).toEqual({ tp: 1, fn: 1, fp: 1, tn: 2 });
    expect(confusion([])).toEqual({ tp: 0, fn: 0, fp: 0, tn: 0 });
  });
});

describe("cohensKappa", () => {
  // Wikipedia's worked examples use a 2x2 table a, b, c, d with rater A in rows and rater B in columns.
  // We take rater A as the human (truth) and rater B as the judge (pred), so:
  //   a = both pass = tp, b = human pass and judge fail = fn, c = human fail and judge pass = fp, d = both fail = tn.
  it("matches Wikipedia example 1 (a=20, b=5, c=10, d=15)", () => {
    // po = 35/50 = 0.7; pe = (25 * 30 + 25 * 20) / 2500 = 0.5; kappa = 0.2 / 0.5 = 0.4.
    expect(cohensKappa({ tp: 20, fn: 5, fp: 10, tn: 15 })).toBeCloseTo(0.4, 4);
  });
  it("matches Wikipedia example 2 (a=45, b=15, c=25, d=15)", () => {
    // po = 0.6; pe = (60 * 70 + 40 * 30) / 10000 = 0.54; kappa = 0.06 / 0.46 = 0.1304.
    expect(cohensKappa({ tp: 45, fn: 15, fp: 25, tn: 15 })).toBeCloseTo(0.1304, 4);
  });
  it("is 1 for perfect agreement across both classes and -1 for total disagreement", () => {
    expect(cohensKappa({ tp: 4, fn: 0, fp: 0, tn: 6 })).toBeCloseTo(1, 12);
    expect(cohensKappa({ tp: 0, fn: 5, fp: 5, tn: 0 })).toBeCloseTo(-1, 12);
  });
  it("is null when expected agreement is 1 or the table is empty", () => {
    expect(cohensKappa({ tp: 5, fn: 0, fp: 0, tn: 0 })).toBeNull();
    expect(cohensKappa({ tp: 0, fn: 0, fp: 0, tn: 5 })).toBeNull();
    expect(cohensKappa({ tp: 0, fn: 0, fp: 0, tn: 0 })).toBeNull();
  });
});

describe("classify", () => {
  it("gives TPR, TNR, accuracy and kappa", () => {
    expect(classify({ tp: 20, fn: 5, fp: 10, tn: 15 })).toEqual({
      tpr: 20 / 25,
      tnr: 15 / 25,
      accuracy: 35 / 50,
      kappa: expect.closeTo(0.4, 10),
    });
  });
  it("returns null for each zero denominator", () => {
    // No human fails: TNR is undefined, but kappa is defined (po = pe = 0.75, so kappa = 0).
    expect(classify({ tp: 3, fn: 1, fp: 0, tn: 0 })).toEqual({ tpr: 0.75, tnr: null, accuracy: 0.75, kappa: 0 });
    expect(classify({ tp: 0, fn: 0, fp: 1, tn: 3 })).toMatchObject({ tpr: null, tnr: 0.75 });
    expect(classify({ tp: 0, fn: 0, fp: 0, tn: 0 })).toEqual({ tpr: null, tnr: null, accuracy: null, kappa: null });
  });
});

describe("roganGladen", () => {
  it("corrects the observed pass rate", () => {
    // (0.6 + 0.8 - 1) / (0.9 + 0.8 - 1) = 0.4 / 0.7 = 0.5714.
    expect(roganGladen(0.6, 0.9, 0.8)).toBeCloseTo(0.5714, 4);
    // judgy README example: (0.625 + 0.75 - 1) / (0.75 + 0.75 - 1) = 0.375 / 0.5 = 0.75.
    expect(roganGladen(0.625, 0.75, 0.75)).toBeCloseTo(0.75, 4);
  });
  it("clips to [0, 1]", () => {
    // (0.1 + 0.8 - 1) / 0.7 < 0 and (0.95 + 0.8 - 1) / 0.7 > 1.
    expect(roganGladen(0.1, 0.9, 0.8)).toBe(0);
    expect(roganGladen(0.95, 0.9, 0.8)).toBe(1);
  });
  it("is null when the judge is no better than chance", () => {
    expect(roganGladen(0.5, 0.5, 0.5)).toBeNull();
    expect(roganGladen(0.5, 0.3, 0.4)).toBeNull();
  });
  it("rejects values outside [0, 1]", () => {
    expect(() => roganGladen(1.2, 0.9, 0.8)).toThrow(RangeError);
    expect(() => roganGladen(0.5, Number.NaN, 0.8)).toThrow(RangeError);
    expect(() => roganGladen(0.5, 0.9, -0.1)).toThrow(RangeError);
  });
});

describe("correctedPassRate", () => {
  // judgy README data: TP at 0, 4, 6; FN at 1; FP at 3; TN at 2, 5, 7. TPR = 3/4, TNR = 3/4.
  const judgyPairs = pairsFrom([1, 1, 0, 0, 1, 0, 1, 0], [1, 0, 0, 1, 1, 0, 1, 0]);
  const judgyUnlabelled = [1, 1, 0, 1, 0, 1, 0, 1].map((x) => x === 1);

  it("reproduces the judgy README example", () => {
    const result = correctedPassRate({ testPairs: judgyPairs, unlabelledPreds: judgyUnlabelled });
    expect(result.observed).toBeCloseTo(0.625, 4);
    expect(result.corrected).toBeCloseTo(0.75, 4);
    expect(result.iterations).toBe(2000);
    expect(result.dropped).toBeGreaterThan(0);
    expect(result.lo).not.toBeNull();
    expect(result.lo as number).toBeLessThanOrEqual(0.75);
    expect(result.hi as number).toBeGreaterThanOrEqual(0.75);
  });

  it("gives a tight interval around the estimate for a larger sample", () => {
    // TPR 0.9, TNR 0.8 on 200 labelled pairs; p_obs 0.6 on 500 verdicts; corrected 0.5714.
    const testPairs = pairsWith({ tp: 90, fn: 10, fp: 20, tn: 80 });
    const unlabelledPreds = Array.from({ length: 500 }, (_, i) => i < 300);
    const result = correctedPassRate({ testPairs, unlabelledPreds, iterations: 1000 });
    expect(result.corrected).toBeCloseTo(0.5714, 4);
    expect(result.dropped).toBe(0);
    expect(result.lo as number).toBeLessThan(0.5714);
    expect(result.hi as number).toBeGreaterThan(0.5714);
    expect((result.hi as number) - (result.lo as number)).toBeLessThan(0.25);
  });

  it("is reproducible by default and with the same seed", () => {
    const args = { testPairs: judgyPairs, unlabelledPreds: judgyUnlabelled, iterations: 300 };
    expect(correctedPassRate(args)).toEqual(correctedPassRate(args));
    expect(correctedPassRate({ ...args, rng: seededRng(1) })).toEqual(correctedPassRate(args));
    expect(correctedPassRate({ ...args, rng: seededRng(9) })).toEqual(correctedPassRate({ ...args, rng: seededRng(9) }));
  });

  it("returns nulls and runs no bootstrap when the estimate is undefined", () => {
    const onlyPasses = pairsWith({ tp: 4, fn: 1, fp: 0, tn: 0 });
    expect(correctedPassRate({ testPairs: onlyPasses, unlabelledPreds: [true, false] })).toEqual({
      observed: 0.5, corrected: null, lo: null, hi: null, iterations: 0, dropped: 0,
    });
    // A judge that always says pass: TPR 1, TNR 0, so tpr + tnr = 1.
    const alwaysPass = pairsWith({ tp: 3, fn: 0, fp: 3, tn: 0 });
    expect(correctedPassRate({ testPairs: alwaysPass, unlabelledPreds: [true] }).corrected).toBeNull();
    expect(correctedPassRate({ testPairs: [], unlabelledPreds: [true] }).corrected).toBeNull();
  });

  it("counts dropped iterations and gives a null interval when all are dropped", () => {
    // Resampling is within each human label. An rng stuck at 0 always draws the first human pass (judged fail) and
    // the first human fail (judged pass), so every resample has TPR 0 and TNR 0 and the correction is undefined.
    const testPairs = [
      { truth: true, pred: false }, { truth: false, pred: true },
      { truth: true, pred: true }, { truth: true, pred: true }, { truth: false, pred: false }, { truth: false, pred: false },
    ];
    const result = correctedPassRate({ testPairs, unlabelledPreds: judgyUnlabelled, iterations: 50, rng: () => 0 });
    expect(result).toMatchObject({ lo: null, hi: null, iterations: 50, dropped: 50 });
    // Full test split: TPR = TNR = 2/3; p_obs = 5/8, so (5/8 + 2/3 - 1) / (1/3) = 0.875.
    expect(result.corrected).toBeCloseTo(0.875, 10);
  });

  it("rejects empty verdicts and bad settings", () => {
    expect(() => correctedPassRate({ testPairs: judgyPairs, unlabelledPreds: [] })).toThrow(RangeError);
    expect(() => correctedPassRate({ testPairs: judgyPairs, unlabelledPreds: judgyUnlabelled, iterations: 0 })).toThrow(RangeError);
    expect(() => correctedPassRate({ testPairs: judgyPairs, unlabelledPreds: judgyUnlabelled, alpha: 1 })).toThrow(RangeError);
  });
});
