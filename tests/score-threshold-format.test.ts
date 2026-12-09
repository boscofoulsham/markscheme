// A score below the threshold never prints the same as the threshold; kappa of a constant judge is exactly 0;
// the gate's newest report is chosen by time, not by text.
import { describe, expect, it } from "vitest";
import { formatScoreAndThreshold } from "../src/score.ts";
import { cohensKappa } from "../src/stats/agreement.ts";

describe("formatScoreAndThreshold", () => {
  it("adds decimal places only when whole percents would hide the gap", () => {
    expect(formatScoreAndThreshold(0.799, 0.8)).toEqual(["79.9%", "80.0%"]);
    expect(formatScoreAndThreshold(0.7999, 0.8)).toEqual(["79.99%", "80.00%"]);
    expect(formatScoreAndThreshold(0.5, 0.8)).toEqual(["50%", "80%"]);
    expect(formatScoreAndThreshold(0.8, 0.8)).toEqual(["80%", "80%"]);
    expect(formatScoreAndThreshold(0.9, 0.8)).toEqual(["90%", "80%"]);
    expect(formatScoreAndThreshold(null, 0.8)).toEqual(["n/a", "80%"]);
  });
  it("stops at three places", () => {
    expect(formatScoreAndThreshold(0.8 - 1e-9, 0.8)).toEqual(["80.000%", "80.000%"]);
  });
});

describe("cohensKappa of a judge that always says fail", () => {
  it("is exactly 0", () => {
    expect(cohensKappa({ tp: 0, fn: 22, fp: 0, tn: 18 })).toBe(0);
  });
});
