import { describe, expect, it } from "vitest";
import { checkCalibration, rubricSha256 } from "../src/calibrate/gate.ts";
import type { CalibrationReport, ClassifierMetrics } from "../src/types.ts";

const RUBRIC = "The answer is correct according to the facts.";
const JUDGE = "anthropic:claude-haiku-5-5";

function report(test: Pick<ClassifierMetrics, "tp" | "fn" | "tn" | "fp">): CalibrationReport {
  const n = test.tp + test.fn + test.tn + test.fp;
  const rate = (a: number, b: number) => (a + b === 0 ? null : a / (a + b));
  const metrics: ClassifierMetrics = { n, ...test, unknown: 0, tpr: rate(test.tp, test.fn), tnr: rate(test.tn, test.fp), accuracy: (test.tp + test.tn) / n, kappa: null };
  return {
    schema: "markscheme.calibration/v1",
    createdAt: "2026-12-09T12:00:00.000Z",
    harnessVersion: "2.0.0",
    rubric: { id: "accuracy", sha256: rubricSha256(RUBRIC) },
    judge: { id: JUDGE, source: "live" },
    labels: { file: "labels.jsonl", sha256: "c".repeat(64), labelled: n, unlabelled: 0 },
    split: { seed: 1, fractions: { train: 0.2, dev: 0.4, test: 0.4 }, counts: { train: 0, dev: 0, test: n } },
    fewShot: [],
    metrics: { dev: metrics, test: metrics },
    correctedPassRate: null,
    warnings: [],
  };
}

const check = (r: CalibrationReport, req: { minTpr?: number; minTnr?: number }) => checkCalibration([r], { path: "c.json", ...req }, { text: RUBRIC }, JUDGE);

describe("calibration gate sample-size floor", () => {
  it("refuses a perfect TPR measured on 3 human passes", () => {
    expect(check(report({ tp: 3, fn: 0, tn: 12, fp: 0 }), { minTpr: 0.8, minTnr: 0.8 })).toEqual({
      ok: false,
      reason: "too few test items to trust: 3 passes, 12 fails in the test split (needs at least 10 human passes to check the TPR minimum)",
    });
  });
  it("names both classes when both are short", () => {
    expect(check(report({ tp: 4, fn: 0, tn: 2, fp: 0 }), { minTpr: 0.8, minTnr: 0.8 })).toEqual({
      ok: false,
      reason: "too few test items to trust: 4 passes, 2 fails in the test split (needs at least 10 human passes to check the TPR minimum and 10 human fails to check the TNR minimum)",
    });
  });
  it("needs 10 of each class whatever minimums are set, and says what each class is needed for", () => {
    const fewFails = report({ tp: 20, fn: 0, tn: 3, fp: 0 });
    const refused = (purpose: string) => ({ ok: false, reason: `too few test items to trust: 20 passes, 3 fails in the test split (needs at least 10 human fails ${purpose})` });
    expect(check(fewFails, { minTpr: 0.8 })).toEqual(refused("to measure TNR"));
    expect(check(fewFails, { minTnr: 0.8 })).toEqual(refused("to check the TNR minimum"));
    expect(check(fewFails, {})).toEqual(refused("to measure TNR"));
    expect(check(report({ tp: 20, fn: 0, tn: 10, fp: 0 }), {}).ok).toBe(true);
  });
  it("accepts exactly 10 of each and then compares the point estimates", () => {
    expect(check(report({ tp: 10, fn: 0, tn: 10, fp: 0 }), { minTpr: 0.8, minTnr: 0.8 }).ok).toBe(true);
    expect(check(report({ tp: 7, fn: 3, tn: 10, fp: 0 }), { minTpr: 0.8, minTnr: 0.8 })).toEqual({
      ok: false,
      reason: "calibration below threshold: test TPR 0.70 is under 0.80 (test split: 10 passes, 10 fails)",
    });
  });
  it("passes the bundled example's test split (22 passes and 18 fails, all agreed) at 0.8", () => {
    expect(check(report({ tp: 22, fn: 0, tn: 18, fp: 0 }), { minTpr: 0.8, minTnr: 0.8 }).ok).toBe(true);
  });
});
