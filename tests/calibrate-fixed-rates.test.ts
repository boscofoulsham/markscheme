import { describe, expect, it } from "vitest";
import { fixedRateWarnings } from "../src/calibrate/report.ts";

const pairs = (spec: Array<[boolean, boolean, number]>) => spec.flatMap(([truth, pred, n]) => Array.from({ length: n }, () => ({ truth, pred })));

describe("fixedRateWarnings", () => {
  it("warns for a TPR or TNR of exactly 1, with the counts", () => {
    expect(fixedRateWarnings(pairs([[true, true, 22], [false, false, 18]]))).toEqual([
      "test TPR is 1.00 (22 of 22 human passes), so it is the same in every bootstrap resample: the corrected pass rate interval leaves out the uncertainty in TPR and is too narrow",
      "test TNR is 1.00 (18 of 18 human fails), so it is the same in every bootstrap resample: the corrected pass rate interval leaves out the uncertainty in TNR and is too narrow",
    ]);
  });
  it("warns for a rate of exactly 0", () => {
    expect(fixedRateWarnings(pairs([[true, true, 3], [true, false, 1], [false, true, 5]]))).toEqual([
      "test TNR is 0.00 (0 of 5 human fails), so it is the same in every bootstrap resample: the corrected pass rate interval leaves out the uncertainty in TNR and is too narrow",
    ]);
  });
  it("says nothing for rates strictly between 0 and 1 or an empty class", () => {
    expect(fixedRateWarnings(pairs([[true, true, 3], [true, false, 1], [false, false, 4], [false, true, 1]]))).toEqual([]);
    expect(fixedRateWarnings(pairs([[true, true, 3], [true, false, 1]]))).toEqual([]);
  });
});
