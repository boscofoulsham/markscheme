// Review round 11, blockers 5.1 and 5.2 and nit 5.3, with the reviewer's repros (/tmp/rev11/retry).
// 5.1: an error inside a call span (llm or tool) that then ended without error, after it, was handled by that call.
// 5.2: an LLM call that two instrumentation layers recorded as nested LLM spans counts once (src/traces/nested.ts).
// 5.3: an Agent SDK result line with is_error: true is an errored agent span.
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { usageFromTraces } from "../src/reliability/index.ts";
import { loadTraces, parseTraceText, type LoadedTraces } from "../src/traces/index.ts";
import { llmCalls, llmCallsOf, nestedLlmNotes } from "../src/traces/nested.ts";
import type { AssertionType, Trace, TraceSpan } from "../src/types.ts";

const ROOT = join(import.meta.dirname, "..");

/** The reviewer's repro /tmp/rev11/retry/t.jsonl, verbatim: chat, tool, then a chat whose 429 was retried with a 200. */
const REVIEWER_RETRY = [
  "{\"name\":\"invoke_agent a\",\"trace_id\":\"t1\",\"span_id\":\"s0\",\"start_time_unix_nano\":1000000000,\"end_time_unix_nano\":9000000000,\"attributes\":{\"gen_ai.operation.name\":\"invoke_agent\"}}",
  "{\"name\":\"chat m\",\"trace_id\":\"t1\",\"span_id\":\"s1\",\"parent_span_id\":\"s0\",\"start_time_unix_nano\":1000000000,\"end_time_unix_nano\":2000000000,\"attributes\":{\"gen_ai.operation.name\":\"chat\",\"gen_ai.request.model\":\"claude-haiku-5-5\",\"gen_ai.usage.input_tokens\":10,\"gen_ai.usage.output_tokens\":5}}",
  "{\"name\":\"execute_tool lookup\",\"trace_id\":\"t1\",\"span_id\":\"s2\",\"parent_span_id\":\"s0\",\"start_time_unix_nano\":2100000000,\"end_time_unix_nano\":2200000000,\"attributes\":{\"gen_ai.operation.name\":\"execute_tool\",\"gen_ai.tool.name\":\"lookup\"}}",
  "{\"name\":\"chat m\",\"trace_id\":\"t1\",\"span_id\":\"s3\",\"parent_span_id\":\"s0\",\"start_time_unix_nano\":3000000000,\"end_time_unix_nano\":8000000000,\"attributes\":{\"gen_ai.operation.name\":\"chat\",\"gen_ai.request.model\":\"claude-haiku-5-5\",\"gen_ai.usage.input_tokens\":20,\"gen_ai.usage.output_tokens\":5}}",
  "{\"name\":\"POST\",\"trace_id\":\"t1\",\"span_id\":\"s4\",\"parent_span_id\":\"s3\",\"start_time_unix_nano\":3000000000,\"end_time_unix_nano\":3500000000,\"attributes\":{\"http.request.method\":\"POST\",\"url.full\":\"https://api.anthropic.com/v1/messages\",\"http.response.status_code\":429,\"error.type\":\"429\"},\"status\":{\"code\":2}}",
  "{\"name\":\"POST\",\"trace_id\":\"t1\",\"span_id\":\"s5\",\"parent_span_id\":\"s3\",\"start_time_unix_nano\":5000000000,\"end_time_unix_nano\":7900000000,\"attributes\":{\"http.request.method\":\"POST\",\"url.full\":\"https://api.anthropic.com/v1/messages\",\"http.response.status_code\":200}}",
];

/** The reviewer's repro /tmp/rev11/retry/nested.jsonl, verbatim: an OpenInference LLM span holding another, 100 + 20 tokens each. */
const REVIEWER_NESTED = [
  "{\"name\":\"ChatOpenAI\",\"trace_id\":\"t1\",\"span_id\":\"a1\",\"start_time_unix_nano\":1000000000,\"end_time_unix_nano\":3000000000,\"attributes\":{\"openinference.span.kind\":\"LLM\",\"llm.model_name\":\"gpt-4o-mini\",\"llm.token_count.prompt\":100,\"llm.token_count.completion\":20}}",
  "{\"name\":\"ChatCompletion\",\"trace_id\":\"t1\",\"span_id\":\"a2\",\"parent_span_id\":\"a1\",\"start_time_unix_nano\":1100000000,\"end_time_unix_nano\":2900000000,\"attributes\":{\"openinference.span.kind\":\"LLM\",\"llm.model_name\":\"gpt-4o-mini\",\"llm.token_count.prompt\":100,\"llm.token_count.completion\":20}}",
];

