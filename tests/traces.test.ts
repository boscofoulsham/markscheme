import { mkdirSync, mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalJson, nanosToMs, parseJson, truncateText } from "../src/traces/json.ts";
import { loadTraces, MAX_TRACE_FILE_BYTES, MAX_TRACE_LINE_BYTES, OTEL_SEMCONV_VERSION, parseTraceText } from "../src/traces/index.ts";
import { orderSpans } from "../src/traces/order.ts";
import { anyValue, kindForOperation } from "../src/traces/otel.ts";
import type { Trace, TraceSpan } from "../src/types.ts";

const EXAMPLES = join(import.meta.dirname, "..", "examples", "traces");

/** The frozen cross-repo contract line, exactly as other repos emit it. */
const CONTRACT_LINE = String.raw`{"name":"execute_tool","trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","span_id":"00f067aa0ba902b7","parent_span_id":"a3ce929d0e0e4736","start_time_unix_nano":1765270800000000000,"end_time_unix_nano":1765270801200000000,"attributes":{"gen_ai.operation.name":"execute_tool","gen_ai.provider.name":"anthropic","gen_ai.request.model":"claude-sonnet-5-5","gen_ai.tool.name":"memory_search","gen_ai.tool.call.arguments":"{\"query\":\"launch date\"}","gen_ai.tool.call.result":"{...}","gen_ai.usage.input_tokens":0,"gen_ai.usage.output_tokens":0,"error.type":null}}`;

function only<T>(items: readonly T[]): T {
  expect(items).toHaveLength(1);
  return items[0] as T;
}

function spansOf(text: string, file = "t.jsonl"): TraceSpan[] {
  const r = parseTraceText(text, file);
  expect(r.errors).toEqual([]);
  return r.traces.flatMap((t) => t.spans);
}

const flat = (over: Record<string, unknown>, attrs: Record<string, unknown> = {}): string =>
  JSON.stringify({ name: "chat m", trace_id: "t1", span_id: "s1", attributes: { "gen_ai.operation.name": "chat", ...attrs }, ...over });

describe("OTEL_SEMCONV_VERSION", () => {
  it("pins GenAI semconv v0.1.0 on core semconv v1.45.0", () => {
    expect(OTEL_SEMCONV_VERSION).toContain("v0.1.0");
    expect(OTEL_SEMCONV_VERSION).toContain("v1.45.0");
  });
});

