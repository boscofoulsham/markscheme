// The OTel Python SDK's span JSON: ReadableSpan.to_json() writes the ids under `context` and the parent as parent_id,
// each as "0x" and hex, ISO 8601 start_time and end_time (ns_to_iso_str, "%Y-%m-%dT%H:%M:%S.%fZ") and
// status.status_code. ConsoleSpanExporter writes to_json() with an indent of 4, so each span spans several lines.
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { parseTraceText } from "../src/traces/index.ts";
import { isFlatSpan, spanFromRecord } from "../src/traces/otel.ts";

const TRACE = "0x5b8aa5a2d2c872e8321cf37308d69df2";

function pySpan(name: string, spanId: string, parentId: string | null, attributes: Record<string, unknown>, status: Record<string, unknown> = { status_code: "UNSET" }) {
  return {
    name,
    context: { trace_id: TRACE, span_id: spanId, trace_state: "[]" },
    kind: "SpanKind.CLIENT",
    parent_id: parentId,
    start_time: "2026-12-01T10:00:00.250000Z",
    end_time: "2026-12-01T10:00:01.500000Z",
    status,
    attributes,
    events: [],
    links: [],
    resource: { attributes: { "service.name": "agent" }, schema_url: "" },
  };
}

const CHAT = pySpan("chat gpt-4o", "0x051581bf3cb55c13", null, { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4o", "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 2 });
const TOOL = pySpan("execute_tool search", "0x051581bf3cb55c14", "0x051581bf3cb55c13", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "search", "gen_ai.tool.call.arguments": '{"q":"a {b} \\"c\\""}' }, { status_code: "ERROR", description: "timed out" });

describe("the Python SDK's span.to_json() shape", () => {
  it("is recognised as a flat span by its context ids", () => {
    expect(isFlatSpan(CHAT)).toBe(true);
    expect(isFlatSpan({ context: { span_id: "0x1" } })).toBe(true);
    expect(isFlatSpan({ context: { trace_state: "[]" } })).toBe(false);
    expect(isFlatSpan({ context: "x" })).toBe(false);
  });

  it("reads ids without the 0x prefix, the parent, ISO times and an ERROR status", () => {
    const parsed = spanFromRecord(TOOL, "f", "f:1");
    expect(parsed.traceId).toBe("5b8aa5a2d2c872e8321cf37308d69df2");
    expect(parsed.idFromSource).toBe(true);
    expect(parsed.span).toMatchObject({ id: "051581bf3cb55c14", parentId: "051581bf3cb55c13", kind: "tool", startMs: Date.UTC(2026, 11, 1, 10, 0, 0, 250), endMs: Date.UTC(2026, 11, 1, 10, 0, 1, 500), error: "timed out" });
    expect(parsed.span.tool).toMatchObject({ name: "search", args: { q: 'a {b} "c"' } });
  });

  it("keeps an id that is not 0x and hex as it is, and reads a status with no description as an error", () => {
    const parsed = spanFromRecord(pySpan("chat m", "abc", "0xZZ", { "gen_ai.operation.name": "chat" }, { status_code: "ERROR" }), "f", "f:1");
    expect(parsed.span).toMatchObject({ id: "abc", parentId: "0xZZ", error: "error" });
    expect(spanFromRecord(pySpan("chat m", "0x1", null, {}, { status_code: "OK" }), "f", "f:1").span.error).toBeUndefined();
  });

  it("reads the reviewer's one-line file (to_json with no indent)", async () => {
    const r = parseTraceText(JSON.stringify(CHAT), "py.jsonl");
    expect(r.errors).toEqual([]);
    expect(r.traces[0]?.spans[0]).toMatchObject({ kind: "llm", inputTokens: 10, outputTokens: 2 });
    const v = await evaluateTrajectory({ type: "token-budget", value: 100 }, { caseId: "c", index: 0, output: "", exitCode: 0, traces: r.traces, traceErrors: r.errors });
    expect(v.status).toBe("pass");
  });

  it("reads ConsoleSpanExporter output: spans indented over several lines, one after another", async () => {
    const text = `${JSON.stringify(CHAT, null, 4)}\n${JSON.stringify(TOOL, null, 4)}\n`;
    const r = parseTraceText(text, "console.txt.json");
    expect(r.errors).toEqual([]);
    expect(r.traces).toHaveLength(1);
    expect(r.traces[0]?.spans.map((s) => s.kind)).toEqual(["llm", "tool"]);
    const v = await evaluateTrajectory({ type: "no-error-unhandled" }, { caseId: "c", index: 0, output: "", exitCode: 0, traces: r.traces, traceErrors: r.errors });
    expect(v).toMatchObject({ status: "fail", message: "search failed (timed out) and the trace ends there" });
  });

  it("gives problems the line each indented span starts on", () => {
    const bad = pySpan("chat m", "0x2", null, { "gen_ai.operation.name": "chat", "gen_ai.usage.input_tokens": -1 });
    const first = JSON.stringify(CHAT, null, 4);
    const r = parseTraceText(`\n${first}\n\n${JSON.stringify(bad, null, 4)}`, "c.json");
    const startLine = first.split("\n").length + 3;
    expect(r.errors).toEqual([`c.json:${startLine}: gen_ai.usage.input_tokens is not a whole number from 0 to 9007199254740991 (got -1), so it was ignored`]);
  });

  it("still reports a broken stream line by line, and never crashes", () => {
    const text = `${JSON.stringify(CHAT, null, 4)}\n${JSON.stringify(TOOL, null, 4).slice(0, -2)}`;
    const r = parseTraceText(text, "c.json");
    expect(r.traces).toEqual([]);
    expect(r.errors[0]).toMatch(/^c\.json:1: not valid JSON/);
    for (const junk of ["{\n}\nx", "{\n] }", "{\n\"a\": 1\n}\n[1]", '{\n"a": "\\"}\n']) expect(() => parseTraceText(junk, "j.json")).not.toThrow();
    expect(parseTraceText("{\n] }", "j.json").errors[0]).toMatch(/not valid JSON/);
  });
});