type Loaded = Pick<LoadedTraces, "traces" | "errors"> & { notes?: string[] };

function check(type: AssertionType, value: unknown, loaded: Loaded) {
  return evaluateTrajectory(value === undefined ? { type } : { type, value }, { caseId: "c", index: 0, output: "", exitCode: 0, traces: loaded.traces, traceErrors: loaded.errors, traceNotes: loaded.notes ?? [] });
}

const parse = (lines: readonly string[], file = "t.jsonl") => parseTraceText(lines.join("\n"), file);

/** A flat OTel span of trace t1 from second `start` to second `end` (null leaves the end out). */
function otel(spanId: string, name: string, attributes: Record<string, unknown>, start: number, end: number | null, parent?: string, status?: unknown): string {
  return JSON.stringify({
    name,
    trace_id: "t1",
    span_id: spanId,
    ...(parent === undefined ? {} : { parent_span_id: parent }),
    start_time_unix_nano: start * 1e9 + 1e9,
    ...(end === null ? {} : { end_time_unix_nano: end * 1e9 + 1e9 }),
    attributes,
    ...(status === undefined ? {} : { status }),
  });
}

const ERROR = { code: 2 };
const agent = (id: string, start: number, end: number, parent?: string, status?: unknown) => otel(id, "invoke_agent a", { "gen_ai.operation.name": "invoke_agent" }, start, end, parent, status);
const chat = (id: string, start: number, end: number | null, parent?: string, tokens: [number, number] = [10, 5], status?: unknown) =>
  otel(id, "chat m", { "gen_ai.operation.name": "chat", "gen_ai.request.model": "claude-haiku-5-5", "gen_ai.usage.input_tokens": tokens[0], "gen_ai.usage.output_tokens": tokens[1] }, start, end, parent, status);
const tool = (id: string, name: string, start: number, end: number, parent?: string, status?: unknown) => otel(id, `execute_tool ${name}`, { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name }, start, end, parent, status);
const post = (id: string, code: number, start: number, end: number | null, parent?: string) =>
  otel(id, "POST", { "http.request.method": "POST", "url.full": "https://api.anthropic.com/v1/messages", "http.response.status_code": code, ...(code >= 400 ? { "error.type": String(code) } : {}) }, start, end, parent, code >= 400 ? ERROR : undefined);
const chain = (id: string, start: number, end: number, parent?: string) => otel(id, "RunnableSequence", { "openinference.span.kind": "CHAIN" }, start, end, parent);