describe("parseTraceText: flat OTel GenAI lines", () => {
  it("ingests the frozen contract line exactly", () => {
    const r = parseTraceText(CONTRACT_LINE, "contract.jsonl");
    expect(r.errors).toEqual([]);
    const trace = only(r.traces);
    expect(trace).toEqual({
      id: "4bf92f3577b34da6a3ce929d0e0e4736",
      format: "otel-genai",
      file: "contract.jsonl",
      spans: [
        {
          id: "00f067aa0ba902b7",
          parentId: "a3ce929d0e0e4736",
          kind: "tool",
          name: "execute_tool",
          startMs: 1765270800000,
          endMs: 1765270801200,
          model: "claude-sonnet-5-5",
          provider: "anthropic",
          inputTokens: 0,
          outputTokens: 0,
          tool: { name: "memory_search", args: { query: "launch date" }, result: "{...}" },
        },
      ],
    });
  });

  it("accepts camelCase keys with nanoseconds as a string or a number", () => {
    const a = JSON.stringify({ name: "chat m", traceId: "t9", spanId: "a", parentSpanId: "p", startTimeUnixNano: "1765270800000000000", endTimeUnixNano: "1765270800500000000", attributes: { "gen_ai.operation.name": "chat" } });
    const b = `{"name":"chat m","traceId":"t9","spanId":"b","startTimeUnixNano":1765270801000000000,"endTimeUnixNano":1765270802000000000,"attributes":{"gen_ai.operation.name":"chat"}}`;
    const trace = only(parseTraceText(`${a}\n${b}\n`, "c.jsonl").traces);
    expect(trace.id).toBe("t9");
    expect(trace.spans.map((s) => [s.id, s.parentId, s.startMs, s.endMs])).toEqual([
      ["a", "p", 1765270800000, 1765270800500],
      ["b", undefined, 1765270801000, 1765270802000],
    ]);
  });

  it("keeps nanosecond numbers beyond 2^53 exact to the microsecond", () => {
    // As a double, 1765270800999999999 rounds up to ...801000000000, which would give the wrong millisecond.
    expect(Math.floor(Number("1765270800999999999") / 1e6)).toBe(1765270801000);
    // Written as raw text: a JavaScript number literal would already be rounded.
    const line = flat({ start_time_unix_nano: "START", end_time_unix_nano: "1765270801999999999" }).replace('"START"', "1765270800999999999");
    const span = only(spansOf(line));
    expect(span.startMs).toBe(1765270800999.999);
    expect(span.endMs).toBe(1765270801999.999);
  });

  it("classifies spans by gen_ai.operation.name, not by span name", () => {
    const table: Array<[string | undefined, TraceSpan["kind"]]> = [
      ["chat", "llm"],
      ["text_completion", "llm"],
      ["generate_content", "llm"],
      ["execute_tool", "tool"],
      ["invoke_agent", "agent"],
      ["invoke_workflow", "agent"],
      ["create_agent", "agent"],
      ["embeddings", "other"],
      ["toString", "other"],
      [undefined, "other"],
    ];
    for (const [op, kind] of table) expect(kindForOperation(op)).toBe(kind);
    const r = parseTraceText(flat({ name: "execute_tool search" }, { "gen_ai.operation.name": "chat" }), "t.jsonl");
    expect(only(r.traces.flatMap((t) => t.spans)).kind).toBe("llm");
    // The span name contradicts the operation, so the clash is a trace problem (see traces-tool-evidence-conflict.test.ts).
    expect(r.errors).toEqual(['t.jsonl:1: span has gen_ai.operation.name "chat" but the span name "execute_tool search" marks a tool call, so it was not counted as one']);
  });

  it("reads gen_ai.system as the deprecated alias of gen_ai.provider.name", () => {
    expect(only(spansOf(flat({}, { "gen_ai.system": "openai" }))).provider).toBe("openai");
    expect(only(spansOf(flat({}, { "gen_ai.system": "openai", "gen_ai.provider.name": "anthropic" }))).provider).toBe("anthropic");
  });

  it("falls back to gen_ai.response.model and to the span name for the tool name", () => {
    const llm = only(spansOf(flat({}, { "gen_ai.response.model": "m-2026" })));
    expect(llm.model).toBe("m-2026");
    const tool = only(spansOf(flat({ name: "execute_tool lookup" }, { "gen_ai.operation.name": "execute_tool" })));
    expect(tool.tool?.name).toBe("lookup");
  });

  it("parses JSON tool arguments, leaves out strings that are not JSON, and keeps objects as they are", () => {
    const toolLine = (args: unknown) => flat({ name: "execute_tool x" }, { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "x", "gen_ai.tool.call.arguments": args });
    expect(only(spansOf(toolLine('{"a":[1,2]}'))).tool?.args).toEqual({ a: [1, 2] });
    expect(only(spansOf(toolLine("not json"))).tool).not.toHaveProperty("args");
    expect(only(spansOf(toolLine({ nested: { b: true } }))).tool?.args).toEqual({ nested: { b: true } });
  });

  it("stringifies object results and truncates long results to 4,000 characters", () => {
    const toolLine = (result: unknown) => flat({ name: "execute_tool x" }, { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.call.result": result });
    expect(only(spansOf(toolLine({ ok: true }))).tool?.result).toBe('{"ok":true}');
    const long = only(spansOf(toolLine("y".repeat(10_000)))).tool?.result ?? "";
    expect(long).toHaveLength(4000);
    expect(long.endsWith("...[truncated]")).toBe(true);
  });

  it("records an error from error.type, or from status code 2", () => {
    expect(only(spansOf(flat({}, { "error.type": "timeout" }))).error).toBe("timeout");
    expect(only(spansOf(flat({ status: { code: 2, message: "upstream 503" } }))).error).toBe("upstream 503");
    expect(only(spansOf(flat({ status: { code: "STATUS_CODE_ERROR" } }))).error).toBe("error");
    expect(only(spansOf(flat({ status: { code: 1 } }, { "error.type": null }))).error).toBeUndefined();
  });

  it("uses the file name as trace id and the line as span id when they are missing", () => {
    const trace = only(parseTraceText(JSON.stringify({ span_id: "s", attributes: {} }), "dir/run.jsonl").traces);
    expect(trace.id).toBe("run.jsonl");
    expect(only(trace.spans).name).toBe("span");
  });

  it("groups spans into traces by trace id, in order of first appearance", () => {
    const text = [flat({ trace_id: "b", span_id: "1" }), flat({ trace_id: "a", span_id: "2" }), flat({ trace_id: "b", span_id: "3" })].join("\n");
    const r = parseTraceText(text, "g.jsonl");
    expect(r.traces.map((t) => [t.id, t.spans.map((s) => s.id)])).toEqual([
      ["b", ["1", "3"]],
      ["a", ["2"]],
    ]);
  });

  it("orders spans by start time, breaking ties by file order", () => {
    const ns = (ms: number) => `${ms}000000`;
    const text = [
      flat({ span_id: "late", start_time_unix_nano: ns(3000) }),
      flat({ span_id: "tie-1", start_time_unix_nano: ns(1000) }),
      flat({ span_id: "tie-2", start_time_unix_nano: ns(1000) }),
      flat({ span_id: "early", start_time_unix_nano: ns(500) }),
    ].join("\n");
    expect(spansOf(text).map((s) => s.id)).toEqual(["early", "tie-1", "tie-2", "late"]);
  });
});

describe("parseTraceText: OTLP/JSON envelopes", () => {
  const span = (over: Record<string, unknown>) => ({
    traceId: "e1",
    spanId: "s1",
    parentSpanId: "",
    name: "execute_tool book",
    startTimeUnixNano: "1765270800000000000",
    endTimeUnixNano: "1765270800250000000",
    attributes: [
      { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
      { key: "gen_ai.tool.name", value: { stringValue: "book" } },
      {
        key: "gen_ai.tool.call.arguments",
        value: { kvlistValue: { values: [{ key: "size", value: { intValue: "4" } }, { key: "tags", value: { arrayValue: { values: [{ stringValue: "window" }] } } }] } },
      },
      { key: "gen_ai.tool.call.result", value: { kvlistValue: { values: [{ key: "ok", value: { boolValue: true } }] } } },
    ],
    status: {},
    ...over,
  });
  const envelope = (...spans: unknown[]) => ({ resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ scope: { name: "x" }, spans }] }] });

  it("reads kvlistValue arguments as an object and an object result as JSON text", () => {
    const s = only(spansOf(JSON.stringify(envelope(span({})))));
    expect(s).toMatchObject({ id: "s1", kind: "tool", startMs: 1765270800000, endMs: 1765270800250, tool: { name: "book", args: { size: 4, tags: ["window"] }, result: '{"ok":true}' } });
    expect(s.parentId).toBeUndefined();
  });

  it("reads a pretty-printed document spread over many lines", () => {
    const spans = spansOf(JSON.stringify(envelope(span({}), span({ spanId: "s2", status: { code: 2, message: "full" } })), null, 2), "doc.json");
    expect(spans.map((s) => [s.id, s.error])).toEqual([
      ["s1", undefined],
      ["s2", "full"],
    ]);
  });

  it("reads one envelope per line", () => {
    const text = `${JSON.stringify(envelope(span({})))}\n${JSON.stringify(envelope(span({ traceId: "e2", spanId: "s9" })))}\n`;
    expect(parseTraceText(text, "lines.jsonl").traces.map((t) => t.id)).toEqual(["e1", "e2"]);
  });

  it("reports malformed envelope parts without dropping the good spans", () => {
    const doc = { resourceSpans: [{ scopeSpans: [{ spans: [span({}), 7] }] }, { nope: true }] };
    const r = parseTraceText(JSON.stringify(doc), "bad.json");
    expect(r.traces.flatMap((t) => t.spans).map((s) => s.id)).toEqual(["s1"]);
    expect(r.errors).toEqual(["bad.json:1: resourceSpans[0].scopeSpans[0].spans[1] is not an object", "bad.json:1: resourceSpans[1] has no scopeSpans list"]);
  });

  it("decodes every AnyValue form", () => {
    expect(anyValue({ stringValue: "a" })).toBe("a");
    expect(anyValue({ intValue: "-12" })).toBe(-12);
    expect(anyValue({ intValue: 7 })).toBe(7);
    expect(anyValue({ doubleValue: 0.5 })).toBe(0.5);
    expect(anyValue({ boolValue: false })).toBe(false);
    expect(anyValue({ bytesValue: "AAE=" })).toBe("AAE=");
    expect(anyValue({ arrayValue: { values: [{ intValue: "1" }, { stringValue: "b" }] } })).toEqual([1, "b"]);
    expect(anyValue({ arrayValue: {} })).toEqual([]);
    expect(anyValue({ kvlistValue: { values: [{ key: "k", value: { kvlistValue: { values: [{ key: "n", value: { boolValue: true } }] } } }] } })).toEqual({ k: { n: true } });
    expect(anyValue({})).toBeNull();
    expect(anyValue({ intValue: "abc" })).toBeNull();
    expect(anyValue("raw")).toBeNull();
  });
});

