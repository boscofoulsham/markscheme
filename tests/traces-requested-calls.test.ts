// Tool calls that a model asked for, in all four OTel conventions markscheme reads: OTel GenAI gen_ai.output.messages,
// OpenInference llm.output_messages.<i>.message.tool_calls.<j>.tool_call.*, OpenLLMetry
// gen_ai.completion.<i>.tool_calls.<j>.* and the Vercel AI SDK's ai.response.toolCalls. Each must match a tool span
// (by call id, else by name and order in the same trace), or the load has a trace error, so bans and budgets cannot
// pass on a call that shows only as a request (review round 8, 5.1). Honest traces, where the tool ran, have none.
// Cache reads and writes are read in each convention's own names (review round 8, the cached-token nit).
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { parseTraceText } from "../src/traces/index.ts";
import { MAX_LINK_PROBLEMS } from "../src/traces/links.ts";
import { spanFromRecord } from "../src/traces/otel.ts";
import { requestedToolCalls } from "../src/traces/requests.ts";
import type { Trace, TraceSpan } from "../src/types.ts";

/** Nanoseconds for second `s` of the test traces. */
const at = (s: number) => String(1796810400000000000n + BigInt(s) * 1000000000n);

/** A flat span line in trace t1 that starts at second `start` (no time when undefined). */
function span(spanId: string, name: string, attributes: Record<string, unknown>, start?: number, traceId = "t1"): string {
  const times = start === undefined ? {} : { start_time_unix_nano: at(start), end_time_unix_nano: at(start + 1) };
  return JSON.stringify({ trace_id: traceId, span_id: spanId, name, ...times, attributes });
}

// The model calls of the reviewer's /tmp/rev8/oi traces: each asks for cancel_order with call id call_1.
const GEN_AI_CALL = (spanId = "s1", start = 0, id: string | null = "call_1", name = "cancel_order") =>
  span(spanId, "chat gpt-4o", { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4o", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", ...(id === null ? {} : { id }), name, arguments: { id: 7 } }] }]) }, start);
const OPENINFERENCE_CALL = (spanId = "s1", start = 0, id: string | null = "call_1", name = "cancel_order") =>
  span(
    spanId,
    "ChatCompletion",
    {
      "openinference.span.kind": "LLM",
      "llm.model_name": "gpt-4o",
      "llm.token_count.prompt": 100,
      "llm.token_count.completion": 20,
      "llm.output_messages.0.message.role": "assistant",
      ...(id === null ? {} : { "llm.output_messages.0.message.tool_calls.0.tool_call.id": id }),
      "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": name,
      "llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments": '{"id":7}',
    },
    start,
  );
const OPENLLMETRY_CALL = (spanId = "s1", start = 0, id: string | null = "call_1", name = "cancel_order") =>
  span(
    spanId,
    "openai.chat",
    {
      "llm.request.type": "chat",
      "gen_ai.system": "openai",
      "gen_ai.request.model": "gpt-4o",
      "gen_ai.usage.prompt_tokens": 100,
      "gen_ai.usage.completion_tokens": 20,
      "gen_ai.completion.0.role": "assistant",
      "gen_ai.completion.0.finish_reason": "tool_calls",
      ...(id === null ? {} : { "gen_ai.completion.0.tool_calls.0.id": id }),
      "gen_ai.completion.0.tool_calls.0.name": name,
      "gen_ai.completion.0.tool_calls.0.arguments": '{"id":7}',
    },
    start,
  );
const VERCEL_CALL = (spanId = "s1", start = 0, id = "call_1", name = "cancel_order") =>
  span(
    spanId,
    "ai.generateText.doGenerate",
    {
      "operation.name": "ai.generateText.doGenerate",
      "ai.operationId": "ai.generateText.doGenerate",
      "ai.model.id": "gpt-4o",
      "ai.usage.promptTokens": 100,
      "ai.usage.completionTokens": 20,
      "ai.response.finishReason": "tool-calls",
      // The AI SDK 4 shape (LanguageModelV1FunctionToolCall); from AI SDK 5 it is {toolCallId, toolName, input}.
      "ai.response.toolCalls": JSON.stringify([{ toolCallType: "function", toolCallId: id, toolName: name, args: '{"id":7}' }]),
    },
    start,
  );

