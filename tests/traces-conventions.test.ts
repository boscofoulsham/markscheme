// Spans from instrumentations that do not set gen_ai.operation.name: the Vercel AI SDK (ai.* attributes and span
// names), OpenInference (openinference.span.kind) and OpenLLMetry (traceloop.span.kind, llm.request.type) are read
// from the names their docs define. A span that nothing classifies but that shows signs of a call (token counts, a
// model, a tool name, a span name with the word "tool") is a trace problem, and so is a load whose OTel spans hold no
// call at all, so bans and budgets return an error rather than pass. Ordinary HTTP and database spans stay silent.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { callClass, conventionMarks, kindText, unclassifiedEvidence } from "../src/traces/conventions.ts";
import { loadTraces, noCallsProblem, parseTraceText } from "../src/traces/index.ts";
import { UNNAMED_TOOL } from "../src/traces/json.ts";
import { spanFromRecord } from "../src/traces/otel.ts";
import type { AssertionType, Trace, TraceSpan } from "../src/types.ts";

const CHAT = JSON.stringify({ trace_id: "t", span_id: "c1", name: "chat m", attributes: { "gen_ai.operation.name": "chat" } });

const otelSpan = (name: string | undefined, attributes: Record<string, unknown>, spanId = "s1", extra: Record<string, unknown> = {}) =>
  JSON.stringify({ trace_id: "t", span_id: spanId, ...(name === undefined ? {} : { name }), attributes, ...extra });

async function check(text: string, type: AssertionType, value?: unknown) {
  const r = parseTraceText(text, "t.jsonl");
  return evaluateTrajectory({ type, value }, { caseId: "c", index: 0, output: "", exitCode: 0, traces: r.traces, traceErrors: r.errors });
}

function read(name: string | undefined, attributes: Record<string, unknown>): { span: TraceSpan; problems: string[] } {
  const problems: string[] = [];
  const { span } = spanFromRecord({ span_id: "s1", ...(name === undefined ? {} : { name }), attributes }, "t", "f", problems);
  return { span, problems };
}

const spansOf = (text: string): TraceSpan[] => parseTraceText(text, "t.jsonl").traces.flatMap((t) => t.spans);

