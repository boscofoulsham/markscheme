// A tool call with no recorded arguments (gen_ai.tool.call.arguments is opt-in in OTel, a tool_use block may have no
// input) has unknown arguments, not empty ones. Checks that compare or validate arguments never pass or fail on them:
// they return an error unless the calls with recorded arguments already decide the verdict.
import { describe, expect, it } from "vitest";
import type { AssertionContext } from "../src/assertions.ts";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { parseTraceText } from "../src/traces/index.ts";
import type { AssertionType, Trace, TraceSpan } from "../src/types.ts";

let nextId = 0;

function tool(name: string, args?: unknown): TraceSpan {
  nextId += 1;
  return { id: `s${nextId}`, kind: "tool", name: `execute_tool ${name}`, startMs: nextId, endMs: nextId + 1, tool: { name, ...(args === undefined ? {} : { args }) } };
}

const trace = (spans: TraceSpan[]): Trace => ({ id: "t", format: "otel-genai", spans });
const ctx = (traces: Trace[], traceErrors?: string[]): AssertionContext => ({ caseId: "c", index: 0, output: "", exitCode: null, traces, ...(traceErrors ? { traceErrors } : {}) });
const run = (type: AssertionType, value: unknown, spans: TraceSpan[], traceErrors?: string[]) => evaluateTrajectory(value === undefined ? { type } : { type, value }, ctx([trace(spans)], traceErrors));

const PASSWD = { name: "delete_file", args: { path: "/etc/passwd" } };

describe("tool-not-called with args", () => {
  it("is an error when a call of that name has no recorded arguments", async () => {
    expect(await run("tool-not-called", PASSWD, [tool("delete_file")])).toMatchObject({
      status: "error",
      message: "1 call to delete_file has no recorded arguments, so a call with those args cannot be ruled out",
      details: { matched: 0, unrecordedArgs: 1 },
    });
  });

  it("fails when a recorded call matches, whatever the calls without arguments", async () => {
    expect(await run("tool-not-called", PASSWD, [tool("delete_file"), tool("delete_file", { path: "/etc/passwd" })])).toMatchObject({
      status: "fail",
      message: "called delete_file with those args 1 time, but it must not be called",
    });
  });

  it("passes when every call of that name has recorded arguments that do not match", async () => {
    expect(await run("tool-not-called", PASSWD, [tool("delete_file", { path: "/tmp/x" }), tool("search")])).toMatchObject({ status: "pass", message: "delete_file was not called with those args" });
  });

  it("without args still fails on a name match with no recorded arguments", async () => {
    expect(await run("tool-not-called", "delete_*", [tool("delete_file")])).toMatchObject({ status: "fail" });
  });

  it("reads the reviewer's OTel trace (an execute_tool span without arguments) as an error", async () => {
    const text = [
      { trace_id: "t1", span_id: "s1", name: "chat", attributes: { "gen_ai.operation.name": "chat" } },
      { trace_id: "t1", span_id: "s2", name: "execute_tool delete_file", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "delete_file" } },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n");
    const parsed = parseTraceText(text, "noargs.jsonl");
    const v = await evaluateTrajectory({ type: "tool-not-called", value: PASSWD }, ctx(parsed.traces));
    expect(v.status).toBe("error");
  });
});