// The tool span each convention writes when the tool runs.
const GEN_AI_TOOL = (spanId: string, start: number, id?: string, name = "cancel_order") =>
  span(spanId, `execute_tool ${name}`, { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, ...(id === undefined ? {} : { "gen_ai.tool.call.id": id }) }, start);
const OPENINFERENCE_TOOL = (spanId: string, start: number, id?: string, name = "cancel_order") =>
  span(spanId, name, { "openinference.span.kind": "TOOL", "tool.name": name, "input.value": '{"id":7}', "input.mime_type": "application/json", ...(id === undefined ? {} : { "tool_call.id": id }) }, start);
const OPENLLMETRY_TOOL = (spanId: string, start: number, name = "cancel_order") =>
  span(spanId, `${name}.tool`, { "traceloop.span.kind": "tool", "traceloop.entity.name": name, "traceloop.entity.input": JSON.stringify({ args: [], kwargs: { id: 7 } }) }, start);
const VERCEL_TOOL = (spanId: string, start: number, id: string, name = "cancel_order") =>
  span(spanId, "ai.toolCall", { "operation.name": "ai.toolCall", "ai.operationId": "ai.toolCall", "ai.toolCall.name": name, "ai.toolCall.id": id, "ai.toolCall.args": '{"id":7}' }, start);

async function check(lines: string[], value: unknown = "cancel_order", type: "tool-not-called" | "tool-called" | "step-budget" = "tool-not-called") {
  const parsed = parseTraceText(lines.join("\n"), "t.jsonl");
  const result = await evaluateTrajectory({ type, value }, { caseId: "c", index: 0, output: "", exitCode: null, traces: parsed.traces, traceErrors: parsed.errors });
  return { errors: parsed.errors, result, tools: toolSpans(parsed.traces) };
}

const toolSpans = (traces: Trace[]): TraceSpan[] => traces.flatMap((t) => t.spans).filter((s) => s.kind === "tool");

describe("a requested tool call with no tool span (the reviewer's /tmp/rev8/oi)", () => {
  const formats = [
    ["OTel GenAI", GEN_AI_CALL(), "gen_ai.output.messages"],
    ["OpenInference", OPENINFERENCE_CALL(), "llm.output_messages.0.message.tool_calls.0"],
    ["OpenLLMetry", OPENLLMETRY_CALL(), "gen_ai.completion.0.tool_calls.0"],
    ["Vercel AI SDK", VERCEL_CALL(), "ai.response.toolCalls"],
  ] as const;

  for (const [format, line, attribute] of formats) {
    it(`makes tool-not-called an error in ${format}`, async () => {
      const { errors, result, tools } = await check([line]);
      expect(errors).toEqual([
        `t.jsonl: span "s1" asks for a call to "cancel_order" in ${attribute} with id "call_1", which matches no tool span's call id, and the same trace has no "cancel_order" tool span with no call id that started no earlier than this span and is not matched to another call, so it was not counted as a tool call`,
      ]);
      expect(tools).toEqual([]);
      expect(result.status).toBe("error");
    });
  }
});

