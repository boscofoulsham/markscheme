import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { removeNearDuplicates } from "../src/synth/dedupe.ts";
import {
  crossProductSize,
  DimensionsError,
  loadDimensions,
  MAX_DIMENSIONS,
  MAX_DIMENSIONS_FILE_BYTES,
  parseDimensions,
} from "../src/synth/dimensions.ts";
import type { Dimension } from "../src/synth/dimensions.ts";
import { distinctNgramRatio, diversityOf, meanPairwiseDistance } from "../src/synth/diversity.ts";
import { countProblem, coverageOf, fullCrossProduct, minimumCount, sampleTuples } from "../src/synth/sample.ts";
import { jaccard, shingles, wordNgrams, words } from "../src/synth/similarity.ts";

function dims(sizes: number[]): Dimension[] {
  return sizes.map((m, i) => ({ name: `d${i}`, values: Array.from({ length: m }, (_, j) => ({ name: `v${j}` })) }));
}

describe("parseDimensions", () => {
  it("reads names, numbers and { name, description } in file order, with context and instructions", () => {
    const spec = parseDimensions(
      [
        "context: Tickly, a to-do app",
        "instructions: Write in British English.",
        "dimensions:",
        "  persona:",
        "    - name: student",
        "      description: plans coursework",
        "    - shop-owner",
        "  level: [1, 2]",
      ].join("\n"),
    );
    expect(spec).toEqual({
      context: "Tickly, a to-do app",
      instructions: "Write in British English.",
      dimensions: [
        { name: "persona", values: [{ name: "student", description: "plans coursework" }, { name: "shop-owner" }] },
        { name: "level", values: [{ name: "1" }, { name: "2" }] },
      ],
    });
  });

  it("leaves out empty context and instructions", () => {
    expect(parseDimensions("context: ''\ndimensions:\n  a: [x]\n")).toEqual({ dimensions: [{ name: "a", values: [{ name: "x" }] }] });
  });

  const bad: Array<[string, string, RegExp]> = [
    ["a value listed twice", "dimensions:\n  a: [x, x]\n", /value "x" is listed twice/],
    ["an empty dimension", "dimensions:\n  a: []\n", /needs at least one value/],
    ["no dimensions", "dimensions: {}\n", /needs at least one dimension/],
    ["a bad dimension name", "dimensions:\n  '1st': [x]\n", /dimension names start with a letter/],
    ["an unknown top-level key", "dimension:\n  a: [x]\n", /Unrecognized key: "dimension"/],
    ["a value name with a newline", 'dimensions:\n  a: ["x\\ny"]\n', /on one line/],
    ["a value name with an escape character", 'dimensions:\n  a: ["x\\u001b[31m"]\n', /no control or invisible formatting characters/],
    ["a value name with a bidirectional override", 'dimensions:\n  a: ["x\\u202Ey"]\n', /no control or invisible formatting characters/],
    ["an empty value name", "dimensions:\n  a: ['  ']\n", /must not be empty/],
    ["a long description", `dimensions:\n  a:\n    - name: x\n      description: ${"y".repeat(501)}\n`, /500 characters or fewer/],
    ["invalid YAML", "dimensions: [\n", /YAML could not be parsed/],
    ["an empty file", "", /\(root\): expected a mapping with a dimensions key/],
    ["a list at the top", "- a\n", /expected a mapping with a dimensions key/],
    ["a value that is a list", "dimensions:\n  a: [[x]]\n", /dimensions\.a\.0: expected a value name or \{ name, description \}/],
  ];
  for (const [what, text, message] of bad) {
    it(`refuses ${what}`, () => {
      expect(() => parseDimensions(text)).toThrow(DimensionsError);
      expect(() => parseDimensions(text)).toThrow(message);
    });
  }

  it(`refuses more than ${MAX_DIMENSIONS} dimensions`, () => {
    const lines = Array.from({ length: MAX_DIMENSIONS + 1 }, (_, i) => `  d${i}: [x]`);
    expect(() => parseDimensions(`dimensions:\n${lines.join("\n")}\n`)).toThrow(/8 dimensions or fewer/);
  });

  it("names the file in error messages", () => {
    expect(() => parseDimensions("dimensions: {}\n", "dims.yml")).toThrow("Invalid dimensions file (dims.yml):\n  - dimensions: needs at least one dimension");
  });
});

