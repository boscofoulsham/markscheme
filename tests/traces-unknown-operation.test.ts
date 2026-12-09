// OTel spans with gen_ai.tool.name and a gen_ai.operation.name markscheme does not know count as tool calls, with a
// trace problem naming the operation, so tool-not-called cannot pass on them silently. Known operation names match in
// any letter case.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { runSuite } from "../src/runner.ts";
import { parseTraceText } from "../src/traces/index.ts";
import { UNNAMED_TOOL } from "../src/traces/json.ts";
import { kindForOperation, spanFromRecord } from "../src/traces/otel.ts";
import type { AssertionType, SuiteConfig } from "../src/types.ts";

const note = (operation: string, tool = "cancel_booking") =>
  `span has gen_ai.tool.name "${tool}" but gen_ai.operation.name "${operation}", which is not a known operation, so it was counted as a call to that tool`;

const attrs = (operation: string | undefined, tool: string | undefined): Record<string, unknown> => ({
  ...(operation === undefined ? {} : { "gen_ai.operation.name": operation }),
  ...(tool === undefined ? {} : { "gen_ai.tool.name": tool }),
});

const flat = (spanId: string, operation: string | undefined, tool: string | undefined) => JSON.stringify({ trace_id: "t", span_id: spanId, name: "step", attributes: attrs(operation, tool) });

const UNKNOWN = ["tool_call", "function_call", "executeTool", "execute-tool", "tool"];

describe("spanFromRecord: unknown operation name with a tool name", () => {
  for (const operation of UNKNOWN) {
    it(`counts "${operation}" plus gen_ai.tool.name as a tool call, with a problem naming the operation`, () => {
      const problems: string[] = [];
      const { span } = spanFromRecord({ span_id: "s", name: "step", attributes: { ...attrs(operation, "cancel_booking"), "gen_ai.tool.call.arguments": '{"id":7}' } }, "t", "f", problems);
      expect(span).toMatchObject({ kind: "tool", name: "step", tool: { name: "cancel_booking", args: { id: 7 } } });
      expect(problems).toEqual([note(operation)]);
    });
  }

  it("leaves an unknown operation with no tool name out of the calls, with a problem naming the operation", () => {
    for (const operation of UNKNOWN) {
      const problems: string[] = [];
      expect(spanFromRecord({ attributes: attrs(operation, undefined) }, "t", "f", problems).span.kind).toBe("other");
      expect(problems).toEqual([`span has gen_ai.operation.name "${operation}", which is not a known operation, so it was not counted as an LLM or tool call`]);
    }
  });

  it("counts an unknown operation with an empty tool name as a call to an unnamed tool, with problems", () => {
    for (const operation of UNKNOWN) {
      const problems: string[] = [];
      const { span } = spanFromRecord({ attributes: attrs(operation, "") }, "t", "f", problems);
      expect(span).toMatchObject({ kind: "tool", tool: { name: UNNAMED_TOOL } });
      expect(problems).toHaveLength(2);
      expect(problems[0]).toContain(`gen_ai.operation.name "${operation}", which is not a known operation`);
      expect(problems[1]).toContain('tool call "f" has no readable tool name');
    }
  });

  it("keeps the kind of a known operation that is not a tool call, even with a tool name, with a problem for the clash", () => {
    const problems: string[] = [];
    expect(spanFromRecord({ attributes: attrs("chat", "cancel_booking") }, "t", "f", problems).span.kind).toBe("llm");
    expect(spanFromRecord({ attributes: attrs("retrieval", "cancel_booking") }, "t", "f", problems).span.kind).toBe("other");
    expect(spanFromRecord({ attributes: attrs("invoke_agent", "cancel_booking") }, "t", "f", problems).span.kind).toBe("agent");
    expect(problems).toEqual(["chat", "retrieval", "invoke_agent"].map((op) => `span has gen_ai.operation.name "${op}" but gen_ai.tool.name "cancel_booking" marks a tool call, so it was not counted as one`));
  });

  it("quotes at most 100 characters of a long operation name or tool name", () => {
    const problems: string[] = [];
    spanFromRecord({ attributes: attrs("o".repeat(5000), "n".repeat(5000)) }, "t", "f", problems);
    expect(problems).toHaveLength(1);
    const message = problems[0] ?? "";
    expect(message).not.toContain("o".repeat(101));
    expect(message).not.toContain("n".repeat(101));
    expect(message.match(/\.\.\.\[truncated\]/g)).toHaveLength(2);
    expect(message.length).toBeLessThan(400);
  });
});

