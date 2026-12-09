// An agent that prints more than the output cap must not pass checks that depend on what it printed after the cut:
// "a check that did not run is never a pass".

import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateAssertion, looksPastMatch, type AssertionContext } from "../src/assertions.ts";
import { MAX_OUTPUT_BYTES, runCommand, runSuite } from "../src/runner.ts";
import type { Assertion, Judge, SuiteConfig } from "../src/types.ts";

const FIXTURES = resolve(import.meta.dirname, "fixtures/engine");
const node = (script: string) => `node -e "${script}"`;
const run = (command: string, maxOutputBytes?: number) =>
  runCommand(command, { cwd: FIXTURES, input: "", env: process.env, timeoutMs: 20_000, ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }) });

describe("runCommand output cap", () => {
  it("keeps exactly the first maxOutputBytes bytes of stdout and says it was cut", async () => {
    const r = await run(node("for (let i = 0; i < 5; i++) process.stdout.write('abcd'.repeat(100))"), 1000);
    expect(r.stdout).toBe("abcd".repeat(250));
    expect(r).toMatchObject({ stdoutTruncated: true, stderrTruncated: false, exitCode: 0 });
  });

  it("does not flag output of exactly the cap", async () => {
    const r = await run(node("process.stdout.write('x'.repeat(1000))"), 1000);
    expect(r.stdout).toHaveLength(1000);
    expect(r.stdoutTruncated).toBe(false);
  });

  it("flags stderr separately", async () => {
    const r = await run(node("process.stderr.write('e'.repeat(2000)); process.stdout.write('ok')"), 1000);
    expect(r).toMatchObject({ stdout: "ok", stdoutTruncated: false, stderrTruncated: true });
    expect(r.stderr).toHaveLength(1000);
  });

  it("uses the 10 MB default", () => {
    expect(MAX_OUTPUT_BYTES).toBe(10 * 1024 * 1024);
  });
});

describe("runSuite with an agent that prints past the 10 MB cap", () => {
  const padding = 11 * 1024 * 1024;
  const leaky = node(`process.stdout.write('x'.repeat(${padding})); process.stdout.write('SECRET-LEAK')`);
  const suite = (command: string, assert: Assertion[], repeat?: number): SuiteConfig => ({
    version: 1,
    name: "cap",
    threshold: 1,
    run: { command },
    cases: [{ id: "c", input: "", assert, ...(repeat === undefined ? {} : { repeat }) }],
  });

  it("does not pass not-contains or not-regex for text printed after the cut", async () => {
    const assert: Assertion[] = [
      { type: "not-contains", value: "SECRET-LEAK" },
      { type: "not-regex", value: "SECRET-LEAK" },
      { type: "contains", value: "xxx" },
      { type: "exit-code" },
    ];
    const r = await runSuite(suite(leaky, assert), { cwd: FIXTURES });
    const c = r.cases[0]!;
    expect(c.outputTruncated).toBe(true);
    expect(c.output).toHaveLength(MAX_OUTPUT_BYTES);
    expect(c.checks.map((k) => [k.status, k.message])).toEqual([
      ["error", 'output was cut at 10 MB, so the absence of "SECRET-LEAK" cannot be checked'],
      ["error", "output was cut at 10 MB, so the absence of a match for SECRET-LEAK cannot be checked"],
      ["pass", 'contains "xxx" (in the first 10 MB; the rest was cut)'],
      ["pass", "exit code 0"],
    ]);
    expect(r.passed).toBe(false);
  });

  it("flags each attempt of a repeated case", async () => {
    const r = await runSuite(suite(leaky, [{ type: "not-contains", value: "SECRET-LEAK" }], 2), { cwd: FIXTURES });
    const c = r.cases[0]!;
    expect(c.outputTruncated).toBe(true);
    expect(c.attempts?.map((a) => [a.outputTruncated, a.passed])).toEqual([
      [true, false],
      [true, false],
    ]);
  });

  it("leaves results under the cap as they were, with no flag", async () => {
    const r = await runSuite(suite(node("process.stdout.write('fine')"), [{ type: "not-contains", value: "SECRET-LEAK" }], 2), { cwd: FIXTURES });
    const c = r.cases[0]!;
    expect(c).not.toHaveProperty("outputTruncated");
    expect(c.attempts?.every((a) => !("outputTruncated" in a))).toBe(true);
    expect(c.checks.every((k) => k.status === "pass" && !k.message.includes("cut"))).toBe(true);
  });
});