describe("loadDimensions", () => {
  const dir = mkdtempSync(join(tmpdir(), "ms-synth-dims-"));

  it("reads a file", () => {
    const path = join(dir, "ok.yml");
    writeFileSync(path, "dimensions:\n  a: [x, y]\n");
    expect(loadDimensions(path).dimensions[0]?.values).toHaveLength(2);
  });

  it("reports a missing file, a folder and an oversized file clearly", () => {
    expect(() => loadDimensions(join(dir, "missing.yml"), "missing.yml")).toThrow("cannot read missing.yml (ENOENT)");
    mkdirSync(join(dir, "folder"));
    expect(() => loadDimensions(join(dir, "folder"), "folder")).toThrow("folder is not a file");
    const big = join(dir, "big.yml");
    writeFileSync(big, `# ${"x".repeat(MAX_DIMENSIONS_FILE_BYTES)}\n`);
    expect(() => loadDimensions(big, "big.yml")).toThrow(/big\.yml is \d+ bytes; dimensions files are limited to 262144 bytes/);
  });
});

describe("crossProductSize", () => {
  it("multiplies the value counts", () => {
    expect(crossProductSize(dims([3, 4, 2]))).toBe(24);
    expect(crossProductSize(dims([5]))).toBe(5);
  });
});

describe("fullCrossProduct", () => {
  it("lists every tuple with the last dimension changing fastest", () => {
    expect(fullCrossProduct([2, 3])).toEqual([
      [0, 0], [0, 1], [0, 2],
      [1, 0], [1, 1], [1, 2],
    ]);
    expect(fullCrossProduct([1])).toEqual([[0]]);
  });
});

