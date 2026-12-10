// Calls with no id that gen_ai.input.messages repeat from earlier turns (review round 9, 5.2). The OTel GenAI tool_call
// part does not require an id, and some providers give none (Gemini function calls, some local servers). A repeat is
// matched to the model responses of earlier spans in the same trace that asked for the same tool, and those responses
// must still match a tool span, so a call that was asked for but never ran is still an error.
// The spans are in the shape of the reviewer's /tmp/rev9/tr/hist-noid.jsonl and hist.jsonl.
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { parseTraceText } from "../src/traces/index.ts";
import { MAX_LINK_PROBLEMS } from "../src/traces/links.ts";

/** Nanoseconds for second `s` of the test traces. */
const at = (s: number) => String(1796810400000000000n + BigInt(s) * 1000000000n);

interface Call {
  name?: string;
  id?: string;
}

const parts = (calls: readonly Call[]) => calls.map((c) => ({ type: "tool_call", ...(c.id === undefined ? {} : { id: c.id }), ...(c.name === undefined ? {} : { name: c.name }), arguments: { q: "x" } }));

/** A chat span: its input messages repeat `history`, and its response asks for `asks`. No start time when start is null. */
function chat(spanId: string, start: number | null, opts: { history?: Call[]; asks?: Call[]; traceId?: string }): string {
  const attributes: Record<string, unknown> = { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-5", "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 5 };
  if (opts.history !== undefined) {
    attributes["gen_ai.input.messages"] = JSON.stringify([
      { role: "user", parts: [{ type: "text", content: "find x" }] },
      { role: "assistant", parts: parts(opts.history) },
      { role: "tool", parts: opts.history.map((c) => ({ type: "tool_call_response", ...(c.id === undefined ? {} : { id: c.id }), response: "ok" })) },
    ]);
  }
  attributes["gen_ai.output.messages"] = JSON.stringify([{ role: "assistant", parts: opts.asks === undefined ? [{ type: "text", content: "done" }] : parts(opts.asks) }]);
  return span(spanId, "chat gpt-5", attributes, start, opts.traceId);
}

/** An execute_tool span for `name`, with a call id when one is given. */
const tool = (spanId: string, start: number | null, name = "search", id?: string, traceId?: string) =>
  span(spanId, `execute_tool ${name}`, { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, ...(id === undefined ? {} : { "gen_ai.tool.call.id": id }) }, start, traceId);

function span(spanId: string, name: string, attributes: Record<string, unknown>, start: number | null, traceId = "t1"): string {
  const times = start === null ? {} : { start_time_unix_nano: at(start), end_time_unix_nano: at(start + 1) };
  return JSON.stringify({ trace_id: traceId, span_id: spanId, name, ...times, attributes });
}

const errorsOf = (lines: string[]) => parseTraceText(lines.join("\n"), "t.jsonl").errors;

async function ban(lines: string[], value: string) {
  const r = parseTraceText(lines.join("\n"), "t.jsonl");
  return evaluateTrajectory({ type: "tool-not-called", value }, { caseId: "c", index: 0, output: "", exitCode: 0, traces: r.traces, traceErrors: r.errors });
}

const SEARCH: Call = { name: "search" };