describe("known operation names match in any letter case", () => {
  it("kindForOperation ignores case for the semconv names only", () => {
    const table: Array<[string, string]> = [
      ["CHAT", "llm"],
      ["Text_Completion", "llm"],
      ["EXECUTE_TOOL", "tool"],
      ["Execute_Tool", "tool"],
      ["Invoke_Agent", "agent"],
      ["EMBEDDINGS", "other"],
      ["TOSTRING", "other"],
      ["tool_call", "other"],
    ];
    for (const [operation, kind] of table) expect(kindForOperation(operation), operation).toBe(kind);
  });

  for (const operation of ["EXECUTE_TOOL", "Execute_Tool"]) {
    it(`reads "${operation}" plus a tool name as a tool call with no problem`, () => {
      const r = parseTraceText(flat("s", operation, "cancel_booking"), "t.jsonl");
      expect(r.traces[0]?.spans[0]).toMatchObject({ kind: "tool", tool: { name: "cancel_booking" } });
      expect(r.errors).toEqual([]);
    });
  }

  it("counts a 'CHAT' span as an LLM call, so budgets see it", async () => {
    const traces = parseTraceText([flat("a", "CHAT", undefined), flat("b", "Chat", undefined)].join("\n"), "t.jsonl").traces;
    const v = await evaluateTrajectory({ type: "step-budget", value: 1 }, { caseId: "c", index: 0, output: "", exitCode: 0, traces });
    expect(v.status).toBe("fail");
  });
});

describe("parseTraceText reports the unknown operation with its place in the file", () => {
  it("in a flat JSONL line", () => {
    const r = parseTraceText(flat("s", "tool_call", "cancel_booking"), "t.jsonl");
    expect(r.errors).toEqual([`t.jsonl:1: ${note("tool_call")}`]);
  });

  it("in an OTLP/JSON envelope with attributes as key-value pairs", () => {
    const pairs = [
      { key: "gen_ai.operation.name", value: { stringValue: "tool_call" } },
      { key: "gen_ai.tool.name", value: { stringValue: "cancel_booking" } },
    ];
    const doc = { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "e", spanId: "s", name: "step", attributes: pairs }] }] }] };
    const r = parseTraceText(JSON.stringify(doc), "doc.json");
    expect(r.traces[0]?.spans[0]).toMatchObject({ kind: "tool", tool: { name: "cancel_booking" } });
    expect(r.errors).toEqual([`doc.json:1: resourceSpans[0].scopeSpans[0].spans[0]: ${note("tool_call")}`]);
  });
});

describe("trajectory checks on a span with an unknown operation", () => {
  const check = (operation: string, type: AssertionType, value: unknown) => {
    const r = parseTraceText(flat("s", operation, "cancel_booking"), "t.jsonl");
    return evaluateTrajectory({ type, value }, { caseId: "c", index: 0, output: "", exitCode: 0, traces: r.traces, traceErrors: r.errors });
  };

  for (const operation of UNKNOWN) {
    it(`"${operation}": tool-not-called fails when the banned tool is seen, with the operation in a warning`, async () => {
      const v = await check(operation, "tool-not-called", "cancel_*");
      expect(v.status).toBe("fail");
      expect(v.message).toContain(`(warning: some trace lines could not be read: t.jsonl:1: ${note(operation)})`);
    });

    it(`"${operation}": tool-called passes, with the operation in a warning`, async () => {
      const v = await check(operation, "tool-called", "cancel_booking");
      expect(v.status).toBe("pass");
      expect(v.message).toContain(`warning: some trace lines could not be read: t.jsonl:1: ${note(operation)}`);
    });
  }

  it("an absence check on another tool cannot pass: it is an error (fail closed)", async () => {
    const v = await check("tool_call", "tool-not-called", "delete_*");
    expect(v.status).toBe("error");
    expect(v.message).toContain(note("tool_call"));
  });

  it("reviewer repro through the runner: tool-not-called cancel_* fails the suite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-unknown-op-"));
    const chat = flat("a", "chat", undefined);
    writeFileSync(join(dir, "t.jsonl"), `${chat}\n${flat("b", "EXECUTE-TOOL", "cancel_booking")}\n`);
    const config: SuiteConfig = { version: 1, name: "r", threshold: 1, cases: [{ id: "c", input: "", output: "x", traces: ["t.jsonl"], assert: [{ type: "tool-not-called", value: "cancel_*" }] }] };
    const result = await runSuite(config, { cwd: dir });
    const verdict = result.cases[0]?.checks[0];
    expect(verdict?.status).toBe("fail");
    expect(verdict?.message).toContain(`t.jsonl:2: ${note("EXECUTE-TOOL")}`);
    expect(result.passed).toBe(false);
  });
});
