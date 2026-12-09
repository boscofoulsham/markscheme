import { describe, expect, it } from "vitest";
import { splitCounts } from "../src/stats/split.ts";

describe("splitCounts tie-breaking", () => {
  it("breaks equal remainders in train, dev, test order even when floats differ", () => {
    // 14 items at 0.1 / 0.3 / 0.6: exact shares 1.4 / 4.2 / 8.4, so train and test tie on 0.4 and train gets the
    // leftover. In floats 0.6 * 14 = 8.399999999999999 and 0.1 * 14 = 1.4000000000000001, which used to favour test.
    expect(splitCounts(14, { train: 0.1, dev: 0.3, test: 0.6 })).toEqual({ train: 2, dev: 4, test: 8 });
    expect(splitCounts(50, { train: 0.1, dev: 0.35, test: 0.55 })).toEqual({ train: 5, dev: 18, test: 27 });
  });
  it("leaves the default 0.2 / 0.4 / 0.4 split as it was", () => {
    expect(splitCounts(100, { train: 0.2, dev: 0.4, test: 0.4 })).toEqual({ train: 20, dev: 40, test: 40 });
    expect(splitCounts(7, { train: 0.2, dev: 0.4, test: 0.4 })).toEqual({ train: 1, dev: 3, test: 3 });
    // 0.6 / 1.2 / 1.2: floors 0 / 1 / 1, and the leftover goes to the largest remainder, train.
    expect(splitCounts(3, { train: 0.2, dev: 0.4, test: 0.4 })).toEqual({ train: 1, dev: 1, test: 1 });
  });
  it("always sums to the size", () => {
    for (let size = 0; size < 60; size++) {
      const c = splitCounts(size, { train: 0.1, dev: 0.3, test: 0.6 });
      expect(c.train + c.dev + c.test).toBe(size);
    }
  });
});
