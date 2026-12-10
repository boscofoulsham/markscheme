// Where each convention keeps a tool call's arguments, tested on real exports and on spans in the shapes the
// instrumentations' source writes.
//
// The files in tests/fixtures/traces are real span.to_json() lines, exported on 2026-12-10 from an in-memory
// exporter, not written by hand:
// - openinference-tracer.jsonl: openinference-instrumentation 0.1.85, a @tracer.tool function called three times
//   (twice with the same arguments).
// - openinference-openai-agents.jsonl: openinference-instrumentation-openai-agents 2.9.1 with openai-agents 0.27.0, a
//   function_span and a handoff_span inside a trace.
// - openinference-langchain.jsonl: openinference-instrumentation-langchain 0.1.92 with langchain-core 1.9.3, a tool
//   with two arguments and a tool with one text argument, each run with .invoke({...}).
// - openllmetry-tool-decorator.jsonl: traceloop-sdk 0.64.0, a @tool function called once with keywords and once with
//   a positional argument.
// - openllmetry-langchain.jsonl: opentelemetry-instrumentation-langchain 0.64.0 with langchain-core 1.9.3, a tool run
//   with .invoke({...}) and a tool run with .invoke("A7").
// These five files hold tool spans (and, for openai-agents, one AGENT span) but no LLM span: the tools were run directly,
// with no model call. So they test only how tool calls are read. Reading OpenInference and OpenLLMetry LLM spans (token
// counts, models, requested calls) is tested on spans written by hand in the instrumentations' shapes, and for
// OpenInference also on the real openai-agents runs in openinference-openai-agents-run.jsonl (traces-handoffs.test.ts).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { readArgsFrom } from "../src/traces/conventions.ts";
import { parseTraceText } from "../src/traces/index.ts";
import { spanFromRecord } from "../src/traces/otel.ts";
import type { AssertionType, TraceSpan } from "../src/types.ts";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/traces/${name}`, import.meta.url), "utf8");

const CHAT = JSON.stringify({ trace_id: "t", span_id: "c1", name: "chat m", attributes: { "gen_ai.operation.name": "chat" } });
const otelSpan = (attributes: Record<string, unknown>, name = "tool", spanId = "s1") => JSON.stringify({ trace_id: "t", span_id: spanId, name, attributes });

async function check(text: string, type: AssertionType, value?: unknown) {
  const r = parseTraceText(text, "t.jsonl");
  return evaluateTrajectory({ type, value }, { caseId: "c", index: 0, output: "", exitCode: 0, traces: r.traces, traceErrors: r.errors });
}

function read(attributes: Record<string, unknown>, name = "tool"): { span: TraceSpan; problems: string[] } {
  const problems: string[] = [];
  const { span } = spanFromRecord({ span_id: "s1", name, attributes }, "t", "f", problems);
  return { span, problems };
}

const tools = (text: string) =>
  parseTraceText(text, "t.jsonl")
    .traces.flatMap((t) => t.spans)
    .filter((s) => s.kind === "tool")
    .map((s) => s.tool);

/** The notes a text gives, without the file label. */
const notes = (text: string) => (parseTraceText(text, "t.jsonl").notes ?? []).map((n) => n.replace(/^t\.jsonl: /, ""));

describe("real OpenInference exports", () => {
  it("reads the arguments of the core tracer's TOOL spans from input.value, not the schema in tool.parameters", async () => {
    const text = fixture("openinference-tracer.jsonl");
    const r = parseTraceText(text, "t.jsonl");
    expect(r.errors).toEqual([]);
    expect(r.notes).toBeUndefined();
    // The tracer binds the call to the function's signature, so the default limit is recorded too.
    expect(tools(text)).toEqual([
      { name: "search", args: { query: "refund policy", limit: 2 }, result: "ok" },
      { name: "search", args: { query: "refund policy", limit: 2 }, result: "ok" },
      { name: "search", args: { query: "returns", limit: 3 }, result: "ok" },
    ]);
    expect(await check(text, "tool-called", { name: "search", args: { query: "returns" } })).toMatchObject({ status: "pass" });
    expect(await check(text, "tool-not-called", { name: "search", args: { query: "refund policy" } })).toMatchObject({ status: "fail" });
    expect(await check(text, "no-loop", 2)).toMatchObject({ status: "fail" });
    expect(await check(text, "no-loop", 3)).toMatchObject({ status: "pass" });
    expect(await check(text, "tool-args", { name: "search", schema: { type: "object", required: ["query", "limit"] } })).toMatchObject({ status: "pass" });
  });

  it("reads an openai-agents function span's arguments, and does not take a handoff's agent name as arguments", async () => {
    const text = fixture("openinference-openai-agents.jsonl");
    const r = parseTraceText(text, "t.jsonl");
    expect(tools(text)).toEqual([
      { name: "search", args: { query: "refund policy", limit: 2 }, result: "ok" },
      // A handoff is a TOOL span with no tool.name and the agent names as plain input and output. It counts as a call to
      // the tool name openai-agents gives a handoff by default.
      { name: "transfer_to_billing", result: "billing" },
    ]);
    // This export has no model span, so no request confirms that name (see traces-handoffs.test.ts for a full run).
    expect(r.errors).toEqual([
      't.jsonl: span "a0809847da9a3c8c" is an openai-agents handoff to "billing", counted as a call to "transfer_to_billing" (the tool name openai-agents gives it by default), but no model request for "transfer_to_billing" in the same trace was matched to it, so the tool the model called is not known (an app can give a handoff tool another name)',
    ]);
    expect(r.notes).toBeUndefined();
  });

  it("reads LangChain's JSON input, and leaves the bare value of a one-argument tool unrecorded", async () => {
    const text = fixture("openinference-langchain.jsonl");
    const r = parseTraceText(text, "t.jsonl");
    expect(r.errors).toEqual([]);
    expect(r.notes).toBeUndefined();
    expect(tools(text)).toEqual([
      { name: "search", args: { query: "refund policy", limit: 2 }, result: "ok" },
      { name: "lookup", result: "ok" },
    ]);
    expect(await check(text, "tool-called", { name: "search", args: { limit: 2 } })).toMatchObject({ status: "pass" });
    expect(await check(text, "tool-not-called", { name: "lookup", args: { order_id: "A7" } })).toMatchObject({ status: "error" });
  });

  it("makes the reviewer's checks pass on its OpenInference trace (/tmp/rev6/e3)", async () => {
    const llm = (id: string, prompt: number, completion: number) =>
      JSON.stringify({ name: "ChatOpenAI", trace_id: "t1", span_id: id, attributes: { "openinference.span.kind": "LLM", "llm.model_name": "gpt-4o", "llm.token_count.prompt": prompt, "llm.token_count.completion": completion } });
    const search = (id: string, query: string) =>
      JSON.stringify({ name: "search", trace_id: "t1", span_id: id, attributes: { "openinference.span.kind": "TOOL", "tool.name": "search", "input.value": JSON.stringify({ query }), "input.mime_type": "application/json", "output.value": "ok" } });
    const text = [llm("s1", 100, 20), search("s2", "a"), search("s3", "b"), llm("s4", 120, 30)].join("\n");
    expect(await check(text, "tool-called", { name: "search", args: { query: "a" } })).toMatchObject({ status: "pass" });
    expect(await check(text, "no-loop", 2)).toMatchObject({ status: "pass" });
    expect(await check(text, "token-budget", 1000)).toMatchObject({ status: "pass" });
  });
});

describe("OpenInference TOOL span arguments", () => {
  const tool = (attrs: Record<string, unknown>) => read({ "openinference.span.kind": "TOOL", "tool.name": "search", ...attrs }).span.tool;

  it("reads input.value as JSON whatever the letter case of input.mime_type, and with parameters after it", () => {
    expect(tool({ "input.value": '{"q":1}', "input.mime_type": "Application/JSON; charset=utf-8" })?.args).toEqual({ q: 1 });
  });

  it("reads input.value with no input.mime_type only when it holds a JSON object", () => {
    // Pipecat sets input.value with no type (openinference-instrumentation-pipecat _observer.py).
    expect(tool({ "input.value": '{"q":1}' })?.args).toEqual({ q: 1 });
    // LangChain records a one-argument tool's value bare, with no type (_tracer.py _convert_io).
    expect(tool({ "input.value": "A7" })?.args).toBeUndefined();
    expect(tool({ "input.value": "[1, 2]" })?.args).toBeUndefined();
    expect(tool({ "input.value": "7" })?.args).toBeUndefined();
  });

  it("does not read input.value whose type says it is text, even when it looks like JSON", () => {
    // Strands records a tool's single text argument this way (strands_agents processor.py).
    expect(tool({ "input.value": '{"q":1}', "input.mime_type": "text/plain" })?.args).toBeUndefined();
  });

  it("reads an object input.value (an OTLP kvlistValue) as it is", () => {
    expect(tool({ "input.value": { q: 1 }, "input.mime_type": "application/json" })?.args).toEqual({ q: 1 });
  });

  it("notes input.value that its type calls JSON but is not, such as a Python dict written as text", async () => {
    const text = `${CHAT}\n${otelSpan({ "openinference.span.kind": "TOOL", "tool.name": "search", "input.value": "{'query': 'a'}", "input.mime_type": "application/json" }, "search")}`;
    expect(tools(text)).toEqual([{ name: "search" }]);
    expect(notes(text)).toEqual(['tool call "s1" to "search": input.value is not valid JSON (it may have been cut off), so its arguments count as not recorded']);
    expect(await check(text, "tool-called", { name: "search", args: { query: "a" } })).toMatchObject({ status: "error" });
  });

  it("reads tool_call.function.arguments when there is no input.value, as AG2 and AgentSpec write them", () => {
    // AG2 puts the parameter types in tool.parameters and the call's arguments here (ag2 _wrappers.py _attributes).
    expect(tool({ "tool_call.function.arguments": '{"a": 1}', "tool.parameters": '{"a": "int"}' })?.args).toEqual({ a: 1 });
  });

  it("takes the first source with readable arguments, and otherwise says why the first could not be read", async () => {
    expect(tool({ "input.value": "{'a': 1}", "input.mime_type": "application/json", "tool_call.function.arguments": '{"a": 1}' })?.args).toEqual({ a: 1 });
    expect(tool({ "input.value": '{"a": 1}', "input.mime_type": "application/json", "tool_call.function.arguments": '{"a": 2}' })?.args).toEqual({ a: 1 });
    const text = `${CHAT}\n${otelSpan({ "openinference.span.kind": "TOOL", "tool.name": "search", "input.value": "{'a'", "input.mime_type": "application/json", "tool_call.function.arguments": '"{a"' }, "search")}`;
    expect(notes(text)).toEqual(['tool call "s1" to "search": input.value is not valid JSON (it may have been cut off), so its arguments count as not recorded']);
  });

  it("makes a ban on a call with the given arguments an error, not a pass, when only the schema is recorded", async () => {
    const text = `${CHAT}\n${otelSpan({ "openinference.span.kind": "TOOL", "tool.name": "search", "tool.parameters": '{"type": "object", "properties": {"query": {"type": "string"}}}' }, "search")}`;
    expect(tools(text)).toEqual([{ name: "search" }]);
    expect(notes(text)).toEqual([]);
    expect(await check(text, "tool-not-called", { name: "search", args: { query: "a" } })).toMatchObject({ status: "error" });
  });
});

describe("real OpenLLMetry exports", () => {
  it("reads a traceloop-sdk @tool span's keyword arguments, and notes a call with a positional one", async () => {
    const text = fixture("openllmetry-tool-decorator.jsonl");
    const r = parseTraceText(text, "t.jsonl");
    // The decorator sets gen_ai.tool.name but no gen_ai.operation.name, and that is not a problem.
    expect(r.errors).toEqual([]);
    expect(tools(text)).toEqual([{ name: "cancel_order", args: { order_id: "A7", reason: "late" } }, { name: "cancel_order" }]);
    expect(notes(text)).toEqual(['tool call "65481e3cb8593a9c" to "cancel_order": traceloop.entity.input holds 1 positional argument, whose parameter names are not recorded, so its arguments count as not recorded']);
    expect(await check(text, "tool-called", { name: "cancel_order", args: { order_id: "A7" } })).toMatchObject({ status: "pass" });
    expect(await check(text, "tool-not-called", { name: "cancel_order", args: { order_id: "A8" } })).toMatchObject({ status: "error" });
  });

  it("reads the tool input inside LangChain's callback wrapper, so a ban on that call fails rather than passes", async () => {
    const text = fixture("openllmetry-langchain.jsonl");
    const r = parseTraceText(text, "t.jsonl");
    expect(r.errors).toEqual([]);
    expect(tools(text).map((t) => [t?.name, t?.args])).toEqual([
      ["search", { query: "refund policy", limit: 2 }],
      ["lookup", undefined],
    ]);
    expect(notes(text)).toEqual(['tool call "40992955d734901c" to "lookup": gen_ai.tool.call.arguments holds LangChain\'s tool input as text (input_str) only, so its arguments count as not recorded']);
    expect(await check(text, "tool-not-called", { name: "search", args: { query: "refund policy", limit: 2 } })).toMatchObject({ status: "fail" });
  });
});

describe("OpenLLMetry tool span arguments", () => {
  const traceloopTool = (input: unknown, extra: Record<string, unknown> = {}) => read({ "traceloop.span.kind": "tool", "traceloop.entity.name": "search", "traceloop.entity.input": input, ...extra });

  it("reads keyword arguments from {args, kwargs} only when there are no positional ones", () => {
    expect(traceloopTool('{"args": [], "kwargs": {"q": 1}}').span.tool?.args).toEqual({ q: 1 });
    expect(traceloopTool('{"args": [], "kwargs": {}}').span.tool?.args).toEqual({});
    expect(traceloopTool('{"args": ["a"], "kwargs": {"q": 1}}').span.tool?.args).toBeUndefined();
  });

  it("notes positional arguments, with their number", () => {
    const text = `${CHAT}\n${otelSpan({ "traceloop.span.kind": "tool", "traceloop.entity.name": "search", "traceloop.entity.input": '{"args": ["a", 2], "kwargs": {}}' })}`;
    expect(notes(text)).toEqual(['tool call "s1" to "search": traceloop.entity.input holds 2 positional arguments, whose parameter names are not recorded, so its arguments count as not recorded']);
  });

  it("reads LangChain's callback wrapper in traceloop.entity.input, from releases that set no gen_ai attributes", () => {
    const wrapper = { input_str: "{'q': 1}", tags: [], metadata: {}, inputs: { q: 1 }, kwargs: { color: "green" } };
    expect(traceloopTool(JSON.stringify(wrapper)).span.tool?.args).toEqual({ q: 1 });
    expect(traceloopTool(JSON.stringify({ ...wrapper, inputs: null })).span.tool?.args).toBeUndefined();
  });

  it("does not read other shapes, whose meaning is not known, and gives no note for them", () => {
    // Agno sends the bare arguments and MCP {tool_name, arguments} (opentelemetry-instrumentation-agno and -mcp).
    for (const input of ['{"q": 1}', '{"tool_name": "search", "arguments": {"q": 1}}', '{"args": [], "kwargs": {"q": 1}, "cls": 1}', '{"args": [], "kwargs": null}']) {
      const text = `${CHAT}\n${otelSpan({ "traceloop.span.kind": "tool", "traceloop.entity.name": "search", "traceloop.entity.input": input })}`;
      expect(tools(text), input).toEqual([{ name: "search" }]);
      expect(notes(text), input).toEqual([]);
    }
  });

  it("notes traceloop.entity.input that was cut off by an attribute length limit", () => {
    const text = `${CHAT}\n${otelSpan({ "traceloop.span.kind": "tool", "traceloop.entity.name": "search", "traceloop.entity.input": '{"args": [], "kwargs": {"q": "lon' })}`;
    expect(notes(text)).toEqual(['tool call "s1" to "search": traceloop.entity.input is not valid JSON (it may have been cut off), so its arguments count as not recorded']);
  });

  it("unwraps LangChain's wrapper in gen_ai.tool.call.arguments only on a span that traceloop.span.kind marks as a tool", () => {
    const wrapper = JSON.stringify({ input_str: "x", tags: [], metadata: {}, inputs: { q: 1 }, kwargs: {} });
    const genAi = { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "search", "gen_ai.tool.call.arguments": wrapper };
    expect(read({ ...genAi, "traceloop.span.kind": "tool" }).span.tool?.args).toEqual({ q: 1 });
    // Without the OpenLLMetry mark these are a tool's own arguments, which happen to have those names.
    expect(read(genAi).span.tool?.args).toEqual(JSON.parse(wrapper));
    // OpenLLMetry's openai-agents instrumentation writes the bare arguments there, which are read as they are.
    expect(read({ ...genAi, "gen_ai.tool.call.arguments": '{"q": 2}', "traceloop.span.kind": "tool" }).span.tool?.args).toEqual({ q: 2 });
  });
});

describe("tool spans that a convention marks and that also have gen_ai.tool.name", () => {
  const decorator = (attrs: Record<string, unknown>) => read({ "traceloop.span.kind": "tool", ...attrs }, "search.tool");

  it("counts them by the convention, with no problem, when the names agree or gen_ai.tool.name alone gives one", () => {
    expect(decorator({ "traceloop.entity.name": "search", "gen_ai.tool.name": "search" })).toEqual({ span: expect.objectContaining({ kind: "tool", tool: { name: "search" } }), problems: [] });
    expect(decorator({ "gen_ai.tool.name": "search" })).toEqual({ span: expect.objectContaining({ tool: { name: "search" } }), problems: [] });
    expect(read({ "openinference.span.kind": "TOOL", "tool.name": "search", "gen_ai.tool.name": "search" }).problems).toEqual([]);
  });

  it("reports names that differ, and counts the call by the convention's name", () => {
    const { span, problems } = decorator({ "traceloop.entity.name": "search", "gen_ai.tool.name": "delete_user" });
    expect(span.tool?.name).toBe("search");
    expect(problems).toEqual(['tool call "s1" has traceloop.entity.name "search" but gen_ai.tool.name "delete_user", so it was counted as a call to "search"']);
  });

  it("reports a gen_ai.tool.name that cannot be read", () => {
    expect(decorator({ "traceloop.entity.name": "search", "gen_ai.tool.name": 7 }).problems).toEqual(['tool call "s1" has traceloop.entity.name "search" but a gen_ai.tool.name that cannot be read (got 7), so it was counted as a call to "search"']);
  });

  it("reports a convention name that cannot be read, and uses gen_ai.tool.name", () => {
    const { span, problems } = decorator({ "traceloop.entity.name": ["x"], "gen_ai.tool.name": "search" });
    expect(span.tool?.name).toBe("search");
    expect(problems).toEqual(['tool call "s1" has a traceloop.entity.name that cannot be read (got a list), so it was counted as a call to "search", the name in gen_ai.tool.name']);
  });

  it("still reports an unknown operation name, and a convention that marks no tool call", () => {
    expect(decorator({ "traceloop.entity.name": "search", "gen_ai.tool.name": "search", "gen_ai.operation.name": "tool_call" }).problems).toContain('span has gen_ai.tool.name "search" but gen_ai.operation.name "tool_call", which is not a known operation, so it was counted as a call to that tool');
    expect(read({ "openinference.span.kind": "CHAIN", "gen_ai.tool.name": "search" }).problems).toContain('span has gen_ai.tool.name "search" but no gen_ai.operation.name, so it was counted as a call to that tool');
  });
});

describe("readArgsFrom", () => {
  const known = (key: string) => ({ key, read: (v: unknown) => (v === undefined ? undefined : { known: true as const, value: v }) });
  const unknown = (key: string, reason: string) => ({ key, read: (v: unknown) => (v === undefined ? undefined : { known: false as const, reason }) });

  it("gives undefined when no source holds arguments", () => {
    expect(readArgsFrom({}, [])).toBeUndefined();
    expect(readArgsFrom({ b: 1 }, [known("a")])).toBeUndefined();
  });

  it("takes the first readable source in order, after any unreadable ones", () => {
    expect(readArgsFrom({ a: 1, b: 2 }, [known("a"), known("b")])).toEqual({ known: true, value: 1 });
    expect(readArgsFrom({ a: 1, b: 2 }, [unknown("a", "is bad"), known("b")])).toEqual({ known: true, value: 2 });
  });

  it("gives the first unreadable source's reason, after its key, when none is readable", () => {
    expect(readArgsFrom({ a: 1, b: 2 }, [unknown("a", "is bad"), unknown("b", "is worse")])).toEqual({ known: false, reason: "a is bad" });
  });
});