describe("no-error-unhandled: an error inside a call that then succeeded (5.1)", () => {
  /** The reviewer's run in this file's helpers, with an agent span around it. */
  const reviewerRun = [agent("s0", 0, 8), chat("s1", 0, 1, "s0", [10, 5]), tool("s2", "lookup", 1.1, 1.2, "s0"), chat("s3", 2, 7, "s0", [20, 5]), post("s4", 429, 2, 2.5, "s3"), post("s5", 200, 4, 6.9, "s3")];

  it("passes the run: the final LLM call retried a 429 and succeeded", async () => {
    const loaded = parse(reviewerRun);
    expect(loaded.errors).toEqual([]);
    const v = await check("no-error-unhandled", undefined, loaded);
    expect(v).toMatchObject({ status: "pass", message: "1 error, inside a call that then succeeded", details: { erroredSpans: 1, unhandled: [], handledInsideCall: 1 } });
  });

  it("passes the reviewer's repro file as it is", async () => {
    const loaded = parse(REVIEWER_RETRY);
    expect(loaded.errors).toEqual([]);
    expect(await check("no-error-unhandled", undefined, loaded)).toMatchObject({ status: "pass", message: "1 error, inside a call that then succeeded" });
  });

  it("passes a 429 inside an outer LLM span (two instrumentation layers), and one inside a tool that succeeded", async () => {
    const layered = [chat("o", 0, 5), otel("i", "ChatCompletion", { "openinference.span.kind": "LLM" }, 0.1, 1, "o", ERROR), chat("i2", 1.5, 4.9, "o")];
    expect(await check("no-error-unhandled", undefined, parse(layered))).toMatchObject({ status: "pass", message: "1 error, inside a call that then succeeded" });
    const inTool = [chat("c", 0, 1), tool("t", "fetch_page", 2, 6), post("p", 503, 2.1, 3, "t"), post("p2", 200, 3.5, 5.9, "t")];
    expect(await check("no-error-unhandled", undefined, parse(inTool))).toMatchObject({ status: "pass", message: "1 error, inside a call that then succeeded" });
  });

  it("reaches the call through other spans, such as a chain span between them", async () => {
    const lines = [chat("c", 0, 5), chain("x", 0.5, 4, "c"), post("p", 429, 1, 2, "x")];
    expect(await check("no-error-unhandled", undefined, parse(lines))).toMatchObject({ status: "pass" });
  });

  it("words a mix of errors handled inside a call and by a later LLM call", async () => {
    const lines = [chat("c1", 0, 3), post("p", 429, 0.5, 1, "c1"), tool("t", "lookup", 4, 5, undefined, ERROR), chat("c2", 6, 7)];
    expect(await check("no-error-unhandled", undefined, parse(lines))).toMatchObject({ status: "pass", message: "2 errors: 1 inside a call that then succeeded, 1 followed by an LLM call" });
    const two = [chat("c1", 0, 3), post("p1", 429, 0.5, 1, "c1"), post("p2", 529, 1.2, 1.5, "c1")];
    expect(await check("no-error-unhandled", undefined, parse(two))).toMatchObject({ status: "pass", message: "2 errors, each inside a call that then succeeded" });
  });

  it("still fails when the call around the error failed too", async () => {
    const lines = [chat("c", 0, 5, undefined, [10, 5], ERROR), post("p", 429, 1, 2, "c")];
    const v = await check("no-error-unhandled", undefined, parse(lines));
    expect(v.status).toBe("fail");
    expect(v.details?.unhandled).toHaveLength(2);
  });

  it("still fails when the call around the error ends with it, not after it, or has no end time", async () => {
    const sameEnd = [chat("c", 0, 2), post("p", 429, 1, 2, "c")];
    expect(await check("no-error-unhandled", undefined, parse(sameEnd))).toMatchObject({ status: "fail", message: "POST failed (429) and the trace ends there" });
    const noEnd = [chat("c", 0, null), post("p", 429, 1, 2, "c")];
    expect(await check("no-error-unhandled", undefined, parse(noEnd))).toMatchObject({ status: "fail" });
  });

  it("still fails a telemetry export that failed after the last model call (the trace ends on an error)", async () => {
    const lines = [agent("a", 0, 9), chat("c", 1, 2, "a"), post("x", 401, 3, 4, "a")];
    expect(await check("no-error-unhandled", undefined, parse(lines))).toMatchObject({ status: "fail", message: "POST failed (401) and the trace ends there" });
  });

  it("still fails an errored agent span or root span, even inside a call span that succeeded", async () => {
    const root = [agent("a", 0, 9, undefined, ERROR), chat("c", 1, 2, "a")];
    expect(await check("no-error-unhandled", undefined, parse(root))).toMatchObject({ status: "fail", message: "invoke_agent a failed (error) and the trace ends there" });
    const subagent = [tool("t", "research", 0, 9), agent("a", 1, 8, "t", ERROR), chat("c", 2, 3, "a")];
    expect(await check("no-error-unhandled", undefined, parse(subagent))).toMatchObject({ status: "fail", message: "invoke_agent a failed (error) and the trace ends there" });
  });

  it("still fails a tool error with no later LLM call: an agent span or an LLM span around it does not handle it", async () => {
    const inAgent = [agent("a", 0, 9), chat("c", 1, 2, "a"), tool("t", "book", 3, 4, "a", ERROR)];
    expect(await check("no-error-unhandled", undefined, parse(inAgent))).toMatchObject({ status: "fail", message: "book failed (error) and the trace ends there" });
    const inLlm = [chat("c", 0, 9), tool("t", "book", 3, 4, "c", ERROR)];
    expect(await check("no-error-unhandled", undefined, parse(inLlm))).toMatchObject({ status: "fail", message: "book failed (error) and the trace ends there" });
  });

  it("does not look past an agent span: an error inside a subagent must be handled within it", async () => {
    const lines = [tool("t", "research", 0, 9), agent("a", 1, 8, "t"), chat("c", 2, 3, "a"), post("p", 500, 4, 5, "a")];
    expect(await check("no-error-unhandled", undefined, parse(lines))).toMatchObject({ status: "fail", message: "POST failed (500) and the trace ends there" });
  });

  it("a tool error inside a tool that succeeded was handled by that tool", async () => {
    const lines = [chat("c", 0, 1), tool("outer", "deploy", 2, 9), tool("inner", "upload", 3, 4, "outer", ERROR)];
    expect(await check("no-error-unhandled", undefined, parse(lines))).toMatchObject({ status: "pass", message: "1 error, inside a call that then succeeded" });
  });

  it("stops at a cycle of parent ids", async () => {
    const span = (id: string, kind: TraceSpan["kind"], extra: Partial<TraceSpan>): TraceSpan => ({ id, kind, name: id, startMs: 0, endMs: 1, ...extra });
    const trace: Trace = { id: "t", format: "otel-genai", spans: [span("p", "other", { parentId: "x", error: "boom" }), span("x", "other", { parentId: "p" })] };
    expect(await check("no-error-unhandled", undefined, { traces: [trace], errors: [] })).toMatchObject({ status: "fail" });
  });
});