describe("sampleTuples", () => {
  const distinct = (tuples: readonly (readonly number[])[]) => new Set(tuples.map((t) => t.join(","))).size;

  it("uses the full cross product when it fits within count", () => {
    const sample = sampleTuples([3, 2], 6, 1);
    expect(sample.mode).toBe("full");
    expect(sample.crossProduct).toBe(6);
    expect(sample.tuples).toEqual(fullCrossProduct([3, 2]));
    expect(sampleTuples([3, 2], 30, 1).tuples).toHaveLength(6);
  });

  it("samples count distinct tuples that cover every value, with balanced value counts", () => {
    for (const [sizes, count] of [[[3, 4, 2], 12], [[10, 3, 3, 3], 30], [[5, 5, 5], 7], [[2, 2, 2], 7]] as const) {
      for (const seed of [1, 2, 3]) {
        const sample = sampleTuples(sizes, count, seed);
        expect(sample.mode).toBe("sampled");
        expect(sample.tuples).toHaveLength(count);
        expect(distinct(sample.tuples)).toBe(count);
        const report = coverageOf(dims([...sizes]), sample.tuples);
        expect(report.missing).toEqual([]);
        for (const d of report.perDimension) {
          const counts = d.values.map((v) => v.count);
          expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it("covers every value with exactly as many tuples as the largest dimension has values", () => {
    const sample = sampleTuples([6, 2, 3], 6, 4);
    expect(coverageOf(dims([6, 2, 3]), sample.tuples).missing).toEqual([]);
  });

  it("finds the last unused tuples when count is one below the cross product", () => {
    const sample = sampleTuples([2, 2, 2], 7, 9);
    expect(distinct(sample.tuples)).toBe(7);
  });

  it("reaches every value pair for 3 x 4 x 2 in 12 tuples (seeds 1 to 5)", () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const report = coverageOf(dims([3, 4, 2]), sampleTuples([3, 4, 2], 12, seed).tuples);
      expect([report.pairsCovered, report.pairsTotal]).toEqual([26, 26]);
    }
  });

  it("is reproducible from the seed, returns tuples in cross-product order, and changes with the seed", () => {
    const a = sampleTuples([5, 5, 5], 10, 1).tuples;
    expect(sampleTuples([5, 5, 5], 10, 1).tuples).toEqual(a);
    expect([...a].sort((x, y) => x.join(",").localeCompare(y.join(",")))).toEqual(a);
    expect(sampleTuples([5, 5, 5], 10, 2).tuples).not.toEqual(a);
  });

  it("refuses a count that cannot cover every value, and bad input", () => {
    expect(() => sampleTuples([5, 2], 4, 1)).toThrow(RangeError);
    expect(() => sampleTuples([5, 2], 4, 1)).toThrow("4 tuples cannot cover every value: the largest dimension has 5 values");
    expect(() => sampleTuples([], 4, 1)).toThrow(/at least one value/);
    expect(() => sampleTuples([2, 0], 4, 1)).toThrow(/at least one value/);
    expect(() => sampleTuples([2, 2], 0, 1)).toThrow(/count must be a whole number/);
    expect(() => sampleTuples([5, 5], 10, 1.5)).toThrow(/seed must be an integer/);
  });
});

describe("minimumCount and countProblem", () => {
  it("needs as many tuples as the largest dimension, unless the cross product fits", () => {
    expect(minimumCount([3, 7, 2])).toBe(7);
    expect(countProblem([3, 7, 2], 7)).toBeUndefined();
    expect(countProblem([3, 7, 2], 6)).toMatch(/largest dimension has 7 values/);
    expect(countProblem([7], 3)).toMatch(/largest dimension has 7 values/);
    expect(countProblem([2, 2], 3)).toBeUndefined();
    expect(countProblem([2, 2], 1)).toMatch(/largest dimension has 2 values/);
    expect(countProblem([1, 1], 1)).toBeUndefined();
  });
});

describe("coverageOf", () => {
  it("counts values and value pairs by hand", () => {
    const d = dims([2, 3]);
    const report = coverageOf(d, [[0, 0], [0, 1], [0, 1]]);
    expect(report.tuples).toBe(3);
    expect(report.perDimension).toEqual([
      { dimension: "d0", values: [{ value: "v0", count: 3 }, { value: "v1", count: 0 }] },
      { dimension: "d1", values: [{ value: "v0", count: 1 }, { value: "v1", count: 2 }, { value: "v2", count: 0 }] },
    ]);
    expect(report.missing).toEqual(["d0=v1", "d1=v2"]);
    expect(report.pairs).toEqual([{ dimensions: ["d0", "d1"], covered: 2, total: 6 }]);
    expect([report.pairsCovered, report.pairsTotal]).toEqual([2, 6]);
  });

  it("has no pairs with one dimension, and sums pairs over every pair of dimensions", () => {
    expect(coverageOf(dims([3]), [[0], [1]]).pairs).toEqual([]);
    const three = coverageOf(dims([2, 2, 2]), fullCrossProduct([2, 2, 2]));
    expect([three.pairsCovered, three.pairsTotal]).toEqual([12, 12]);
  });
});

describe("similarity helpers", () => {
  it("splits words, lower-cased, keeping inner apostrophes (straight and curly)", () => {
    expect(words("Don\u2019t DELETE my list, please! It's 3pm.")).toEqual(["don\u2019t", "delete", "my", "list", "please", "it's", "3pm"]);
    expect(words("\uFF21\uFF22")).toEqual(["ab"]); // fullwidth letters normalise (NFKC)
    expect(words("?!")).toEqual([]);
  });

  it("builds word n-grams", () => {
    expect(wordNgrams(["a", "b", "c", "d"], 3)).toEqual(["a b c", "b c d"]);
    expect(wordNgrams(["a"], 2)).toEqual([]);
    expect(() => wordNgrams(["a"], 0)).toThrow(RangeError);
  });

  it("makes shingles, with one shingle for a text shorter than n words", () => {
    expect(shingles("the cat sat on", 3)).toEqual(new Set(["the cat sat", "cat sat on"]));
    expect(shingles("hello there", 3)).toEqual(new Set(["hello there"]));
    expect(shingles("...", 3)).toEqual(new Set());
  });

  it("computes Jaccard similarity", () => {
    expect(jaccard(new Set(["a", "b", "c"]), new Set(["b", "c", "d"]))).toBe(0.5);
    expect(jaccard(new Set(["a"]), new Set(["b"]))).toBe(0);
    expect(jaccard(new Set(), new Set())).toBe(1);
    expect(jaccard(new Set(), new Set(["a"]))).toBe(0);
  });
});

describe("removeNearDuplicates", () => {
  // Word 3-grams: A = {the cat sat, cat sat on, sat on the, on the mat}; B = A plus {the mat today}. J = 4/5.
  const a = { id: "a", text: "The cat sat on the mat" };
  const b = { id: "b", text: "the cat sat on the mat today" };

  it("removes a later item at or above the threshold (hand-computed 0.8)", () => {
    const result = removeNearDuplicates([a, b], 0.8);
    expect(result.kept).toEqual(["a"]);
    expect(result.removed).toEqual([{ id: "b", similarTo: "a", similarity: 0.8, reason: "near-duplicate" }]);
    expect(removeNearDuplicates([a, b], 0.81).removed).toEqual([]);
  });

  it("calls an item with the same words (case and punctuation aside) a same-words duplicate", () => {
    const result = removeNearDuplicates([a, { id: "c", text: "the cat, sat on the MAT!" }], 1);
    expect(result.removed).toEqual([{ id: "c", similarTo: "a", similarity: 1, reason: "same words" }]);
  });

  it("names the most similar kept item and never compares against removed ones", () => {
    const items = [
      { id: "x", text: "remind me to buy milk on the way home tonight" },
      { id: "y", text: "the cat sat on the mat" },
      { id: "z", text: "the cat sat on the mat" },
      { id: "w", text: "the cat sat on the mat today" },
    ];
    const result = removeNearDuplicates(items, 0.8);
    expect(result.kept).toEqual(["x", "y"]);
    expect(result.removed.map((r) => [r.id, r.similarTo])).toEqual([["z", "y"], ["w", "y"]]);
  });

  it("keeps everything when nothing is similar, and handles no items", () => {
    expect(removeNearDuplicates([a, { id: "d", text: "share my shopping list" }], 0.5).kept).toEqual(["a", "d"]);
    expect(removeNearDuplicates([], 0.8)).toEqual({ kept: [], removed: [] });
  });

  it("refuses a threshold outside (0, 1]", () => {
    for (const t of [0, -0.1, 1.01, Number.NaN]) expect(() => removeNearDuplicates([a], t)).toThrow(RangeError);
  });
});

describe("diversity", () => {
  it("computes distinct-n by hand", () => {
    // Unigrams a b a b c: 3 distinct of 5. Bigrams "a b", "b a", "b c": 3 of 3.
    expect(distinctNgramRatio([["a", "b", "a"], ["b", "c"]], 1)).toBe(0.6);
    expect(distinctNgramRatio([["a", "b", "a"], ["b", "c"]], 2)).toBe(1);
    expect(distinctNgramRatio([["a"]], 2)).toBeNull();
  });

  it("computes mean pairwise distance by hand", () => {
    // {a,b} vs {b,c}: J 1/3, distance 2/3. {a,b} vs {a,b}: distance 0. {b,c} vs {a,b}: 2/3. Mean 4/9.
    expect(meanPairwiseDistance([new Set(["a", "b"]), new Set(["b", "c"]), new Set(["a", "b"])])).toBeCloseTo(4 / 9, 12);
    expect(meanPairwiseDistance([new Set(["a"])])).toBeNull();
  });

  it("summarises texts, with nulls where a figure has no data", () => {
    const report = diversityOf(["A b a", "b c"]);
    expect(report).toMatchObject({ inputs: 2, distinct1: 0.6, distinct2: 1, meanWords: 2.5 });
    expect(report.meanPairwiseDistance).toBeCloseTo(2 / 3, 12);
    expect(diversityOf([])).toEqual({ inputs: 0, meanPairwiseDistance: null, distinct1: null, distinct2: null, meanWords: null });
  });
});
