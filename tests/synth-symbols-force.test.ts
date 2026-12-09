import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { removeNearDuplicates } from "../src/synth/dedupe.ts";
import { REVIEW_SCHEMA, reviewTargetProblem } from "../src/synth/review-file.ts";
import { symbolForm, symbolShingles } from "../src/synth/similarity.ts";

const dedupe = (texts: string[]) => removeNearDuplicates(texts.map((text, i) => ({ id: `t${i}`, text })), 0.8);

describe("symbolShingles and symbolForm", () => {
  it("makes character 3-grams by code point, ignoring case and white space", () => {
    expect(symbolShingles("a b?C")).toEqual(new Set(["ab?", "b?c"]));
    expect(symbolShingles("\u{1F389}\u{1F389}\u{1F389}\u{1F389}")).toEqual(new Set(["\u{1F389}\u{1F389}\u{1F389}"]));
  });

  it("gives one shingle for a short text and an empty set for a blank one", () => {
    expect(symbolShingles("-")).toEqual(new Set(["-"]));
    expect(symbolShingles("?!")).toEqual(new Set(["?!"]));
    expect(symbolShingles(" \n\t")).toEqual(new Set());
    expect(symbolForm(" ? ? ")).toBe("??");
  });

  it("rejects a size below 1", () => {
    expect(() => symbolShingles("abc", 0)).toThrow(RangeError);
  });
});

describe("dedupe of texts with no words", () => {
  it("keeps different symbol-only inputs apart", () => {
    const r = dedupe(["\u{1F389}\u{1F389}\u{1F389}", "???", "-"]);
    expect(r.kept).toEqual(["t0", "t1", "t2"]);
    expect(r.removed).toEqual([]);
  });

  it("removes an identical symbol-only input, ignoring case and spacing, as the same words", () => {
    expect(dedupe(["???", "? ? ?"]).removed).toEqual([{ id: "t1", similarTo: "t0", similarity: 1, reason: "same words" }]);
    expect(dedupe(["-", "-"]).kept).toEqual(["t0"]);
  });

  it("treats two blank inputs as the same and a blank input as different from a symbol input", () => {
    expect(dedupe(["", "  "]).kept).toEqual(["t0"]);
    expect(dedupe(["", "???"]).kept).toEqual(["t0", "t1"]);
  });

  it("does not match a symbol-only input with an input that has words", () => {
    expect(dedupe(["???", "what is this"]).kept).toEqual(["t0", "t1"]);
  });

  it("still removes near-duplicate symbol runs", () => {
    expect(dedupe(["?!?!?!?!?!", "?!?!?!?!?!?"]).removed).toHaveLength(1);
  });
});

describe("synth --force and files of cases", () => {
  const dir = mkdtempSync(join(tmpdir(), "ms-force-"));
  const write = (name: string, text: string): string => {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  };

  it("refuses a YAML list of cases with id and input", async () => {
    const path = write("list.yml", "- id: a\n  input: hi\n  assert: []\n- id: b\n  input: yo\n");
    expect(await reviewTargetProblem(path, true)).toContain("looks like a file of test cases");
  });

  it("refuses a YAML list whose items have id and assert only", async () => {
    expect(await reviewTargetProblem(write("assert.yml", "- id: a\n  assert:\n    - type: contains\n"), true)).toContain("test cases");
  });

  it("replaces other YAML lists", async () => {
    expect(await reviewTargetProblem(write("empty.yml", "[]\n"), true)).toBeUndefined();
    expect(await reviewTargetProblem(write("strings.yml", "- a\n- b\n"), true)).toBeUndefined();
    expect(await reviewTargetProblem(write("noid.yml", "- input: hi\n"), true)).toBeUndefined();
    expect(await reviewTargetProblem(write("noinput.yml", "- id: a\n  note: x\n"), true)).toBeUndefined();
  });

  it("refuses a JSONL file whose first parsable line is a case, even after junk or blank lines", async () => {
    expect(await reviewTargetProblem(write("cases.jsonl", '{"id":"a","input":"hi"}\n{"id":"b","input":"yo"}\n'), true)).toContain("test cases");
    expect(await reviewTargetProblem(write("junk.jsonl", '\nnot json\n{"id":"a","assert":[]}\n'), true)).toContain("test cases");
    expect(await reviewTargetProblem(write("UPPER.JSONL"  , '{"id":"a","input":"x"}\n'), true)).toContain("test cases");
  });

  it("replaces a JSONL file that is not cases, and a case-shaped file with another extension", async () => {
    expect(await reviewTargetProblem(write("labels.jsonl", '{"id":"a","label":"fail"}\n'), true)).toBeUndefined();
    expect(await reviewTargetProblem(write("empty.jsonl", ""), true)).toBeUndefined();
    expect(await reviewTargetProblem(write("cases.txt", '{"id":"a","input":"hi"}\n'), true)).toBeUndefined();
  });

  it("does not look at the files without --force, which already refuses any existing file", async () => {
    expect(await reviewTargetProblem(write("exists.yml", "x: 1\n"), false)).toContain("already exists");
  });

  it("still replaces an earlier review file and refuses a suite", async () => {
    expect(await reviewTargetProblem(write("review.yml", `schema: ${REVIEW_SCHEMA}\ncases: []\n`), true)).toBeUndefined();
    expect(await reviewTargetProblem(write("suite.yml", "cases:\n  - id: a\n    input: x\n"), true)).toContain("looks like a markscheme suite");
  });
});
