// OTel spans with gen_ai.tool.name but no gen_ai.operation.name count as tool calls, with a trace problem that names
// the guess, so a tool-not-called rule cannot pass on them silently. Tool names match case-sensitively.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { runSuite } from "../src/runner.ts";
import { parseTraceText } from "../src/traces/index.ts";
import { UNNAMED_TOOL } from "../src/traces/json.ts";
import { spanFromRecord } from "../src/traces/otel.ts";
import type { AssertionType, SuiteConfig, Trace } from "../src/types.ts";

const NOTE = 'span has gen_ai.tool.name "cancel_order" but no gen_ai.operation.name, so it was counted as a call to that tool';

const flat = (attributes: Record<string, unknown>, name = "cancel") => JSON.stringify({ trace_id: "t", span_id: "s1", name, attributes });

describe("spanFromRecord: gen_ai.tool.name without gen_ai.operation.name", () => {
  it("is a tool span named after gen_ai.tool.name, with a problem", () => {
    const problems: string[] = [];
    const { span } = spanFromRecord({ span_id: "s", name: "whatever", attributes: { "gen_ai.tool.name": "cancel_order", "gen_ai.tool.call.arguments": '{"id":7}' } }, "t", "f", problems);
    expect(span).toMatchObject({ kind: "tool", name: "whatever", tool: { name: "cancel_order", args: { id: 7 } } });
    expect(problems).toEqual([NOTE]);
  });

  it("keeps the kind of spans with an operation name, and leaves spans with no tool name as they were", () => {
    const problems: string[] = [];
    expect(spanFromRecord({ attributes: { "gen_ai.operation.name": "chat", "gen_ai.tool.name": "x" } }, "t", "f", problems).span.kind).toBe("llm");
    expect(spanFromRecord({ attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "x" } }, "t", "f", problems).span.kind).toBe("tool");
    expect(spanFromRecord({ attributes: { "gen_ai.operation.name": "embeddings", "gen_ai.tool.name": "x" } }, "t", "f", problems).span.kind).toBe("other");
    expect(spanFromRecord({ attributes: {} }, "t", "f", problems).span.kind).toBe("other");
    // A tool name on a span whose operation is not a tool call is a contradiction, so it is a problem.
    expect(problems).toEqual([
      'span has gen_ai.operation.name "chat" but gen_ai.tool.name "x" marks a tool call, so it was not counted as one',
      'span has gen_ai.operation.name "embeddings" but gen_ai.tool.name "x" marks a tool call, so it was not counted as one',
    ]);
  });

  it("counts an empty gen_ai.tool.name as a call to an unnamed tool, with problems", () => {
    const problems: string[] = [];
    const { span } = spanFromRecord({ span_id: "s9", attributes: { "gen_ai.tool.name": "" } }, "t", "f", problems);
    expect(span).toMatchObject({ kind: "tool", tool: { name: UNNAMED_TOOL } });
    expect(problems).toEqual([
      "span has a gen_ai.tool.name that cannot be read but no gen_ai.operation.name, so it was counted as a tool call",
      'tool call "s9" has no readable tool name (gen_ai.tool.name is "", and the span name is not "execute_tool <name>"), so it was counted as a call to an unnamed tool',
    ]);
  });

  it("shortens a long tool name in the problem", () => {
    const problems: string[] = [];
    spanFromRecord({ attributes: { "gen_ai.tool.name": "x".repeat(500) } }, "t", "f", problems);
    expect(problems[0]?.length).toBeLessThan(250);
    expect(problems[0]).toContain("...[truncated]");
  });
});

describe("parseTraceText reports the guess with its place in the file", () => {
  it("in a flat JSONL line", () => {
    const r = parseTraceText(flat({ "gen_ai.tool.name": "cancel_order" }), "t.jsonl");
    expect(r.traces[0]?.spans[0]).toMatchObject({ kind: "tool", tool: { name: "cancel_order" } });
    expect(r.errors).toEqual([`t.jsonl:1: ${NOTE}`]);
  });

  it("in an OTLP/JSON envelope with attributes as key-value pairs", () => {
    const span = { traceId: "e", spanId: "s", name: "cancel", attributes: [{ key: "gen_ai.tool.name", value: { stringValue: "cancel_order" } }] };
    const doc = { resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] };
    const r = parseTraceText(JSON.stringify(doc), "doc.json");
    expect(r.traces[0]?.spans[0]).toMatchObject({ kind: "tool", tool: { name: "cancel_order" } });
    expect(r.errors).toEqual([`doc.json:1: resourceSpans[0].scopeSpans[0].spans[0]: ${NOTE}`]);
  });
});

describe("trajectory checks on such a span", () => {
  it("reviewer repro: tool-not-called cancel_* fails, with the missing operation name in the message", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-no-op-"));
    const chat = JSON.stringify({ trace_id: "t", span_id: "a", name: "chat", attributes: { "gen_ai.operation.name": "chat" } });
    writeFileSync(join(dir, "t.jsonl"), `${chat}\n${flat({ "gen_ai.tool.name": "cancel_order" })}\n`);
    const config: SuiteConfig = { version: 1, name: "r", threshold: 1, cases: [{ id: "c", input: "", output: "x", traces: ["t.jsonl"], assert: [{ type: "tool-not-called", value: "cancel_*" }] }] };
    const result = await runSuite(config, { cwd: dir });
    const check = result.cases[0]?.checks[0];
    expect(check?.status).toBe("fail");
    expect(check?.message).toContain(`(warning: some trace lines could not be read: t.jsonl:2: ${NOTE})`);
    expect(result.passed).toBe(false);
  });
});

describe("tool names match case-sensitively", () => {
  const traces = (): Trace[] => parseTraceText(flat({ "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "cancel_order" }), "t.jsonl").traces;
  const check = (type: AssertionType, value: unknown) => evaluateTrajectory({ type, value }, { caseId: "c", index: 0, output: "", exitCode: 0, traces: traces() });

  it("an exact name or prefix in another case does not match", async () => {
    expect((await check("tool-called", "cancel_order")).status).toBe("pass");
    expect((await check("tool-called", "Cancel_Order")).status).toBe("fail");
    expect((await check("tool-not-called", "CANCEL_*")).status).toBe("pass");
    expect((await check("tool-not-called", "cancel_*")).status).toBe("fail");
  });
});
