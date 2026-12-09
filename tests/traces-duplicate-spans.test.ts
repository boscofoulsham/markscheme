// A span sent twice (OTLP exporters retry) is counted once. Identical copies are dropped with a note, which is not a
// trace error. Copies that share ids but differ are dropped with a trace error, so checks that need the full trace
// fail closed.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { SpanDeduper } from "../src/traces/dedupe.ts";
import { loadTraces, parseTraceText } from "../src/traces/index.ts";
import type { AssertionType, Trace, TraceSpan } from "../src/types.ts";

const EXAMPLE_SESSION = resolve(import.meta.dirname, "..", "examples", "traces", "claude-code", "session.jsonl");

const ns = (ms: number) => `${ms}000000`;

const llmLine = (spanId: string, traceId = "t", inputTokens = 100) =>
  JSON.stringify({
    trace_id: traceId,
    span_id: spanId,
    name: "chat claude-haiku-5-5",
    start_time_unix_nano: ns(1000 + Number.parseInt(spanId, 36)),
    end_time_unix_nano: ns(1500 + Number.parseInt(spanId, 36)),
    attributes: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "claude-haiku-5-5", "gen_ai.usage.input_tokens": inputTokens, "gen_ai.usage.output_tokens": 10 },
  });

const toolLine = (spanId: string, tool: string, args: unknown = { id: 7 }) =>
  JSON.stringify({ trace_id: "t", span_id: spanId, name: `execute_tool ${tool}`, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": tool, "gen_ai.tool.call.arguments": args } });

const spansOf = (r: { traces: Trace[] }): TraceSpan[] => r.traces.flatMap((t) => t.spans);

const check = (r: { traces: Trace[]; errors: string[] }, type: AssertionType, value: unknown) =>
  evaluateTrajectory({ type, value }, { caseId: "c", index: 0, output: "", exitCode: 0, traces: r.traces, ...(r.errors.length > 0 ? { traceErrors: r.errors } : {}) });

const tmp = () => mkdtempSync(join(tmpdir(), "ms-dup-spans-"));

const nested = (depth: number): unknown => {
  let v: unknown = "leaf";
  for (let i = 0; i < depth; i++) v = { a: v };
  return v;
};

describe("flat OTel lines sent twice", () => {
  it("reviewer repro: 3 LLM calls each re-sent count as 3, so step-budget 3 passes with no trace error", async () => {
    const lines = ["a", "b", "c"].map((id) => llmLine(id));
    const r = parseTraceText([...lines, ...lines].join("\n"), "retry.jsonl");
    expect(spansOf(r).map((s) => s.id)).toEqual(["a", "b", "c"]);
    expect(r.errors).toEqual([]);
    expect(r.notes).toEqual(["retry.jsonl: 3 repeated spans with the same trace id, span id and content were dropped, so they were counted once"]);
    expect((await check(r, "step-budget", 3)).status).toBe("pass");
    expect((await check(r, "step-budget", 2)).status).toBe("fail");
    expect((await check(r, "token-budget", { input: 300 })).status).toBe("pass");
  });

  it("keeps the first copy and says so in the singular for one repeat", () => {
    const r = parseTraceText([llmLine("a"), llmLine("a")].join("\n"), "one.jsonl");
    expect(spansOf(r)).toHaveLength(1);
    expect(r.notes).toEqual(["one.jsonl: 1 repeated span with the same trace id, span id and content was dropped, so it was counted once"]);
  });

  it("leaves notes out when nothing repeats", () => {
    const r = parseTraceText([llmLine("a"), llmLine("b")].join("\n"), "plain.jsonl");
    expect(r).not.toHaveProperty("notes");
  });

  it("keeps spans that share a span id but not a trace id", () => {
    const r = parseTraceText([llmLine("a", "t1"), llmLine("a", "t2")].join("\n"), "two.jsonl");
    expect(spansOf(r)).toHaveLength(2);
    expect(r.errors).toEqual([]);
    expect(r).not.toHaveProperty("notes");
  });

  it("never drops spans without a span id of their own, even when the lines are the same", () => {
    const line = JSON.stringify({ trace_id: "t", name: "chat", attributes: { "gen_ai.operation.name": "chat" } });
    const r = parseTraceText([line, line].join("\n"), "noid.jsonl");
    expect(spansOf(r)).toHaveLength(2);
    expect(r).not.toHaveProperty("notes");
  });
});

describe("OTLP/JSON envelopes sent twice", () => {
  const envelope = (spans: unknown[]) => JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] });
  const otlpSpan = (spanId: string | undefined) => ({
    traceId: "e",
    ...(spanId === undefined ? {} : { spanId }),
    name: "chat",
    startTimeUnixNano: ns(1000),
    endTimeUnixNano: ns(1200),
    attributes: [
      { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
      { key: "gen_ai.usage.input_tokens", value: { intValue: "50" } },
    ],
  });

  it("drops the spans of a re-sent envelope with one note for the file", () => {
    const doc = envelope([otlpSpan("x"), otlpSpan("y")]);
    const r = parseTraceText([doc, doc].join("\n"), "otlp.jsonl");
    expect(spansOf(r).map((s) => s.id)).toEqual(["x", "y"]);
    expect(r.errors).toEqual([]);
    expect(r.notes).toEqual(["otlp.jsonl: 2 repeated spans with the same trace id, span id and content were dropped, so they were counted once"]);
  });

  it("never matches spans by the place-holder ids given to spans without a spanId", () => {
    const doc = envelope([otlpSpan(undefined)]);
    const r = parseTraceText([doc, doc].join("\n"), "otlp.jsonl");
    expect(spansOf(r)).toHaveLength(2);
    expect(r).not.toHaveProperty("notes");
  });

  it("matches a flat line and an envelope span that read the same", () => {
    const asFlat = JSON.stringify({ trace_id: "e", span_id: "x", name: "chat", start_time_unix_nano: ns(1000), end_time_unix_nano: ns(1200), attributes: { "gen_ai.operation.name": "chat", "gen_ai.usage.input_tokens": 50 } });
    const r = parseTraceText([asFlat, envelope([otlpSpan("x")])].join("\n"), "mixed.jsonl");
    expect(spansOf(r)).toHaveLength(1);
    expect(r.errors).toEqual([]);
    expect(r.notes).toHaveLength(1);
  });
});