describe("evaluateAssertion on an output cut at the cap", () => {
  const CUT = 10 * 1024 * 1024;
  const ctx = (output: string, extra: Partial<AssertionContext> = {}): AssertionContext => ({ caseId: "c", index: 0, output, exitCode: 0, outputCutAtBytes: CUT, ...extra });
  const evaluate = async (a: Assertion, output: string, extra: Partial<AssertionContext> = {}) => {
    const r = await evaluateAssertion(a, ctx(output, extra));
    return [r.status, r.message];
  };

  it("keeps a pass that the missing part cannot undo and errors otherwise (contains, icontains, regex, min-length)", async () => {
    expect(await evaluate({ type: "contains", value: "ok" }, "all ok")).toEqual(["pass", 'contains "ok" (in the first 10 MB; the rest was cut)']);
    expect(await evaluate({ type: "contains", value: "done" }, "all ok")).toEqual(["error", 'output was cut at 10 MB, so whether the rest contains "done" cannot be checked']);
    expect(await evaluate({ type: "icontains", value: "OK" }, "all ok")).toEqual(["pass", 'contains "OK" (any case) (in the first 10 MB; the rest was cut)']);
    expect((await evaluate({ type: "icontains", value: "done" }, "all ok"))[0]).toBe("error");
    expect(await evaluate({ type: "regex", value: "o+k" }, "all ok")).toEqual(["pass", "matches o+k (in the first 10 MB; the rest was cut)"]);
    expect(await evaluate({ type: "regex", value: "done" }, "all ok")).toEqual(["error", "output was cut at 10 MB, so whether the rest matches done cannot be checked"]);
    expect((await evaluate({ type: "min-length", value: 3 }, "all ok"))[0]).toBe("pass");
    expect(await evaluate({ type: "min-length", value: 30 }, "all ok")).toEqual(["error", "output was cut at 10 MB, so its full length cannot be checked"]);
  });

  it("keeps a fail that the missing part cannot undo and errors otherwise (not-contains, not-regex, max-length)", async () => {
    expect(await evaluate({ type: "not-contains", value: "SECRET" }, "a SECRET here")).toEqual(["fail", 'contains "SECRET" (in the first 10 MB; the rest was cut)']);
    expect(await evaluate({ type: "not-contains", value: "SECRET" }, "clean")).toEqual(["error", 'output was cut at 10 MB, so the absence of "SECRET" cannot be checked']);
    expect((await evaluate({ type: "not-regex", value: "SEC+RET" }, "a SECRET here"))[0]).toBe("fail");
    expect(await evaluate({ type: "not-regex", value: "SEC+RET" }, "clean")).toEqual(["error", "output was cut at 10 MB, so the absence of a match for SEC+RET cannot be checked"]);
    expect((await evaluate({ type: "max-length", value: 3 }, "too long"))[0]).toBe("fail");
    expect(await evaluate({ type: "max-length", value: 30 }, "short")).toEqual(["error", "output was cut at 10 MB, so its full length cannot be checked"]);
  });

  it("errors for a pattern that looks past its match, whichever way it would go", async () => {
    const message = "output was cut at 10 MB and the pattern ok$ looks past its match (lookahead, \\b or $), so it cannot be checked";
    expect(await evaluate({ type: "regex", value: "ok$" }, "all ok")).toEqual(["error", message]);
    // A positive pattern that asserts absence must not pass on the part that was read.
    expect((await evaluate({ type: "regex", value: "/^(?![\\s\\S]*SECRET)/" }, "clean"))[0]).toBe("error");
    expect((await evaluate({ type: "not-regex", value: "SECRET\\b" }, "SECRET here"))[0]).toBe("error");
  });

  it("errors for checks that need the whole output, without running them", async () => {
    const judge: Judge = {
      id: "mock:never",
      available: () => true,
      judge: () => {
        throw new Error("the judge must not be asked about a cut output");
      },
    };
    const expected: Array<[Assertion, string]> = [
      [{ type: "no-em-dash" }, "the absence of em dashes"],
      [{ type: "british-english" }, "the absence of American spellings"],
      [{ type: "equals", value: "x" }, "equality with the expected value"],
      [{ type: "equals", value: { a: 1 } }, "equality with the expected value"],
      [{ type: "is-json" }, "whether it is valid JSON"],
      [{ type: "json-schema", value: { type: "object" } }, "the JSON schema"],
      [{ type: "retrieval", value: { expected: ["a"], k: 1, metrics: ["mrr"], min: { mrr: 1 } } }, "the retrieved results"],
      [{ type: "llm-rubric", value: "Is polite." }, "the rubric"],
    ];
    for (const [assertion, needs] of expected) {
      const r = await evaluateAssertion(assertion, ctx('{"a":1,"results":[{"id":"a"}]}', { judge }));
      expect([r.status, r.message], assertion.type).toEqual(["error", `output was cut at 10 MB, so ${needs} cannot be checked`]);
      expect(r.details, assertion.type).toBeUndefined();
    }
  });

  it("leaves checks that do not read the output alone, and still reports configuration errors", async () => {
    expect(await evaluate({ type: "exit-code" }, "")).toEqual(["pass", "exit code 0"]);
    const toolCalled: Assertion = { type: "tool-called", value: "search" };
    const whole = await evaluateAssertion(toolCalled, { caseId: "c", index: 0, output: "", exitCode: 0, traces: [] });
    expect(await evaluate(toolCalled, "", { traces: [] })).toEqual([whole.status, whole.message]);
    expect(await evaluate({ type: "regex", value: "(" }, "x")).toEqual(["error", expect.stringContaining("invalid regular expression")]);
    expect(await evaluate({ type: "not-contains", value: 3 }, "x")).toEqual(["error", '"not-contains" needs a string value']);
  });

  it("names the cap in bytes or KB when it is not a whole number of MB", async () => {
    expect((await evaluate({ type: "is-json" }, "{}", { outputCutAtBytes: 2048 }))[1]).toBe("output was cut at 2 KB, so whether it is valid JSON cannot be checked");
    expect((await evaluate({ type: "is-json" }, "{}", { outputCutAtBytes: 1000 }))[1]).toBe("output was cut at 1000 bytes, so whether it is valid JSON cannot be checked");
  });
});

describe("looksPastMatch", () => {
  it("is true for lookaheads, word boundaries and end anchors", () => {
    for (const p of ["a(?=b)", "a(?!b)", "\\bword", "x\\B", "end$", "/^x$/m", "\\$5"]) expect(looksPastMatch(p), p).toBe(true);
  });

  it("is false for patterns whose match is all they read", () => {
    for (const p of ["SECRET-LEAK", "^start", "(?<=a)b", "(?<!a)b", "[a-z]+\\d", "/abc/i"]) expect(looksPastMatch(p), p).toBe(false);
  });
});