describe("nested LLM spans count as one call (5.2)", () => {
  const oi = (id: string, name: string, start: number, end: number, parent?: string, tokens?: [number, number], model = "gpt-4o-mini") =>
    otel(id, name, { "openinference.span.kind": "LLM", "llm.model_name": model, ...(tokens ? { "llm.token_count.prompt": tokens[0], "llm.token_count.completion": tokens[1] } : {}) }, start, end, parent);

  it("passes the reviewer's budgets: 1 LLM call and 120 tokens, with a note", async () => {
    const loaded = parse(REVIEWER_NESTED);
    expect(loaded.errors).toEqual([]);
    expect(loaded.notes).toEqual(["1 LLM span holds one LLM span that records the same call (two instrumentation layers, such as a framework and the provider SDK), so the call was counted once"]);
    expect(await check("step-budget", 1, loaded)).toMatchObject({ status: "pass", details: { llm_calls: 1 } });
    expect(await check("token-budget", 150, loaded)).toMatchObject({ status: "pass", details: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } });
    const usage = usageFromTraces(loaded.traces, 0);
    expect([usage.llmCalls, usage.inputTokens, usage.outputTokens]).toEqual([1, 100, 20]);
  });

  it("gives 1 call and 120 tokens for the reviewer's repro as a file, through loadTraces", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-r12-nested-"));
    writeFileSync(join(dir, "nested.jsonl"), REVIEWER_NESTED.join("\n"));
    const loaded = await loadTraces(["nested.jsonl"], dir);
    expect(loaded.errors).toEqual([]);
    expect(loaded.notes).toHaveLength(1);
    expect(usageFromTraces(loaded.traces, 0)).toMatchObject({ llmCalls: 1, inputTokens: 100, outputTokens: 20 });
  });

  it("keeps the inner span's counts, or the outer's when only the outer has them, and never adds them", () => {
    const innerOnly = llmCallsOf(parse([oi("o", "ChatOpenAI", 0, 2), oi("i", "ChatCompletion", 0.1, 1.9, "o", [100, 20])]).traces);
    expect(innerOnly.calls.map((c) => [c.id, c.inputTokens, c.outputTokens])).toEqual([["i", 100, 20]]);
    const outerOnly = llmCallsOf(parse([oi("o", "ChatOpenAI", 0, 2, undefined, [100, 20]), oi("i", "ChatCompletion", 0.1, 1.9, "o")]).traces);
    expect(outerOnly.calls.map((c) => [c.id, c.inputTokens, c.outputTokens])).toEqual([["i", 100, 20]]);
    expect(outerOnly.folded).toBe(1);
  });

  it("takes the input count with its cache parts from one span, and fills in a model the inner span lacks", () => {
    const span = (id: string, extra: Partial<TraceSpan>): TraceSpan => ({ id, kind: "llm", name: id, startMs: 0, endMs: 1, ...extra });
    const trace: Trace = {
      id: "t",
      format: "otel-genai",
      spans: [span("o", { model: "claude-haiku-5-5", provider: "anthropic", inputTokens: 1000, cacheReadTokens: 800, outputTokens: 50 }), span("i", { parentId: "o", cacheWriteTokens: 5, outputTokens: 50 })],
    };
    const [call] = llmCalls(trace).calls;
    expect(call).toMatchObject({ id: "i", model: "claude-haiku-5-5", provider: "anthropic", inputTokens: 1000, cacheReadTokens: 800, outputTokens: 50 });
    expect(call?.cacheWriteTokens).toBeUndefined();
    expect(trace.spans[1]).not.toHaveProperty("model");
  });

  it("counts both, with a note, when an outer span and its one LLM span give different token counts", async () => {
    const loaded = parse([oi("o", "ChatOpenAI", 0, 2, undefined, [1000, 500]), oi("i", "ChatCompletion", 0.1, 1.9, "o", [10, 5])]);
    expect(loaded.notes).toEqual(["1 LLM span holds one LLM span with different token counts, so markscheme cannot tell whether they record the same call, and both were counted"]);
    expect(await check("step-budget", 1, loaded)).toMatchObject({ status: "fail", message: "2 LLM calls, over the budget of 1" });
    expect(await check("token-budget", 1500, loaded)).toMatchObject({ status: "fail", details: { totalTokens: 1515 } });
  });

  it("folds a chain of three layers into one call, through other spans too", () => {
    const lines = [oi("a", "Outer", 0, 9, undefined, [100, 20]), chain("x", 0.5, 8.5, "a"), oi("b", "Middle", 1, 8, "x"), oi("c", "Inner", 2, 7, "b", [100, 20])];
    const r = llmCallsOf(parse(lines).traces);
    expect(r.calls.map((c) => c.id)).toEqual(["c"]);
    expect([r.folded, r.conflicting]).toEqual([2, 0]);
  });

  it("stops a chain at the first span whose counts differ, which then counts on its own", () => {
    const lines = [oi("a", "Outer", 0, 9, undefined, [500, 90]), oi("b", "Middle", 1, 8, "a"), oi("c", "Inner", 2, 7, "b", [100, 20])];
    const r = llmCallsOf(parse(lines).traces);
    expect(r.calls.map((c) => [c.id, c.inputTokens, c.outputTokens])).toEqual([
      ["a", 500, 90],
      ["c", 100, 20],
    ]);
    expect([r.folded, r.conflicting]).toEqual([1, 1]);
  });

  it("keeps sequential LLM calls inside an agent span (siblings) as separate calls", async () => {
    const loaded = parse([agent("a", 0, 9), chat("c1", 1, 2, "a"), chat("c2", 3, 4, "a"), chat("c3", 5, 6, "a")]);
    expect(loaded.notes).toBeUndefined();
    expect(await check("step-budget", 3, loaded)).toMatchObject({ status: "pass", details: { llm_calls: 3 } });
    expect(usageFromTraces(loaded.traces, 0)).toMatchObject({ llmCalls: 3, inputTokens: 30, outputTokens: 15 });
  });

  it("does not fold an LLM span that holds two LLM spans: all three count", () => {
    const r = llmCallsOf(parse([chat("o", 0, 9, undefined, [10, 5]), chat("i1", 1, 2, "o"), chat("i2", 3, 4, "o")]).traces);
    expect(r.calls.map((c) => c.id)).toEqual(["o", "i1", "i2"]);
    expect([r.folded, r.conflicting]).toEqual([0, 0]);
  });

  it("does not fold through a tool or agent span: a subagent's calls are calls of their own", () => {
    const viaTool = llmCallsOf(parse([chat("c", 0, 9), tool("t", "ask_expert", 1, 8, "c"), chat("s", 2, 3, "t")]).traces);
    expect(viaTool.calls.map((c) => c.id)).toEqual(["c", "s"]);
    const viaAgent = llmCallsOf(parse([chat("c", 0, 9), agent("a", 1, 8, "c"), chat("s", 2, 3, "a")]).traces);
    expect(viaAgent.calls.map((c) => c.id)).toEqual(["c", "s"]);
  });

  it("gives an agent nothing by nesting: hidden spans are only exact duplicates of a counted one", async () => {
    // A big call made the parent of a small one: both count, since their counts differ.
    const hidden = parse([chat("big", 0, 9, undefined, [90_000, 9_000]), chat("small", 1, 2, "big", [10, 5])]);
    expect(usageFromTraces(hidden.traces, 0)).toMatchObject({ llmCalls: 2, inputTokens: 90_010, outputTokens: 9_005 });
    // An outer span with usage over an inner one without: the outer's usage counts.
    const noInnerUsage = parse([chat("big", 0, 9, undefined, [90_000, 9_000]), otel("i", "chat m", { "gen_ai.operation.name": "chat" }, 1, 2, "big")]);
    expect(await check("token-budget", 1000, noInnerUsage)).toMatchObject({ status: "fail", details: { totalTokens: 99_000 } });
    // Many calls under one: none is dropped.
    const fan = parse([chat("o", 0, 9), ...Array.from({ length: 5 }, (_, i) => chat(`c${i}`, i + 1, i + 1.5, "o"))]);
    expect(await check("step-budget", 5, fan)).toMatchObject({ status: "fail", message: "6 LLM calls, over the budget of 5" });
  });

  it("matches parents within a trace only, and survives cycles and self-parents", () => {
    const span = (id: string, extra: Partial<TraceSpan> = {}): TraceSpan => ({ id, kind: "llm", name: id, startMs: 0, endMs: 1, inputTokens: 1, outputTokens: 1, ...extra });
    const t1: Trace = { id: "t1", format: "otel-genai", spans: [span("a")] };
    const t2: Trace = { id: "t2", format: "otel-genai", spans: [span("b", { parentId: "a" })] };
    expect(llmCallsOf([t1, t2]).calls).toHaveLength(2);
    const cycle: Trace = { id: "t", format: "otel-genai", spans: [span("x", { parentId: "y" }), span("y", { parentId: "x" }), span("z", { parentId: "z" })] };
    expect(llmCalls(cycle)).toMatchObject({ folded: 0, conflicting: 0 });
    expect(llmCalls(cycle).calls.map((c) => c.id)).toEqual(["x", "y", "z"]);
  });

  it("folds a long chain in linear time", () => {
    const n = 50_000;
    const spans: TraceSpan[] = Array.from({ length: n }, (_, i) => ({ id: `s${i}`, kind: "llm", name: "chat", startMs: i, endMs: 2 * n - i, ...(i === 0 ? {} : { parentId: `s${i - 1}` }) }));
    const started = performance.now();
    const r = llmCalls({ id: "t", format: "otel-genai", spans });
    expect(performance.now() - started).toBeLessThan(2000);
    expect([r.calls.length, r.folded]).toEqual([1, n - 1]);
  });

  it("finds no nested LLM spans in the real fixtures and the bundled examples", () => {
    const files = [
      ...readdirSync(join(ROOT, "tests/fixtures/traces")).map((f) => join(ROOT, "tests/fixtures/traces", f)),
      ...["claude-code/session.jsonl", "otel/envelope.json", "otel/good-booking.jsonl", "otel/looping.jsonl"].map((f) => join(ROOT, "examples/traces", f)),
    ].filter((f) => /\.jsonl?$/.test(f));
    expect(files.length).toBeGreaterThanOrEqual(11);
    for (const f of files) {
      const { traces } = parseTraceText(readFileSync(f, "utf8"), f);
      const llm = traces.flatMap((t) => t.spans).filter((s) => s.kind === "llm");
      expect(llmCallsOf(traces).calls, f).toEqual(llm);
      expect(nestedLlmNotes(traces), f).toEqual([]);
    }
  });

  it("leaves the Vercel AI SDK shape alone: the outer generateText span is an agent span", () => {
    const vercel = (id: string, op: string, start: number, end: number, parent?: string, extra: Record<string, unknown> = {}) => otel(id, op, { "ai.operationId": op, ...extra }, start, end, parent);
    const lines = [
      vercel("g", "ai.generateText", 0, 9, undefined, { "ai.usage.promptTokens": 30, "ai.usage.completionTokens": 10 }),
      vercel("d1", "ai.generateText.doGenerate", 1, 2, "g", { "ai.usage.promptTokens": 10, "ai.usage.completionTokens": 5 }),
      vercel("d2", "ai.generateText.doGenerate", 3, 4, "g", { "ai.usage.promptTokens": 20, "ai.usage.completionTokens": 5 }),
    ];
    expect(usageFromTraces(parse(lines).traces, 0)).toMatchObject({ llmCalls: 2, inputTokens: 30, outputTokens: 10 });
  });

  it("folds OpenLLMetry's LangChain span over its OpenAI span", () => {
    const ol = (id: string, name: string, start: number, end: number, parent?: string) =>
      otel(id, name, { "llm.request.type": "chat", "gen_ai.request.model": "gpt-4o-mini", "gen_ai.usage.input_tokens": 100, "gen_ai.usage.output_tokens": 20 }, start, end, parent);
    const loaded = parse([ol("lc", "ChatOpenAI.chat", 0, 2), ol("oa", "openai.chat", 0.1, 1.9, "lc")]);
    expect(loaded.errors).toEqual([]);
    expect(usageFromTraces(loaded.traces, 0)).toMatchObject({ llmCalls: 1, inputTokens: 100, outputTokens: 20 });
  });
});