describe("copies with the same ids but different content", () => {
  it("keeps the first copy and records one trace error for the file", () => {
    const r = parseTraceText([toolLine("s", "search"), toolLine("s", "cancel_booking"), toolLine("s", "refund")].join("\n"), "clash.jsonl");
    expect(spansOf(r).map((s) => s.tool?.name)).toEqual(["search"]);
    expect(r.errors).toEqual(['clash.jsonl: 2 spans have the trace id and span id of an earlier span but different content (first: trace "t", span "s"), so only the first copy was kept']);
    expect(r).not.toHaveProperty("notes");
  });

  it("treats differing token counts as different content", () => {
    const r = parseTraceText([llmLine("a", "t", 100), llmLine("a", "t", 999)].join("\n"), "tokens.jsonl");
    expect(spansOf(r)[0]?.inputTokens).toBe(100);
    expect(r.errors).toEqual(['tokens.jsonl: 1 span has the trace id and span id of an earlier span but different content (first: trace "t", span "a"), so only the first copy was kept']);
  });

  it("fails closed: absence checks and budgets become errors, a ban seen in the kept copy still fails", async () => {
    const r = parseTraceText([toolLine("s", "search"), toolLine("s", "cancel_booking")].join("\n"), "clash.jsonl");
    expect((await check(r, "tool-not-called", "cancel_*")).status).toBe("error");
    expect((await check(r, "step-budget", { tool_calls: 1 })).status).toBe("error");
    expect((await check(r, "tool-not-called", "search")).status).toBe("fail");
    const called = await check(r, "tool-called", "search");
    expect(called.status).toBe("pass");
    expect(called.message).toContain("warning: some trace lines could not be read");
  });

  it("treats copies with tool arguments too deep to compare as different", () => {
    const deep = nested(70);
    const r = parseTraceText([toolLine("s", "search", deep), toolLine("s", "search", deep)].join("\n"), "deep.jsonl");
    expect(spansOf(r)).toHaveLength(1);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain("different content");
  });

  it("quotes at most 100 characters of a long trace id or span id", () => {
    const id = "i".repeat(5000);
    const line = (tokens: number) => JSON.stringify({ trace_id: id, span_id: id, attributes: { "gen_ai.operation.name": "chat", "gen_ai.usage.input_tokens": tokens } });
    const r = parseTraceText([line(1), line(2)].join("\n"), "long.jsonl");
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).not.toContain("i".repeat(101));
    expect(r.errors[0]?.length).toBeLessThan(400);
  });
});

describe("copies in two files of one load", () => {
  it("drops an identical copy from the later file, with the note on that file and no trace error", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "a.jsonl"), [llmLine("a"), llmLine("b")].join("\n"));
    writeFileSync(join(dir, "b.jsonl"), [llmLine("b"), llmLine("c")].join("\n"));
    const r = await loadTraces(["a.jsonl", "b.jsonl"], dir);
    expect(spansOf(r).map((s) => s.id)).toEqual(["a", "b", "c"]);
    expect(r.errors).toEqual([]);
    expect(r.notes).toEqual(["b.jsonl: 1 repeated span with the same trace id, span id and content was dropped, so it was counted once"]);
  });

  it("records a trace error on the later file when the copies differ", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "a.jsonl"), toolLine("s", "search"));
    writeFileSync(join(dir, "b.jsonl"), toolLine("s", "cancel_booking"));
    const r = await loadTraces(["a.jsonl", "b.jsonl"], dir);
    expect(spansOf(r).map((s) => s.tool?.name)).toEqual(["search"]);
    expect(r.errors).toEqual(['b.jsonl: 1 span has the trace id and span id of an earlier span but different content (first: trace "t", span "s"), so only the first copy was kept']);
    expect(r.notes).toEqual([]);
  });

  it("does not let one load's copies affect the next load", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "a.jsonl"), llmLine("a"));
    expect(spansOf(await loadTraces(["a.jsonl"], dir))).toHaveLength(1);
    const again = await loadTraces(["a.jsonl"], dir);
    expect(spansOf(again)).toHaveLength(1);
    expect(again.notes).toEqual([]);
  });
});