describe("a requested tool call whose tool ran", () => {
  const formats = [
    ["OTel GenAI, by call id", [GEN_AI_CALL(), GEN_AI_TOOL("s2", 1, "call_1")]],
    ["OTel GenAI, by name when the tool span has no call id", [GEN_AI_CALL(), GEN_AI_TOOL("s2", 1)]],
    ["OpenInference, by call id", [OPENINFERENCE_CALL(), OPENINFERENCE_TOOL("s2", 1, "call_1")]],
    ["OpenInference, by name (LangChain's TOOL spans have no call id)", [OPENINFERENCE_CALL(), OPENINFERENCE_TOOL("s2", 1)]],
    ["OpenLLMetry, by name (@tool spans have no call id)", [OPENLLMETRY_CALL(), OPENLLMETRY_TOOL("s2", 1)]],
    ["OpenLLMetry, a legacy function_call with no id", [OPENLLMETRY_CALL("s1", 0, null), OPENLLMETRY_TOOL("s2", 1)]],
    ["Vercel AI SDK, by call id", [VERCEL_CALL(), VERCEL_TOOL("s2", 1, "call_1")]],
  ] as const;

  for (const [format, lines] of formats) {
    it(`matches its tool span in ${format}, which is counted once`, async () => {
      const { errors, result, tools } = await check([...lines]);
      expect(errors).toEqual([]);
      expect(tools).toHaveLength(1);
      expect(result).toMatchObject({ status: "fail", message: "called cancel_order 1 time, but it must not be called" });
    });
  }

  it("matches in a whole Vercel AI SDK call, whose outer span repeats the last step's tool calls", async () => {
    const outer = span("s0", "ai.generateText", {
      "operation.name": "ai.generateText",
      "ai.operationId": "ai.generateText",
      "ai.response.toolCalls": JSON.stringify([{ toolCallId: "call_2", toolName: "lookup", input: { id: 7 } }]),
    }, 0);
    const lines = [outer, VERCEL_CALL("s1", 1, "call_1", "search"), VERCEL_TOOL("s2", 2, "call_1", "search"), VERCEL_CALL("s3", 3, "call_2", "lookup"), VERCEL_TOOL("s4", 4, "call_2", "lookup")];
    const { errors, result } = await check(lines, { tool_calls: 2 }, "step-budget");
    expect(errors).toEqual([]);
    expect(result.status).toBe("pass");
  });

  it("needs one tool span per request when matching by name", async () => {
    const twice = [OPENLLMETRY_CALL("s1", 0), OPENLLMETRY_TOOL("s2", 1), OPENLLMETRY_CALL("s3", 2), OPENLLMETRY_TOOL("s4", 3)];
    expect((await check(twice)).errors).toEqual([]);
    const { errors, result } = await check([OPENLLMETRY_CALL("s1", 0), OPENLLMETRY_TOOL("s2", 1), OPENLLMETRY_CALL("s3", 2, "call_2")], { tool_calls: 1 }, "step-budget");
    expect(errors).toEqual([expect.stringContaining('t.jsonl: span "s3" asks for a call to "cancel_order" in gen_ai.completion.0.tool_calls.0 with id "call_2"')]);
    expect(result.status).toBe("error");
  });
});