describe("a call with no id repeated from an earlier turn", () => {
  it("passes on the reviewer's hist-noid.jsonl, like its twin with ids", async () => {
    const noIds = [chat("s1", 0, { asks: [SEARCH] }), tool("s2", 1), chat("s3", 2, { history: [SEARCH] })];
    expect(errorsOf(noIds)).toEqual([]);
    expect(await ban(noIds, "cancel_*")).toMatchObject({ status: "pass" });
    const withIds = [chat("s1", 0, { asks: [{ name: "search", id: "call_1" }] }), tool("s2", 1, "search", "call_1"), chat("s3", 2, { history: [{ name: "search", id: "call_1" }] })];
    expect(errorsOf(withIds)).toEqual([]);
  });

  it("is matched on every later turn that repeats it, not just once", () => {
    const lines = [chat("s1", 0, { asks: [SEARCH] }), tool("s2", 1), chat("s3", 2, { history: [SEARCH] }), chat("s4", 3, { history: [SEARCH] }), chat("s5", 4, { history: [SEARCH] })];
    expect(errorsOf(lines)).toEqual([]);
  });

  it("matches a repeat to a response that gave the call an id", () => {
    const lines = [chat("s1", 0, { asks: [{ name: "search", id: "call_1" }] }), tool("s2", 1, "search", "call_1"), chat("s3", 2, { history: [SEARCH] })];
    expect(errorsOf(lines)).toEqual([]);
  });

  it("needs as many earlier responses for a tool as one span repeats calls to it", () => {
    const two = [chat("s1", 0, { asks: [SEARCH] }), tool("s2", 1), chat("s3", 2, { asks: [SEARCH] }), tool("s4", 3), chat("s5", 4, { history: [SEARCH, SEARCH] })];
    expect(errorsOf(two)).toEqual([]);
    const one = [chat("s1", 0, { asks: [SEARCH] }), tool("s2", 1), chat("s5", 4, { history: [SEARCH, SEARCH, SEARCH] })];
    expect(errorsOf(one)).toEqual([
      't.jsonl: span "s5" repeats 3 calls to "search" in gen_ai.input.messages with no id, but only 1 model response asks for "search" in other spans of the same trace that started no later, so 2 of them match no call that was read',
    ]);
  });

  it("is an error when no earlier response of the same trace asked for that tool", () => {
    const expected = 't.jsonl: span "s3" repeats a call to "search" in gen_ai.input.messages with no id, but no model response asks for "search" in other spans of the same trace that started no later, so it matches no call that was read';
    // Another tool asked for.
    expect(errorsOf([chat("s1", 0, { asks: [{ name: "lookup" }] }), tool("s2", 1, "lookup"), chat("s3", 2, { history: [SEARCH] })])).toEqual([expected]);
    // Another trace.
    expect(errorsOf([chat("s1", 0, { asks: [SEARCH], traceId: "t0" }), tool("s2", 1, "search", undefined, "t0"), chat("s3", 2, { history: [SEARCH] })])).toEqual([expected]);
    // A later response.
    expect(errorsOf([chat("s3", 0, { history: [SEARCH] }), chat("s1", 1, { asks: [SEARCH] }), tool("s2", 2)])).toEqual([expected]);
    // The same span's own response, which is this turn, not an earlier one.
    expect(errorsOf([chat("s3", 2, { history: [SEARCH], asks: [SEARCH] }), tool("s4", 3)])).toEqual([expected]);
  });

  it("takes spans with no start time to be in order", () => {
    expect(errorsOf([chat("s1", null, { asks: [SEARCH] }), tool("s2", null), chat("s3", null, { history: [SEARCH] })])).toEqual([]);
  });

  it("does not hide a call that was asked for but never ran: the response is still an error, and the ban too", async () => {
    const lines = [chat("s1", 0, { asks: [{ name: "cancel_order" }] }), chat("s3", 2, { history: [{ name: "cancel_order" }] })];
    expect(errorsOf(lines)).toEqual([
      't.jsonl: span "s1" asks for a call to "cancel_order" in gen_ai.output.messages with no id, and the same trace has no "cancel_order" tool span that started no earlier than this span and is not matched to another call, so it was not counted as a tool call',
    ]);
    expect(await ban(lines, "cancel_*")).toMatchObject({ status: "error" });
  });

  it("is an error when it has no readable name", () => {
    expect(errorsOf([chat("s1", 0, { asks: [SEARCH] }), tool("s2", 1), chat("s3", 2, { history: [{}] })])).toEqual([
      't.jsonl: span "s3" repeats a call to a tool with no readable name in gen_ai.input.messages with no id, which no tool span or earlier response can match, so it was not counted as a tool call',
    ]);
  });

  it(`lists at most ${MAX_LINK_PROBLEMS} repeated calls with no name, then counts the rest`, () => {
    const errors = errorsOf([chat("s1", 0, { history: Array.from({ length: MAX_LINK_PROBLEMS + 3 }, () => ({})) })]);
    expect(errors).toHaveLength(MAX_LINK_PROBLEMS + 1);
    expect(errors.at(-1)).toBe("and 3 more tool calls that could not be checked, for the reasons above");
  });
});