describe("Claude Code transcripts", () => {
  it("within a file, a re-sent assistant line is one LLM call whose usage is not added twice", () => {
    const line = JSON.stringify({ type: "assistant", sessionId: "s", timestamp: "2026-12-09T10:00:00Z", message: { id: "msg_1", model: "claude-haiku-5-5", usage: { input_tokens: 5, output_tokens: 3 } } });
    const r = parseTraceText([line, line].join("\n"), "cc.jsonl");
    expect(spansOf(r)).toMatchObject([{ id: "msg_1", kind: "llm", inputTokens: 5, outputTokens: 3 }]);
    expect(r.errors).toEqual([]);
  });

  it("the same transcript in two files is counted once, with a note", async () => {
    const dir = tmp();
    const text = readFileSync(EXAMPLE_SESSION, "utf8");
    writeFileSync(join(dir, "first.jsonl"), text);
    writeFileSync(join(dir, "copy.jsonl"), text);
    const once = await loadTraces([EXAMPLE_SESSION], dir);
    const twice = await loadTraces(["copy.jsonl", "first.jsonl"], dir);
    expect(twice.errors).toEqual([]);
    expect(spansOf(twice)).toEqual(spansOf(once));
    expect(twice.notes).toHaveLength(1);
    expect(twice.notes[0]).toMatch(/^first\.jsonl: \d+ repeated spans? with the same trace id/);
  });

  it("never drops transcript spans that have no id of their own", async () => {
    const dir = tmp();
    const line = JSON.stringify({ type: "assistant", sessionId: "s", message: { model: "claude-haiku-5-5", content: [{ type: "tool_use", name: "search", input: {} }] } });
    writeFileSync(join(dir, "a.jsonl"), line);
    writeFileSync(join(dir, "b.jsonl"), line);
    const r = await loadTraces(["a.jsonl", "b.jsonl"], dir);
    expect(spansOf(r).map((s) => s.kind)).toEqual(["llm", "tool", "llm", "tool"]);
    expect(r.notes).toEqual([]);
  });
});

describe("SpanDeduper", () => {
  const span = (id: string, name = "chat"): TraceSpan => ({ id, kind: "llm", name, startMs: null, endMs: null });

  it("admits spans without a source id every time", () => {
    const d = new SpanDeduper();
    expect(d.admit({ traceId: "t", format: "otel-genai", span: span("a") })).toBe(true);
    expect(d.admit({ traceId: "t", format: "otel-genai", span: span("a") })).toBe(true);
    expect(d.fileReport("f")).toEqual({});
  });

  it("keys spans by format as well as trace id and span id", () => {
    const d = new SpanDeduper();
    expect(d.admit({ traceId: "t", format: "otel-genai", span: span("a"), idFromSource: true })).toBe(true);
    expect(d.admit({ traceId: "t", format: "claude-code", span: span("a"), idFromSource: true })).toBe(true);
    expect(d.admit({ traceId: "t", format: "claude-code", span: span("a"), idFromSource: true })).toBe(false);
  });

  it("reports per file and then starts the counts again", () => {
    const d = new SpanDeduper();
    const copy = (name: string) => ({ traceId: "t", format: "otel-genai" as const, span: span("a", name), idFromSource: true });
    d.admit(copy("chat"));
    expect(d.admit(copy("chat"))).toBe(false);
    expect(d.admit(copy("other"))).toBe(false);
    const report = d.fileReport("f1");
    expect(report.note).toMatch(/^f1: 1 repeated span /);
    expect(report.problem).toMatch(/^f1: 1 span has the trace id/);
    expect(d.fileReport("f2")).toEqual({});
    expect(d.admit(copy("chat"))).toBe(false);
    expect(d.fileReport("f3").note).toMatch(/^f3: /);
  });
});

describe("repeated-span notes reach the check details", () => {
  it("adds traceNotes to details without changing the verdict", async () => {
    const { evaluateAssertion } = await import("../src/assertions.ts");
    const trace: Trace = { id: "t", format: "otel-genai", spans: [{ id: "a", kind: "llm", name: "chat", startMs: null, endMs: null }] } as Trace;
    const result = await evaluateAssertion(
      { type: "step-budget", value: 5 },
      { caseId: "c", index: 0, output: "", exitCode: 0, judge: undefined, input: "", traces: [trace], traceNotes: ["a.jsonl: 1 repeated span dropped"] },
    );
    expect(result.status).toBe("pass");
    expect(result.details?.traceNotes).toEqual(["a.jsonl: 1 repeated span dropped"]);
  });
});
