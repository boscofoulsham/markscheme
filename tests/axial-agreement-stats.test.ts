import { describe, expect, it } from "vitest";
import { adjustedRandIndex, pairCounts, seededRng } from "../src/stats/index.ts";

/** Labels for a contingency table: rows are the first partition's groups, columns the second's, cells are item counts. */
function fromTable(table: number[][]): { first: number[]; second: number[] } {
  const first: number[] = [];
  const second: number[] = [];
  table.forEach((row, i) =>
    row.forEach((count, j) => {
      for (let k = 0; k < count; k++) {
        first.push(i);
        second.push(j);
      }
    }),
  );
  return { first, second };
}

// Manning, Raghavan and Schütze, Introduction to Information Retrieval (2008), section 16.3: 17 points in three
// clusters (5 x and 1 o; 1 x, 4 o and 1 d; 2 x and 3 d) against three classes (x, o, d). The book gives
// TP = 20, FP = 20, FN = 24, TN = 72 and a Rand index of 0.68.
const IIR = fromTable([
  [5, 1, 0],
  [1, 4, 1],
  [2, 0, 3],
]);

describe("pairCounts", () => {
  it("matches the pair counts of the Introduction to Information Retrieval example", () => {
    const c = pairCounts(IIR.first, IIR.second);
    // first = clusters: 15 + 15 + 10 = 40 = TP + FP. second = classes (8, 5, 4): 28 + 10 + 6 = 44 = TP + FN.
    expect(c).toEqual({ total: 136, first: 40, second: 44, both: 20 });
    const tn = c.total - c.first - c.second + c.both;
    expect(tn).toBe(72);
    expect((c.both + tn) / c.total).toBeCloseTo(0.68, 2);
  });

  it("counts a small case by hand", () => {
    // Pairs of four items: 6. {a,b} together in both; {c,d} together only in the first.
    expect(pairCounts(["x", "x", "y", "y"], [1, 1, 2, 3])).toEqual({ total: 6, first: 2, second: 1, both: 1 });
  });

  it("keeps the string and the number of the same spelling apart", () => {
    expect(pairCounts(["1", 1], [0, 0])).toEqual({ total: 1, first: 0, second: 1, both: 0 });
  });

  it("gives zero pairs for no items and for one item", () => {
    expect(pairCounts([], [])).toEqual({ total: 0, first: 0, second: 0, both: 0 });
    expect(pairCounts(["a"], ["b"])).toEqual({ total: 0, first: 0, second: 0, both: 0 });
  });

  it("refuses partitions of different lengths", () => {
    expect(() => pairCounts([1, 2], [1])).toThrow(RangeError);
  });
});

describe("adjustedRandIndex", () => {
  it("is 1 for identical partitions, whatever the group names", () => {
    expect(adjustedRandIndex([0, 0, 1, 1, 2], [0, 0, 1, 1, 2])).toBe(1);
    expect(adjustedRandIndex([0, 0, 1, 1, 2], ["b", "b", "a", "a", "c"])).toBe(1);
  });

  it("matches the Introduction to Information Retrieval example worked by hand", () => {
    // expected = 40 * 44 / 136; max = (40 + 44) / 2 = 42; ARI = (20 - expected) / (42 - expected) = 960 / 3952.
    expect(adjustedRandIndex(IIR.first, IIR.second)).toBeCloseTo(960 / 3952, 12);
  });

  it("matches small cases worked by hand", () => {
    // first 2 pairs, second 1, both 1, total 6: expected 1/3, max 3/2, ARI = (2/3) / (7/6) = 4/7.
    expect(adjustedRandIndex([0, 0, 1, 1], [0, 0, 1, 2])).toBeCloseTo(4 / 7, 12);
    // first 2, second 2, both 0: expected 2/3, max 2, ARI = (-2/3) / (4/3) = -1/2.
    expect(adjustedRandIndex([0, 0, 1, 1], [0, 1, 0, 1])).toBeCloseTo(-0.5, 12);
    // Six items, table [[2, 1, 0], [0, 1, 2]]: first 6, second 3, both 2, total 15: expected 6/5, max 9/2,
    // ARI = (4/5) / (33/10) = 8/33.
    expect(adjustedRandIndex([0, 0, 0, 1, 1, 1], [0, 0, 1, 1, 2, 2])).toBeCloseTo(8 / 33, 12);
  });

  it("is 0 when one partition has no pairs and the other has some", () => {
    expect(adjustedRandIndex([0, 1, 2, 3], [0, 0, 1, 1])).toBe(0);
  });

  it("is symmetric", () => {
    expect(adjustedRandIndex(IIR.second, IIR.first)).toBeCloseTo(adjustedRandIndex(IIR.first, IIR.second) as number, 12);
    expect(adjustedRandIndex([0, 0, 1, 2], [0, 0, 1, 1])).toBeCloseTo(4 / 7, 12);
  });

  it("is near 0 for independent random partitions", () => {
    const rng = seededRng(7);
    const draw = (): number[] => Array.from({ length: 2000 }, () => Math.floor(rng() * 5));
    const values = Array.from({ length: 20 }, () => adjustedRandIndex(draw(), draw()) as number);
    for (const value of values) expect(Math.abs(value)).toBeLessThan(0.01);
    const mean = values.reduce((s, v) => s + v, 0) / values.length;
    expect(Math.abs(mean)).toBeLessThan(0.002);
  });

  it("is null when it is undefined: under two items, all singletons in both, or one group in both", () => {
    expect(adjustedRandIndex([], [])).toBeNull();
    expect(adjustedRandIndex([1], [2])).toBeNull();
    expect(adjustedRandIndex([0, 1, 2], ["a", "b", "c"])).toBeNull();
    expect(adjustedRandIndex([0, 0, 0], [5, 5, 5])).toBeNull();
  });

  it("is defined when one partition is a single group and the other all singletons", () => {
    // first = 3 pairs, second = 0: expected 0, max 3/2, ARI = 0.
    expect(adjustedRandIndex([0, 0, 0], [0, 1, 2])).toBe(0);
  });

  it("refuses partitions of different lengths", () => {
    expect(() => adjustedRandIndex([1, 2, 3], [1, 2])).toThrow(/same items/);
  });
});