describe("parseTraceText: bad input never throws", () => {
  it("reports garbage, non-object and unknown lines with file:line and keeps going", () => {
    const text = ["{oops", "[1,2]", '{"hello":"world"}', flat({ span_id: "ok" }), ""].join("\n");
    const r = parseTraceText(text, "mixed.jsonl");
    expect(r.traces.flatMap((t) => t.spans).map((s) => s.id)).toEqual(["ok"]);
    expect(r.errors).toHaveLength(3);
    expect(r.errors[0]).toMatch(/^mixed\.jsonl:1: not valid JSON \(/);
    expect(r.errors[1]).toBe("mixed.jsonl:2: expected a JSON object");
    expect(r.errors[2]).toBe("mixed.jsonl:3: not an OTel span, an OTLP envelope or a Claude Code transcript line");
  });

  it("returns nothing for empty text and labels errors 'trace' without a file name", () => {
    expect(parseTraceText("\n \n")).toEqual({ traces: [], errors: [] });
    expect(parseTraceText("nope").errors[0]).toMatch(/^trace:1: not valid JSON/);
  });

  it("skips a line over 5 MB with an error", () => {
    const big = flat({ span_id: "big" }, { pad: "x".repeat(MAX_TRACE_LINE_BYTES) });
    const r = parseTraceText(`${big}\n${flat({ span_id: "small" })}`, "big.jsonl");
    expect(r.errors).toEqual(["big.jsonl:1: line is over 5 MB, so it was skipped"]);
    expect(r.traces.flatMap((t) => t.spans).map((s) => s.id)).toEqual(["small"]);
  });
});

describe("parseTraceText: Claude Code transcripts", () => {
  const assistant = (id: string, ts: string, content: unknown[], usage: Record<string, number> | undefined, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type: "assistant", sessionId: "sess-1", timestamp: ts, message: { id, model: "claude-sonnet-5-5", content, ...(usage ? { usage } : {}) }, ...extra });
  const toolResult = (toolUseId: string, ts: string, content: unknown, isError?: boolean) =>
    JSON.stringify({ type: "user", sessionId: "sess-1", timestamp: ts, message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content, ...(isError === undefined ? {} : { is_error: isError }) }] } });

  it("makes one LLM span per message id, taking the last line's usage instead of adding them up", () => {
    const text = [
      assistant("msg_1", "2026-12-09T10:00:01.000Z", [{ type: "thinking", thinking: "..." }], { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 5 }),
      assistant("msg_1", "2026-12-09T10:00:02.000Z", [{ type: "tool_use", id: "toolu_1", name: "search", input: { q: "x" } }], { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 42 }),
    ].join("\n");
    const trace = only(parseTraceText(text, "s.jsonl").traces);
    expect(trace).toMatchObject({ id: "sess-1", format: "claude-code" });
    const [llm, tool] = trace.spans;
    expect(trace.spans).toHaveLength(2);
    expect(llm).toEqual({ id: "msg_1", kind: "llm", name: "chat claude-sonnet-5-5", model: "claude-sonnet-5-5", provider: "anthropic", startMs: Date.parse("2026-12-09T10:00:01.000Z"), endMs: Date.parse("2026-12-09T10:00:02.000Z"), inputTokens: 1110, outputTokens: 42, cacheReadTokens: 1000, cacheWriteTokens: 100 });
    expect(tool).toMatchObject({ id: "toolu_1", parentId: "msg_1", kind: "tool", name: "execute_tool search", startMs: Date.parse("2026-12-09T10:00:02.000Z"), endMs: null, tool: { name: "search", callId: "toolu_1", args: { q: "x" } } });
  });

  it("pairs tool_result blocks with their tool_use by id, with timing, result text and errors", () => {
    const text = [
      assistant("msg_1", "2026-12-09T10:00:00.000Z", [
        { type: "tool_use", id: "t_ok", name: "read", input: {} },
        { type: "tool_use", id: "t_bad", name: "write", input: { path: "a" } },
        { type: "tool_use", id: "t_empty", name: "run", input: {} },
      ], { input_tokens: 1, output_tokens: 1 }),
      toolResult("t_ok", "2026-12-09T10:00:01.500Z", [{ type: "text", text: "line 1" }, { type: "image", source: {} }]),
      toolResult("t_bad", "2026-12-09T10:00:02.000Z", "permission denied", true),
      toolResult("t_empty", "2026-12-09T10:00:03.000Z", [], true),
    ].join("\n");
    const spans = only(parseTraceText(text, "s.jsonl").traces).spans;
    const byId = new Map(spans.map((s) => [s.id, s]));
    expect(byId.get("t_ok")).toMatchObject({ endMs: Date.parse("2026-12-09T10:00:01.500Z"), tool: { result: "line 1\n[image]" } });
    expect(byId.get("t_ok")?.error).toBeUndefined();
    expect(byId.get("t_bad")).toMatchObject({ error: "permission denied", tool: { result: "permission denied" } });
    expect(byId.get("t_empty")?.error).toBe("tool error");
  });

  it("skips synthetic messages and other line types without errors, and makes an API error line an errored span", () => {
    const text = [
      JSON.stringify({ type: "summary", summary: "s", leafUuid: "u" }),
      JSON.stringify({ type: "queue-operation", operation: "enqueue" }),
      JSON.stringify({ type: "user", message: { role: "user", content: "a prompt" } }),
      JSON.stringify({ type: "assistant", message: { id: "syn", model: "<synthetic>", content: [] } }),
      JSON.stringify({ type: "assistant", isApiErrorMessage: true, message: { id: "err", model: "m", content: [] } }),
      assistant("msg_real", "2026-12-09T10:00:00.000Z", [], { input_tokens: 3, output_tokens: 4 }),
    ].join("\n");
    const r = parseTraceText(text, "skip.jsonl");
    expect(r.errors).toEqual([]);
    expect(r.traces.flatMap((t) => t.spans).map((s) => [s.id, s.kind, s.error])).toEqual([
      ["api-error:err", "other", "API error"],
      ["msg_real", "llm", undefined],
    ]);
  });

  it("reports a tool_result with no matching tool_use and an assistant line with no message", () => {
    const text = [toolResult("ghost", "2026-12-09T10:00:00.000Z", "x"), JSON.stringify({ type: "assistant" })].join("\n");
    expect(parseTraceText(text, "o.jsonl").errors).toEqual(['o.jsonl:1: tool_result for unknown tool_use id "ghost" was ignored', "o.jsonl:2: assistant line has no message object"]);
  });

  it("reads Agent SDK stream-json lines (session_id, no timestamps) and skips system and result lines", () => {
    const text = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "sdk-1", model: "m", tools: [] }),
      JSON.stringify({ type: "assistant", session_id: "sdk-1", parent_tool_use_id: null, message: { id: "m1", model: "m", content: [{ type: "tool_use", id: "tu1", name: "grep", input: { pattern: "a" } }], usage: { input_tokens: 5, output_tokens: 6 } } }),
      JSON.stringify({ type: "user", session_id: "sdk-1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "match" }] } }),
      JSON.stringify({ type: "result", subtype: "success", session_id: "sdk-1", total_cost_usd: 0.01, usage: { input_tokens: 999, output_tokens: 999 } }),
    ].join("\n");
    const r = parseTraceText(text, "sdk.jsonl");
    expect(r.errors).toEqual([]);
    const trace = only(r.traces);
    expect(trace.id).toBe("sdk-1");
    expect(trace.spans.map((s) => [s.kind, s.startMs, s.inputTokens, s.tool?.result])).toEqual([
      ["llm", null, 5, undefined],
      ["tool", null, undefined, "match"],
    ]);
  });

  it("uses the file name as trace id when lines have no session id", () => {
    const text = JSON.stringify({ type: "assistant", message: { id: "m", model: "x", content: [] } });
    expect(only(parseTraceText(text, "logs/abc.jsonl").traces).id).toBe("abc.jsonl");
  });
});