describe("matching by name and order", () => {
  it("does not match a tool span that started before the model call", async () => {
    const { errors } = await check([OPENINFERENCE_TOOL("s0", 0), OPENINFERENCE_CALL("s1", 5)]);
    expect(errors).toHaveLength(1);
  });

  it("does not match a tool span of another name or in another trace", async () => {
    expect((await check([OPENINFERENCE_CALL(), OPENINFERENCE_TOOL("s2", 1, undefined, "lookup")])).errors).toHaveLength(1);
    const other = span("s2", "cancel_order", { "openinference.span.kind": "TOOL", "tool.name": "cancel_order" }, 1, "t2");
    expect((await check([OPENINFERENCE_CALL(), other])).errors).toHaveLength(1);
  });

  it("does not match a request with a call id to a tool span with another call id", async () => {
    expect((await check([OPENINFERENCE_CALL("s1", 0, "call_1"), OPENINFERENCE_TOOL("s2", 1, "call_9")])).errors).toHaveLength(1);
  });

  it("matches a request with no call id to a tool span whose call id no request has, but not to one another request has", async () => {
    expect((await check([GEN_AI_CALL("s1", 0, null), GEN_AI_TOOL("s2", 1, "call_9")])).errors).toEqual([]);
    const claimed = [GEN_AI_CALL("s1", 0, null), GEN_AI_CALL("s3", 0, "call_9"), GEN_AI_TOOL("s2", 1, "call_9")];
    expect((await check(claimed)).errors).toEqual([
      't.jsonl: span "s1" asks for a call to "cancel_order" in gen_ai.output.messages with no id, and the same trace has no "cancel_order" tool span that started no earlier than this span and is not matched to another call, so it was not counted as a tool call',
    ]);
  });

  it("takes spans and requests with no start time to be in order", async () => {
    expect((await check([OPENINFERENCE_TOOL("s0", 0), span("s1", "ChatCompletion", { "openinference.span.kind": "LLM", "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "cancel_order" })])).errors).toEqual([]);
    expect((await check([OPENINFERENCE_CALL("s1", 5), span("s2", "cancel_order", { "openinference.span.kind": "TOOL", "tool.name": "cancel_order" })])).errors).toEqual([]);
  });

  it("gives each request the earliest span it may have, so later requests still find one", async () => {
    // Requests at 0 and 2, tool spans at 3 and 1: the request at 0 takes the span at 1, the one at 2 the span at 3.
    const lines = [OPENLLMETRY_CALL("s1", 0, null), OPENLLMETRY_CALL("s2", 2, null), OPENLLMETRY_TOOL("t3", 3), OPENLLMETRY_TOOL("t1", 1)];
    expect((await check(lines)).errors).toEqual([]);
  });

  it("matches requests with a call id first, to spans with no call id, leaving the rest to requests with none", async () => {
    // The request with id call_1 can use only the span with no call id; the one with no id takes the span with call_7.
    const lines = [OPENINFERENCE_CALL("s1", 0, null), OPENINFERENCE_CALL("s2", 0, "call_1"), OPENINFERENCE_TOOL("t1", 1, "call_7"), OPENINFERENCE_TOOL("t2", 2)];
    expect((await check(lines)).errors).toEqual([]);
  });

  it("does not match a call with no id from an earlier turn to a tool span when no earlier response asked for it", async () => {
    const history = span("s3", "chat", { "gen_ai.operation.name": "chat", "gen_ai.input.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", name: "cancel_order" }] }]) }, 2);
    const { errors } = await check([GEN_AI_TOOL("s2", 1), history]);
    expect(errors).toEqual([]);
    expect(parseTraceText([GEN_AI_TOOL("s2", 1), history].join("\n"), "t.jsonl").notes).toEqual([
      't.jsonl: span "s3" repeats a call to "cancel_order" in gen_ai.input.messages with no id, but no model response asks for "cancel_order" in other spans of the same trace that started no later, so it was taken as conversation given as input, not as a call of this run',
    ]);
  });

  it("matches a call repeated from an earlier turn by the name match of its response", async () => {
    const history = span("s3", "chat", { "gen_ai.operation.name": "chat", "gen_ai.input.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "call_1", name: "cancel_order" }] }]) }, 2);
    expect((await check([GEN_AI_CALL("s1", 0), GEN_AI_TOOL("s2", 1), history])).errors).toEqual([]);
    expect((await check([GEN_AI_TOOL("s2", 1), history])).errors).toEqual([]);
    expect(parseTraceText([GEN_AI_TOOL("s2", 1), history].join("\n"), "t.jsonl").notes).toEqual([
      't.jsonl: span "s3" repeats a call to "cancel_order" in gen_ai.input.messages with id "call_1", which no tool span or model response that was read has, so it was taken as conversation given as input, not as a call of this run',
    ]);
  });

  it(`notes at most ${MAX_LINK_PROBLEMS} unmatched calls from earlier turns, then counts the rest`, () => {
    const parts = Array.from({ length: MAX_LINK_PROBLEMS + 3 }, (_, i) => ({ type: "tool_call", name: `lookup_${i}` }));
    const line = span("s1", "chat", { "gen_ai.operation.name": "chat", "gen_ai.input.messages": JSON.stringify([{ role: "assistant", parts }]) });
    const { errors, notes } = parseTraceText(line, "t.jsonl");
    expect(errors).toEqual([]);
    expect(notes).toHaveLength(MAX_LINK_PROBLEMS + 1);
    expect(notes?.at(-1)).toBe("and 3 more calls from earlier turns taken as conversation given as input, for the reasons above");
  });
});

describe("requestedToolCalls", () => {
  it("reads OpenInference calls in index order, with the fields it can read, and input messages as history", () => {
    const problems: string[] = [];
    const calls = requestedToolCalls(
      {
        "llm.output_messages.10.message.tool_calls.0.tool_call.function.name": "late",
        "llm.output_messages.2.message.tool_calls.1.tool_call.id": "c2",
        "llm.output_messages.2.message.tool_calls.0.tool_call.function.name": "first",
        "llm.output_messages.2.message.tool_calls.0.tool_call.id": "c1",
        "llm.output_messages.2.message.tool_calls.1.tool_call.function.name": 42,
        "llm.input_messages.0.message.tool_calls.0.tool_call.function.name": "history",
      },
      problems,
    );
    expect(calls).toEqual([
      { attribute: "llm.output_messages.2.message.tool_calls.0", callId: "c1", name: "first" },
      { attribute: "llm.output_messages.2.message.tool_calls.1", callId: "c2" },
      { attribute: "llm.output_messages.10.message.tool_calls.0", name: "late" },
      { attribute: "llm.input_messages.0.message.tool_calls.0", name: "history", history: true },
    ]);
    expect(problems).toEqual([]);
  });

  it("reads OpenLLMetry completions but not prompts, which repeat earlier calls", () => {
    const calls = requestedToolCalls({ "gen_ai.completion.0.tool_calls.0.name": "lookup", "gen_ai.completion.0.tool_calls.0.id": "c1", "gen_ai.prompt.1.tool_calls.0.name": "search" }, []);
    expect(calls).toEqual([{ attribute: "gen_ai.completion.0.tool_calls.0", callId: "c1", name: "lookup" }]);
  });

  it("reads Vercel AI SDK calls in the AI SDK 4 and 5 shapes, and an item that is not an object as unnamed", () => {
    const value = [{ toolCallType: "function", toolCallId: "c1", toolName: "a", args: "{}" }, { toolCallId: "c2", toolName: "b", input: {} }, "junk"];
    expect(requestedToolCalls({ "ai.response.toolCalls": JSON.stringify(value) }, [])).toEqual([
      { attribute: "ai.response.toolCalls", callId: "c1", name: "a" },
      { attribute: "ai.response.toolCalls", callId: "c2", name: "b" },
      { attribute: "ai.response.toolCalls" },
    ]);
  });

  it("reports a Vercel AI SDK value that is not a JSON list, and reads nothing from it", async () => {
    const problems: string[] = [];
    expect(requestedToolCalls({ "ai.response.toolCalls": '[{"toolCallId":"c1","toolName":"cancel_order"...' }, problems)).toEqual([]);
    expect(problems).toEqual(["ai.response.toolCalls is not a JSON list of tool calls, so its tool calls could not be checked"]);
    const line = span("s1", "ai.generateText.doGenerate", { "ai.operationId": "ai.generateText.doGenerate", "ai.response.toolCalls": "cut off" });
    expect((await check([line])).result.status).toBe("error");
  });

  it("reads nothing from spans without requests", () => {
    expect(requestedToolCalls({ "ai.response.toolCalls": "", "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"hi"}]}]' }, [])).toEqual([]);
  });
});

describe("cache reads and writes in each convention", () => {
  const read = (attributes: Record<string, unknown>) => spanFromRecord({ span_id: "s1", name: "m", attributes }, "t", "f", []).span;

  it("reads OpenInference's prompt_details", () => {
    const s = read({ "openinference.span.kind": "LLM", "llm.token_count.prompt": 100, "llm.token_count.prompt_details.cache_read": 40, "llm.token_count.prompt_details.cache_write": 10 });
    expect(s).toMatchObject({ inputTokens: 100, cacheReadTokens: 40, cacheWriteTokens: 10 });
  });

  it("reads OpenLLMetry's cache_read_input_tokens and cache_creation_input_tokens", () => {
    const s = read({ "llm.request.type": "chat", "gen_ai.usage.input_tokens": 100, "gen_ai.usage.cache_read_input_tokens": 60, "gen_ai.usage.cache_creation_input_tokens": 30 });
    expect(s).toMatchObject({ inputTokens: 100, cacheReadTokens: 60, cacheWriteTokens: 30 });
  });

  it("reads the Vercel AI SDK's inputTokenDetails, or cachedInputTokens when they are missing", () => {
    const attrs = { "ai.operationId": "ai.generateText.doGenerate", "gen_ai.usage.input_tokens": 100 };
    expect(read({ ...attrs, "ai.usage.inputTokenDetails.cacheReadTokens": 70, "ai.usage.inputTokenDetails.cacheWriteTokens": 20, "ai.usage.cachedInputTokens": 70 })).toMatchObject({ cacheReadTokens: 70, cacheWriteTokens: 20 });
    expect(read({ ...attrs, "ai.usage.cachedInputTokens": 50 })).toMatchObject({ cacheReadTokens: 50 });
    expect(read({ ...attrs, "ai.usage.promptTokens": 100 }).cacheReadTokens).toBeUndefined();
  });

  it("skips a name whose count is not valid and reads the next, and keeps the parts within the input", () => {
    const s = read({ "llm.request.type": "chat", "gen_ai.usage.input_tokens": 100, "gen_ai.usage.cache_read.input_tokens": -5, "gen_ai.usage.cache_read_input_tokens": 80, "gen_ai.usage.cache_creation_input_tokens": 50 });
    expect(s).toMatchObject({ cacheReadTokens: 80, cacheWriteTokens: 20 });
  });
});