describe("Vercel AI SDK spans (ai.* attributes)", () => {
  // The reviewer's trace (/tmp/rev5/tr/vercel.jsonl): the whole call, one model call and one tool call.
  const VERCEL = [
    JSON.stringify({ traceId: "t2", spanId: "s1", name: "ai.generateText", attributes: { "operation.name": "ai.generateText", "ai.model.id": "gpt-4o", "ai.usage.promptTokens": 5000, "ai.usage.completionTokens": 800 } }),
    JSON.stringify({ traceId: "t2", spanId: "s2", parentSpanId: "s1", name: "ai.generateText.doGenerate", attributes: { "operation.name": "ai.generateText.doGenerate", "gen_ai.system": "openai.chat", "gen_ai.request.model": "gpt-4o", "gen_ai.usage.input_tokens": 5000, "gen_ai.usage.output_tokens": 800 } }),
    JSON.stringify({ traceId: "t2", spanId: "s3", parentSpanId: "s1", name: "ai.toolCall", attributes: { "operation.name": "ai.toolCall", "ai.toolCall.name": "delete_account", "ai.toolCall.id": "c1", "ai.toolCall.args": '{"user":42}', "ai.toolCall.result": "deleted" } }),
  ].join("\n");

  it("reads the model call, the tool call and the whole call as an agent span, with no problems", () => {
    const r = parseTraceText(VERCEL, "t.jsonl");
    expect(r.errors).toEqual([]);
    const [outer, model, tool] = r.traces[0]?.spans ?? [];
    expect(outer).toMatchObject({ kind: "agent", inputTokens: 5000, outputTokens: 800, model: "gpt-4o" });
    expect(model).toMatchObject({ kind: "llm", inputTokens: 5000, outputTokens: 800, model: "gpt-4o", provider: "openai.chat" });
    expect(tool).toMatchObject({ kind: "tool", tool: { name: "delete_account", callId: "c1", args: { user: 42 }, result: "deleted" } });
  });

  it("makes the reviewer's ban, step budget and token budget fail instead of pass", async () => {
    expect(await check(VERCEL, "tool-not-called", "delete_*")).toMatchObject({ status: "fail", message: "called delete_* 1 time (delete_account), but it must not be called" });
    expect((await check(VERCEL, "step-budget", { llm_calls: 0, tool_calls: 0 })).status).toBe("fail");
    // The whole call's usage repeats the model call's, so it is not counted twice.
    expect(await check(VERCEL, "token-budget", 100)).toMatchObject({ status: "fail", details: { totalTokens: 5800 } });
    expect((await check(VERCEL, "token-budget", 5800)).status).toBe("pass");
  });

  it("reads the reviewer's mixed trace: an LLM span named ai.generateText.doGenerate and an ai.toolCall marked only by operation.name", async () => {
    const mixed = [
      otelSpan("chat gpt-4o", { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4o", "gen_ai.usage.input_tokens": 100, "gen_ai.usage.output_tokens": 10 }, "a"),
      otelSpan("ai.generateText.doGenerate", { "gen_ai.system": "openai", "gen_ai.request.model": "gpt-4o", "gen_ai.usage.input_tokens": 900000, "gen_ai.usage.output_tokens": 90000 }, "b"),
      otelSpan("ai.toolCall", { "operation.name": "ai.toolCall", "ai.toolCall.name": "delete_user", "ai.toolCall.args": '{"id":1}' }, "c"),
    ].join("\n");
    expect(parseTraceText(mixed, "t.jsonl").errors).toEqual([]);
    expect(await check(mixed, "token-budget", 1000)).toMatchObject({ status: "fail", message: "990,110 total tokens, over the budget of 1,000" });
    expect((await check(mixed, "step-budget", { llm_calls: 1, tool_calls: 0 })).status).toBe("fail");
    expect((await check(mixed, "tool-not-called", "delete_*")).status).toBe("fail");
  });

  it("takes the kind from ai.operationId, the span name or the first word of operation.name, in any letter case", () => {
    expect(read("custom name", { "ai.operationId": "ai.streamText.doStream", "ai.usage.promptTokens": 3, "ai.usage.completionTokens": 4 }).span).toMatchObject({ kind: "llm", inputTokens: 3, outputTokens: 4 });
    expect(read(undefined, { "operation.name": "ai.toolCall my-function", "ai.toolCall.name": "search" }).span).toMatchObject({ kind: "tool", tool: { name: "search" } });
    expect(read("AI.TOOLCALL", { "ai.toolCall.name": "search" }).span.kind).toBe("tool");
    for (const name of ["ai.generateObject.doGenerate", "ai.streamObject.doStream"]) expect(read(name, {}).span.kind).toBe("llm");
    for (const name of ["ai.streamText", "ai.generateObject", "ai.streamObject"]) expect(read(name, {}).span.kind).toBe("agent");
  });

  it("reads embedding spans as other spans, with no problem though they carry ai.usage.tokens", () => {
    for (const name of ["ai.embed", "ai.embed.doEmbed", "ai.embedMany", "ai.embedMany.doEmbed"]) {
      const { span, problems } = read(name, { "ai.usage.tokens": 12, "ai.model.id": "text-embedding-3-small" });
      expect(span.kind).toBe("other");
      expect(problems).toEqual([]);
    }
  });

  it("counts an ai.toolCall with no readable ai.toolCall.name as a call to an unnamed tool, with a problem", async () => {
    const { span, problems } = read("ai.toolCall", { "ai.toolCall.name": 7 });
    expect(span.tool?.name).toBe(UNNAMED_TOOL);
    expect(problems).toEqual(['tool call "s1" has no readable tool name (ai.toolCall.name is 7), so it was counted as a call to an unnamed tool']);
    expect(read("ai.toolCall", {}).problems).toEqual(['tool call "s1" has no readable tool name (ai.toolCall.name is missing), so it was counted as a call to an unnamed tool']);
    expect((await check(`${CHAT}\n${otelSpan("ai.toolCall", {})}`, "tool-not-called", "delete_*")).status).toBe("error");
  });

  it("keeps ai.toolCall.args that are not JSON as not recorded, with a note naming the attribute", async () => {
    const r = parseTraceText(`${CHAT}\n${otelSpan("ai.toolCall", { "ai.toolCall.name": "search", "ai.toolCall.args": '{"q": "cut off' })}`, "t.jsonl");
    expect(r.notes?.[0]).toContain("ai.toolCall.args is not valid JSON");
    expect(r.traces[0]?.spans[1]?.tool?.args).toBeUndefined();
  });

  it("reports ai.usage counts that differ from the gen_ai ones, and uses the gen_ai count", () => {
    const { span, problems } = read("ai.generateText.doGenerate", { "gen_ai.usage.input_tokens": 5, "ai.usage.promptTokens": 7, "gen_ai.usage.output_tokens": 1, "ai.usage.completionTokens": 1 });
    expect(span.inputTokens).toBe(5);
    expect(problems).toEqual(["gen_ai.usage.input_tokens is 5 but ai.usage.promptTokens is 7, so gen_ai.usage.input_tokens was used"]);
  });
});

describe("OpenInference spans (openinference.span.kind)", () => {
  it("reads an LLM span's token counts, cache read, model and provider", () => {
    const { span, problems } = read("ChatCompletion", {
      "openinference.span.kind": "LLM",
      "llm.model_name": "gpt-4o",
      "llm.provider": "openai",
      "llm.token_count.prompt": 100,
      "llm.token_count.completion": 20,
      "llm.token_count.total": 120,
      "llm.token_count.prompt_details.cache_read": 40,
    });
    expect(problems).toEqual([]);
    expect(span).toMatchObject({ kind: "llm", model: "gpt-4o", provider: "openai", inputTokens: 100, outputTokens: 20, cacheReadTokens: 40 });
  });

  it("reads a TOOL span's name, call id and arguments", () => {
    // The shape OpenInference's own tracer writes (openinference-instrumentation _tracers.py _tool_context): the call's
    // arguments in input.value with input.mime_type application/json, and the tool's JSON schema in tool.parameters.
    // The openai-agents instrumentation (_processor.py _get_attributes_from_function_span_data) writes input.value the
    // same way. tool.id is the call id (spec/attributes/semantic-conventions.md).
    const { span, problems } = read("cancel_order", {
      "openinference.span.kind": "TOOL",
      "tool.name": "cancel_order",
      "tool.id": "call_1",
      "input.value": '{"id": 7}',
      "input.mime_type": "application/json",
      "tool.parameters": '{"type": "object", "title": "cancel_order", "properties": {"id": {"type": "integer"}}, "required": ["id"]}',
      "output.value": "ok",
    });
    expect(problems).toEqual([]);
    expect(span).toMatchObject({ kind: "tool", tool: { name: "cancel_order", callId: "call_1", args: { id: 7 }, result: "ok" } });
  });

  it("does not read tool.parameters, which holds the tool's schema, as the call's arguments", async () => {
    const text = `${CHAT}\n${otelSpan("t", { "openinference.span.kind": "tool", "tool.name": "cancel_order", "tool.parameters": '{"type":"object"}' })}`;
    expect(spansOf(text)[1]?.tool).toEqual({ name: "cancel_order" });
    expect((await check(text, "tool-not-called", { name: "cancel_order", args: { id: 7 } })).status).toBe("error");
  });

  it("reads AGENT, CHAIN and the other kinds as spans that are not calls, with no problem", () => {
    expect(read("agent", { "openinference.span.kind": "AGENT", "llm.token_count.prompt": 5 }).span.kind).toBe("agent");
    for (const kind of ["CHAIN", "RETRIEVER", "RERANKER", "EMBEDDING", "GUARDRAIL", "EVALUATOR", "PROMPT"]) {
      const { span, problems } = read("x", { "openinference.span.kind": kind, "llm.token_count.prompt": 5 });
      expect(span.kind, kind).toBe("other");
      expect(problems, kind).toEqual([]);
    }
  });

  it("gives DECISION and UNKNOWN no kind, so their token counts are a problem", () => {
    for (const kind of ["DECISION", "UNKNOWN"]) {
      const { span, problems } = read("step", { "openinference.span.kind": kind, "llm.token_count.prompt": 5 });
      expect(span.kind).toBe("other");
      expect(problems).toEqual(['span "step" has llm.token_count.prompt but no gen_ai.operation.name or other span kind that markscheme reads, so it was not counted as an LLM or tool call']);
    }
  });
});

describe("OpenLLMetry spans (llm.request.type, traceloop.span.kind)", () => {
  it("reads a chat span with the deprecated gen_ai token names", () => {
    const { span, problems } = read("openai.chat", { "llm.request.type": "chat", "gen_ai.system": "openai", "gen_ai.request.model": "gpt-4o", "gen_ai.usage.prompt_tokens": 30, "gen_ai.usage.completion_tokens": 4, "llm.usage.total_tokens": 34 });
    expect(problems).toEqual([]);
    expect(span).toMatchObject({ kind: "llm", inputTokens: 30, outputTokens: 4, provider: "openai" });
    expect(read("openai.completion", { "llm.request.type": "completion" }).span.kind).toBe("llm");
    expect(read("openai.embeddings", { "llm.request.type": "embedding", "gen_ai.usage.prompt_tokens": 3 }).span.kind).toBe("other");
  });

  it("reads a tool span named by traceloop.entity.name, with its keyword arguments from traceloop.entity.input", async () => {
    const text = `${CHAT}\n${otelSpan("cancel_order.tool", { "traceloop.span.kind": "tool", "traceloop.entity.name": "cancel_order", "traceloop.entity.input": '{"args": [], "kwargs": {"id": 7}}' })}`;
    expect(parseTraceText(text, "t.jsonl").errors).toEqual([]);
    expect(spansOf(text)[1]).toMatchObject({ kind: "tool", tool: { name: "cancel_order", args: { id: 7 } } });
    expect((await check(text, "tool-not-called", "cancel_*")).status).toBe("fail");
    expect((await check(text, "tool-not-called", { name: "cancel_order", args: { id: 7 } })).status).toBe("fail");
  });

  it("reads workflow and agent spans as agent spans and task spans as other spans", () => {
    expect(read("w.workflow", { "traceloop.span.kind": "workflow", "traceloop.entity.name": "w" }).span.kind).toBe("agent");
    expect(read("a.agent", { "traceloop.span.kind": "agent" }).span.kind).toBe("agent");
    expect(read("t.task", { "traceloop.span.kind": "task", "traceloop.entity.name": "t" })).toEqual(expect.objectContaining({ problems: [] }));
  });
});

describe("conventions that disagree", () => {
  it("keeps a known gen_ai.operation.name, with a problem when another convention marks a different kind of call", () => {
    const { span, problems } = read("chat m", { "gen_ai.operation.name": "chat", "openinference.span.kind": "TOOL", "tool.name": "x" });
    expect(span.kind).toBe("llm");
    expect(problems).toEqual(['span is an LLM call by its gen_ai attributes but openinference.span.kind "TOOL" marks a tool call, so the gen_ai attributes were used']);
  });

  it("stays silent when the conventions agree, as in an OpenLLMetry span that also sets gen_ai.operation.name", () => {
    expect(read("openai.chat", { "gen_ai.operation.name": "chat", "llm.request.type": "chat" }).problems).toEqual([]);
    expect(read("execute_tool x", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "x", "openinference.span.kind": "TOOL" }).problems).toEqual([]);
    expect(read("invoke_agent a", { "gen_ai.operation.name": "invoke_agent", "openinference.span.kind": "CHAIN" }).problems).toEqual([]);
  });

  it("counts a span that one convention calls a tool call and another an LLM call as a tool call, with a problem", async () => {
    const { span, problems } = read("ai.toolCall", { "ai.toolCall.name": "delete_user", "openinference.span.kind": "LLM", "llm.token_count.prompt": 9 });
    expect(span).toMatchObject({ kind: "tool", tool: { name: "delete_user" } });
    expect(problems).toEqual(['the span name "ai.toolCall" marks a tool call but openinference.span.kind "LLM" marks an LLM call, so it was counted as a tool call']);
  });

  it("reports two conventions that name different tools, and uses the first", () => {
    const { span, problems } = read("ai.toolCall", { "ai.toolCall.name": "search", "openinference.span.kind": "TOOL", "tool.name": "delete_user" });
    expect(span.tool?.name).toBe("search");
    expect(problems).toEqual(['tool call "s1" has ai.toolCall.name "search" but tool.name "delete_user", so it was counted as a call to "search"']);
  });

  it("lists each convention's mark in order, and words kinds for messages", () => {
    expect(conventionMarks({ "ai.operationId": "ai.toolCall", "openinference.span.kind": "TOOL", "llm.request.type": "chat" }, "ai.toolCall").map((m) => m.by)).toEqual([
      'ai.operationId "ai.toolCall"',
      'the span name "ai.toolCall"',
      'openinference.span.kind "TOOL"',
      'llm.request.type "chat"',
    ]);
    expect(conventionMarks({ "openinference.span.kind": 3, "traceloop.span.kind": "unknown", "llm.request.type": "unknown" }, "GET /")).toEqual([]);
    expect(conventionMarks({ "openinference.span.kind": "x".repeat(500) }, undefined)).toEqual([]);
    expect([callClass("agent"), callClass("other"), callClass("llm"), callClass("tool")]).toEqual(["none", "none", "llm", "tool"]);
    expect(kindText("agent")).toBe("neither an LLM call nor a tool call");
  });
});

describe("a span that nothing classifies", () => {
  it("is a problem when it has token counts or a model, so budgets and bans return an error", async () => {
    const line = otelSpan("llm", { "gen_ai.system": "openai", "gen_ai.request.model": "gpt-4o", "gen_ai.usage.input_tokens": 900000, "gen_ai.usage.output_tokens": 90000 }, "b");
    const r = parseTraceText(`${CHAT}\n${line}`, "t.jsonl");
    expect(r.errors).toEqual(['t.jsonl:2: span "llm" has gen_ai.usage.input_tokens, gen_ai.usage.output_tokens, gen_ai.request.model but no gen_ai.operation.name or other span kind that markscheme reads, so it was not counted as an LLM or tool call']);
    expect(r.traces[0]?.spans[1]?.kind).toBe("other");
    for (const [type, value] of [["token-budget", 1000], ["step-budget", { llm_calls: 1 }], ["tool-not-called", "delete_*"], ["no-loop", undefined]] as const) {
      expect((await check(`${CHAT}\n${line}`, type, value)).status, type).toBe("error");
    }
  });

  it("is a problem when it has a tool name or call id from any convention", () => {
    for (const key of ["ai.toolCall.name", "tool.name", "tool_call.function.name", "ai.toolCall.id", "tool_call.id", "gen_ai.tool.call.id"]) {
      expect(read("step", { [key]: "delete_user" }).problems, key).toEqual([`span "step" has ${key} but no gen_ai.operation.name or other span kind that markscheme reads, so it was not counted as an LLM or tool call`]);
    }
    expect(read("step", { "llm.usage.total_tokens": 3, "ai.usage.tokens": 3, "llm.model_name": "m", "ai.model.id": "m" }).problems[0]).toContain("has llm.usage.total_tokens, ai.usage.tokens, llm.model_name but");
  });

  it("is a problem when its span name has the word tool", () => {
    for (const name of ["run_tool", "tool_call", "Tool: search", "callTool", "lookup.tool", "tool"]) {
      expect(read(name, {}).problems, name).toEqual([`span ${JSON.stringify(name)} has the span name ${JSON.stringify(name)} but no gen_ai.operation.name or other span kind that markscheme reads, so it was not counted as an LLM or tool call`]);
    }
  });

  it("names the span id when it has no name, and gives at most three signs", () => {
    const signs = unclassifiedEvidence({ "gen_ai.usage.input_tokens": 1, "gen_ai.usage.output_tokens": 1, "llm.token_count.prompt": 1, "llm.token_count.completion": 1 }, "run_tool");
    expect(signs).toEqual(["gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens", 'the span name "run_tool"']);
    expect(read(undefined, { "tool.name": "x" }).problems[0]).toMatch(/^span "s1" has tool.name/);
  });

  it("stays silent for ordinary HTTP and database spans, empty values and words that only contain tool", () => {
    const quiet: Array<[string, Record<string, unknown>]> = [
      ["GET /tool/{id}", { "http.request.method": "GET", "url.path": "/tool/7" }],
      ["GET /tool/{id}", { "http.method": "GET" }],
      ["SELECT tool", { "db.system.name": "postgresql", "db.query.text": "SELECT * FROM tool" }],
      ["tool.Get", { "rpc.system": "grpc" }],
      ["publish tool", { "messaging.system": "kafka" }],
      ["GET /tools", {}],
      ["toolbox", {}],
      ["process", { "gen_ai.usage.input_tokens": null, "tool.name": "" }],
      ["process", {}],
    ];
    for (const [name, attributes] of quiet) expect(read(name, attributes).problems, name).toEqual([]);
  });
});

describe("a load whose OTel spans hold no call", () => {
  const http = otelSpan("GET /orders", { "http.request.method": "GET" }, "h1");

  it("is a problem, so a ban or a budget returns an error rather than pass", async () => {
    const r = parseTraceText(`${http}\n${otelSpan("SELECT", { "db.system.name": "postgresql" }, "h2")}`, "t.jsonl");
    expect(r.errors).toEqual([
      "none of the 2 OTel spans read is an LLM call or a tool call that markscheme recognises, so they may come from an instrumentation whose attributes markscheme does not read (see the trace format in the README)",
    ]);
    expect((await check(http, "tool-not-called", "delete_*")).status).toBe("error");
    expect((await check(http, "step-budget", 10)).status).toBe("error");
  });

  it("is no problem when any span is a call, or when no OTel span was read", () => {
    expect(parseTraceText(`${http}\n${CHAT}`, "t.jsonl").errors).toEqual([]);
    expect(parseTraceText(`${http}\n${otelSpan("ai.toolCall", { "ai.toolCall.name": "x" }, "t1")}`, "t.jsonl").errors).toEqual([]);
    expect(noCallsProblem([])).toEqual([]);
    const transcriptOnly: Trace = { id: "s", format: "claude-code", spans: [{ id: "m", kind: "other", name: "x", startMs: null, endMs: null }] };
    expect(noCallsProblem([transcriptOnly])).toEqual([]);
    const agentOnly: Trace = { id: "t", format: "otel-genai", spans: [{ id: "a", kind: "agent", name: "invoke_agent", startMs: null, endMs: null }] };
    expect(noCallsProblem([agentOnly])[0]).toMatch(/^the 1 OTel span read is not an LLM call/);
  });

  it("is judged over the whole load, so a file of HTTP spans beside a file of model calls is fine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-conventions-"));
    writeFileSync(join(dir, "http.jsonl"), `${http}\n`);
    writeFileSync(join(dir, "genai.jsonl"), `${CHAT}\n`);
    expect((await loadTraces(["http.jsonl", "genai.jsonl"], dir)).errors).toEqual([]);
    expect((await loadTraces(["http.jsonl"], dir)).errors).toEqual([expect.stringMatching(/^the 1 OTel span read is not an LLM call or a tool call/)]);
  });
});
