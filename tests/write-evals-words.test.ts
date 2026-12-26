// The max-words and min-words checks, which write-evals offers so that nobody writes a word-counting pattern.
import { describe, expect, it } from "vitest";
import { evaluateAssertion } from "../src/assertions.ts";
import { parseSuite } from "../src/config.ts";

const run = async (type: "max-words" | "min-words", value: number, output: string, cut?: number) =>
  (await evaluateAssertion({ type, value }, { caseId: "c", index: 0, output, exitCode: 0, ...(cut ? { outputCutAtBytes: cut } : {}) })).status;

describe("max-words and min-words", () => {
  it("counts words separated by white space", async () => {
    expect(await run("max-words", 3, "  one two\n three  ")).toBe("pass");
    expect(await run("max-words", 3, "one two three four")).toBe("fail");
    expect(await run("min-words", 2, "one two")).toBe("pass");
    expect(await run("min-words", 1, "   ")).toBe("fail");
  });
  it("keeps only the verdicts a cut output cannot change", async () => {
    expect(await run("max-words", 1, "one two", 7)).toBe("fail");
    expect(await run("max-words", 5, "one two", 7)).toBe("error");
    expect(await run("min-words", 1, "one two", 7)).toBe("pass");
    expect(await run("min-words", 5, "one two", 7)).toBe("error");
  });
  it("loads from a suite and needs a whole number", () => {
    const suite = (v: string) => `cases:\n  - id: a\n    output: x\n    assert:\n      - type: max-words\n        value: ${v}\n`;
    expect(parseSuite(suite("120"), "/tmp").cases[0]!.assert[0]).toMatchObject({ type: "max-words", value: 120 });
    expect(() => parseSuite(suite('"many"'), "/tmp")).toThrow(/whole number/);
  });
});