describe("orderSpans", () => {
  const s = (id: string, startMs: number | null): TraceSpan => ({ id, kind: "other", name: id, startMs, endMs: null });

  it("keeps an untimed span right after the timed span before it in input order", () => {
    const ordered = orderSpans([s("c", 30), s("c-untimed", null), s("a", 10), s("b", 20)]);
    expect(ordered.map((x) => x.id)).toEqual(["a", "b", "c", "c-untimed"]);
  });

  it("puts leading untimed spans first and keeps input order when nothing is timed", () => {
    expect(orderSpans([s("u1", null), s("t", 5), s("u2", null)]).map((x) => x.id)).toEqual(["u1", "t", "u2"]);
    expect(orderSpans([s("x", null), s("y", null)]).map((x) => x.id)).toEqual(["x", "y"]);
  });
});

describe("JSON helpers", () => {
  it("converts nanoseconds to milliseconds and treats 0 or junk as no time", () => {
    expect(nanosToMs("1765270800123456789")).toBe(1765270800123.456);
    expect(nanosToMs(1765270800123000000)).toBe(1765270800123);
    expect(nanosToMs("1765270800000000100")).toBe(1765270800000);
    expect(nanosToMs("0")).toBeNull();
    expect(nanosToMs("12abc")).toBeNull();
    expect(nanosToMs(-5)).toBeNull();
    expect(nanosToMs(undefined)).toBeNull();
  });

  it("only keeps source digits for the timestamp keys", () => {
    const r = parseJson('{"start_time_unix_nano":1765270800999999999,"other":1765270800999999999}');
    expect(r).toEqual({ ok: true, value: { start_time_unix_nano: "1765270800999999999", other: 1765270801000000000 } });
  });

  it("truncates without splitting a surrogate pair", () => {
    const text = `${"a".repeat(4)}\u{1F600}${"b".repeat(40)}`;
    const cut = truncateText(text, 20);
    expect(cut.length).toBeLessThanOrEqual(20);
    expect(cut).toBe("aaaa ...[truncated]");
    expect(truncateText("short", 20)).toBe("short");
  });

  it("writes canonical JSON with sorted keys at every level", () => {
    expect(canonicalJson({ b: 1, a: { d: [{ z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[{"y":2,"z":1}]},"b":1}');
    expect(canonicalJson(undefined)).toBe("null");
  });
});

describe("loadTraces", () => {
  const tmp = () => mkdtempSync(join(tmpdir(), "markscheme-traces-"));

  it("reads directories (sorted, with their subfolders, trace extensions only) and files, relative to baseDir", async () => {
    const dir = tmp();
    mkdirSync(join(dir, "runs", "nested"), { recursive: true });
    writeFileSync(join(dir, "runs", "b.jsonl"), flat({ trace_id: "tb", span_id: "1" }));
    writeFileSync(join(dir, "runs", "a.ndjson"), flat({ trace_id: "ta", span_id: "1" }));
    writeFileSync(join(dir, "runs", "notes.txt"), "not a trace");
    writeFileSync(join(dir, "runs", "nested", "c.jsonl"), flat({ trace_id: "tc", span_id: "1" }));
    writeFileSync(join(dir, "one.json"), flat({ trace_id: "t1", span_id: "1" }));
    const r = await loadTraces(["runs", "one.json", "missing.jsonl"], dir);
    expect(r.files).toEqual([join("runs", "a.ndjson"), join("runs", "b.jsonl"), join("runs", "nested", "c.jsonl"), "one.json"]);
    expect(r.traces.map((t) => t.id)).toEqual(["ta", "tb", "tc", "t1"]);
    expect(r.errors).toEqual(["missing.jsonl: trace path not found"]);
  });

  it("reads a file listed twice only once and merges one trace split over two files", async () => {
    const dir = tmp();
    const ns = (ms: number) => `${ms}000000`;
    writeFileSync(join(dir, "part1.jsonl"), flat({ trace_id: "shared", span_id: "late", start_time_unix_nano: ns(2000) }));
    writeFileSync(join(dir, "part2.jsonl"), flat({ trace_id: "shared", span_id: "early", start_time_unix_nano: ns(1000) }));
    const r = await loadTraces(["part1.jsonl", "./part1.jsonl", "part2.jsonl"], dir);
    expect(r.files).toEqual(["part1.jsonl", "part2.jsonl"]);
    const trace = only(r.traces);
    expect(trace.file).toBe("part1.jsonl");
    expect(trace.spans.map((s) => s.id)).toEqual(["early", "late"]);
  });

  it("refuses files over 50 MB without reading them and keeps line errors", async () => {
    const dir = tmp();
    const big = join(dir, "huge.jsonl");
    writeFileSync(big, "");
    truncateSync(big, MAX_TRACE_FILE_BYTES + 1);
    writeFileSync(join(dir, "bad.jsonl"), "garbage\n");
    const r = await loadTraces(["huge.jsonl", "bad.jsonl"], dir);
    expect(r.files).toEqual(["bad.jsonl"]);
    expect(r.errors[0]).toBe("huge.jsonl: file is over 50 MB, so it was not read");
    expect(r.errors[1]).toMatch(/^bad\.jsonl:1: not valid JSON/);
  });

  it("loads every bundled example without errors", async () => {
    const r = await loadTraces(["otel", "claude-code"], EXAMPLES);
    expect(r.errors).toEqual([]);
    const byFile = new Map<string | undefined, Trace>(r.traces.map((t) => [t.file, t]));
    const count = (t: Trace | undefined, kind: TraceSpan["kind"]) => t?.spans.filter((s) => s.kind === kind).length;
    const good = byFile.get(join("otel", "good-booking.jsonl"));
    expect([count(good, "agent"), count(good, "llm"), count(good, "tool")]).toEqual([1, 3, 4]);
    const envelope = byFile.get(join("otel", "envelope.json"));
    expect([count(envelope, "llm"), count(envelope, "tool")]).toEqual([4, 3]);
    expect(envelope?.spans.find((s) => s.error)?.error).toBe("availability service returned 503");
    const session = byFile.get(join("claude-code", "session.jsonl"));
    expect(session?.format).toBe("claude-code");
    expect([count(session, "llm"), count(session, "tool")]).toEqual([4, 3]);
    expect(session?.spans.filter((s) => s.kind === "llm").map((s) => s.inputTokens)).toEqual([1812, 2018, 2166, 2285]);
  });
});