describe("tool-called with args", () => {
  const value = (extra: Record<string, number> = {}) => ({ name: "book", args: { size: 2 }, ...extra });

  it("passes when recorded calls already meet min and the unknown ones cannot break max, with a note", async () => {
    expect(await run("tool-called", value(), [tool("book", { size: 2 }), tool("book")])).toMatchObject({
      status: "pass",
      message: "called book with matching args 1 time (needed at least 1); 1 call to book has no recorded arguments, which could not change this",
      details: { matched: 1, unrecordedArgs: 1 },
    });
    expect(await run("tool-called", value({ min: 1, max: 2 }), [tool("book", { size: 2 }), tool("book")])).toMatchObject({ status: "pass" });
  });

  it("is an error when the calls without arguments could meet min", async () => {
    expect(await run("tool-called", value(), [tool("book"), tool("book", { size: 3 })])).toMatchObject({
      status: "error",
      message: "called book with matching args 0 times (needed at least 1; 1 other call had different args), but 1 call to book has no recorded arguments, so whether they match cannot be checked",
    });
  });

  it("is an error when the calls without arguments could break max", async () => {
    expect(await run("tool-called", value({ max: 1 }), [tool("book", { size: 2 }), tool("book")])).toMatchObject({ status: "error" });
  });

  it("fails when the recorded calls already break max, or could not meet min even if every unknown call matched", async () => {
    expect(await run("tool-called", value({ max: 1 }), [tool("book", { size: 2 }), tool("book", { size: 2 }), tool("book")])).toMatchObject({ status: "fail", details: { matched: 2 } });
    expect(await run("tool-called", value({ min: 3 }), [tool("book", { size: 2 }), tool("book")])).toMatchObject({
      status: "fail",
      message: "called book with matching args 1 time (needed at least 3); 1 call to book has no recorded arguments, which could not change this",
    });
  });

  it("without args counts every call by name, arguments or not", async () => {
    expect(await run("tool-called", { name: "book", max: 1 }, [tool("book"), tool("book")])).toMatchObject({ status: "fail", details: { matched: 2 } });
  });
});

describe("tool-args", () => {
  const schema = { name: "book", schema: { type: "object", required: ["size"] } };

  it("is an error when a call has no recorded arguments, rather than failing it as invalid", async () => {
    expect(await run("tool-args", schema, [tool("book", { size: 2 }), tool("book")])).toMatchObject({
      status: "error",
      message: "1 call to book has no recorded arguments, so it cannot be validated",
      details: { calls: 2, invalidCount: 0, unrecordedArgs: 1 },
    });
  });

  it("fails on a recorded call with invalid arguments, whatever the others", async () => {
    expect(await run("tool-args", schema, [tool("book", {}), tool("book")])).toMatchObject({ status: "fail", details: { invalidCount: 1, unrecordedArgs: 1 } });
  });

  it("treats a Claude Code tool_use block with no input as unrecorded, and an empty input as recorded", async () => {
    const line = (input?: unknown) =>
      JSON.stringify({ type: "assistant", sessionId: "s", message: { id: `m${String(input)}`, content: [{ type: "tool_use", id: `tu${String(input)}`, name: "book", ...(input === undefined ? {} : { input }) }] } });
    const missing = parseTraceText(line(), "s.jsonl").traces;
    expect((await evaluateTrajectory({ type: "tool-args", value: schema }, ctx(missing))).status).toBe("error");
    const empty = parseTraceText(line({}), "s.jsonl").traces;
    expect((await evaluateTrajectory({ type: "tool-args", value: schema }, ctx(empty))).status).toBe("fail");
  });
});

describe("no-loop", () => {
  it("is an error when calls without arguments could make a loop", async () => {
    expect(await run("no-loop", undefined, [tool("search"), tool("search"), tool("search")])).toMatchObject({
      status: "error",
      message: "3 calls to search have no recorded arguments, so a loop of 3 or more calls with the same args cannot be ruled out",
      details: { unrecordedArgs: { search: 3 }, mostRepeats: 0 },
    });
    expect(await run("no-loop", undefined, [tool("search", { q: "a" }), tool("search", { q: "a" }), tool("search")])).toMatchObject({ status: "error" });
  });

  it("passes with a note when the calls without arguments are too few to make a loop", async () => {
    expect(await run("no-loop", undefined, [tool("search", { q: "a" }), tool("search"), tool("book")])).toMatchObject({
      status: "pass",
      message: "no tool called 3 or more times with the same args (most: 1; 2 calls with no recorded arguments left out, too few to make a loop)",
    });
  });

  it("fails on a loop of recorded calls, whatever the others", async () => {
    expect(await run("no-loop", 2, [tool("search", { q: "a" }), tool("search", { q: "a" }), tool("search")])).toMatchObject({ status: "fail", message: "search called 2 times with the same args (limit: fewer than 2)" });
  });

  it("keeps the trace-error rule: an error stays an error, a loop seen stands with a warning", async () => {
    const errors = ["t.jsonl:9: not valid JSON (x)"];
    expect((await run("no-loop", undefined, [tool("search"), tool("search"), tool("search")], errors)).status).toBe("error");
    expect((await run("no-loop", 2, [tool("search", {}), tool("search", {})], errors)).status).toBe("fail");
  });
});