describe("Agent SDK result line with is_error: true (5.3)", () => {
  const assistant = JSON.stringify({ type: "assistant", session_id: "sdk-1", parent_tool_use_id: null, message: { id: "m1", model: "claude-haiku-5-5", content: [{ type: "text", text: "Working" }], usage: { input_tokens: 5, output_tokens: 6 } } });
  const result = (extra: Record<string, unknown>) => JSON.stringify({ type: "result", session_id: "sdk-1", uuid: "r1", num_turns: 3, ...extra });

  it("fails a run that the SDK reports as failed (error_max_turns)", async () => {
    const loaded = parse([assistant, result({ subtype: "error_max_turns", is_error: true })], "sdk.jsonl");
    expect(loaded.errors).toEqual([]);
    expect(loaded.traces).toHaveLength(1);
    expect(loaded.traces[0]?.spans.map((s) => [s.kind, s.name, s.error ?? null])).toEqual([
      ["llm", "chat claude-haiku-5-5", null],
      ["agent", "agent_result", "error_max_turns"],
    ]);
    expect(await check("no-error-unhandled", undefined, loaded)).toMatchObject({ status: "fail", message: "agent_result failed (error_max_turns) and the trace ends there" });
    expect(await check("step-budget", 1, loaded)).toMatchObject({ status: "pass" });
  });

  it("words the error from the result text or the errors list, leaving out the subtype success", () => {
    const errorOf = (extra: Record<string, unknown>) => parse([result({ is_error: true, ...extra })]).traces[0]?.spans[0]?.error;
    expect(errorOf({ subtype: "success", result: "API Error: 500 Internal server error" })).toBe("API Error: 500 Internal server error");
    expect(errorOf({ subtype: "error_during_execution", errors: ["", "tool crashed"] })).toBe("error_during_execution: tool crashed");
    expect(errorOf({})).toBe("agent run failed");
  });

  it("adds nothing for a result line without is_error: true, and one span for a repeated line", () => {
    expect(parse([assistant, result({ subtype: "success", is_error: false })]).traces[0]?.spans).toHaveLength(1);
    expect(parse([assistant, result({ subtype: "success" })]).traces[0]?.spans).toHaveLength(1);
    const repeated = parse([assistant, result({ subtype: "error_max_turns", is_error: true }), result({ subtype: "error_max_turns", is_error: true })]);
    expect(repeated.errors).toEqual([]);
    expect(repeated.traces[0]?.spans).toHaveLength(2);
  });
});
