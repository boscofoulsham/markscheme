// Trace lines that contradict themselves, or that hold a tool call where none should be, must never let an absence check
// or a budget pass (DESIGN 7.6). Each probe below was found failing open: the readers now record a trace problem, so
// tool-not-called and step-budget return an error, or a fail that stands with a warning, never a pass.
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { parseTraceText } from "../src/traces/index.ts";
import { jsonFingerprint, MAX_JSON_DEPTH } from "../src/traces/json.ts";
import { spanFromRecord } from "../src/traces/otel.ts";
import type { AssertionType, TraceSpan } from "../src/types.ts";

async function check(text: string, type: AssertionType, value: unknown) {
  const r = parseTraceText(text, "t.jsonl");
  return evaluateTrajectory({ type, value }, { caseId: "c", index: 0, output: "", exitCode: 0, traces: r.traces, traceErrors: r.errors });
}

function spans(text: string): TraceSpan[] {
  return parseTraceText(text, "t.jsonl").traces.flatMap((t) => t.spans);
}

/** A value nested `levels` lists deep. */
function nested(levels: number): unknown {
  let v: unknown = "x";
  for (let i = 0; i < levels; i++) v = [v];
  return v;
}

describe("jsonFingerprint", () => {
  it("is the same for equal values whatever the key order, and differs for different values", () => {
    expect(jsonFingerprint({ a: 1, b: [1, { c: 2, d: 3 }] })).toBe(jsonFingerprint({ b: [1, { d: 3, c: 2 }], a: 1 }));
    expect(jsonFingerprint({ a: 1 })).not.toBe(jsonFingerprint({ a: 2 }));
    expect(jsonFingerprint([1, 2])).not.toBe(jsonFingerprint([2, 1]));
    expect(jsonFingerprint("x")).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  });

  it("gives null for a value nested deeper than it can compare", () => {
    expect(jsonFingerprint(nested(MAX_JSON_DEPTH))).not.toBeNull();
    expect(jsonFingerprint(nested(MAX_JSON_DEPTH + 1))).toBeNull();
  });
});

describe("Claude Code: tool_use blocks on lines that are not model calls", () => {
  const SESSION = { type: "assistant", sessionId: "sess", timestamp: "2026-12-09T10:00:01.000Z" };
  const real = JSON.stringify({ ...SESSION, timestamp: "2026-12-09T10:00:00.000Z", message: { id: "msg_1", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "toolu_1", name: "lookup", input: { id: 7 } }], usage: { input_tokens: 5, output_tokens: 2 } } });
  const cancel = { type: "tool_use", id: "toolu_2", name: "cancel_order", input: { id: 7 } };
  const synthetic = JSON.stringify({ ...SESSION, message: { id: "syn", model: "<synthetic>", content: [cancel], usage: { input_tokens: 0, output_tokens: 0 } } });
  const apiError = JSON.stringify({ ...SESSION, isApiErrorMessage: true, message: { id: "err", model: "claude-sonnet-5-5", content: [cancel] } });
  const LINES: Array<[string, string, string]> = [
    ["<synthetic>", synthetic, 'a "<synthetic>" line'],
    ["isApiErrorMessage", apiError, "an API error line (isApiErrorMessage: true)"],
  ];

  for (const [label, line, what] of LINES) {
    const text = `${real}\n${line}`;

    it(`${label}: counts the tool call but no LLM call, with a problem`, () => {
      const r = parseTraceText(text, "t.jsonl");
      expect(r.errors).toEqual([`t.jsonl:2: ${what} holds 1 tool_use block, which only a model call should have, so it was counted as a tool call that may not have run`]);
      const all = r.traces.flatMap((t) => t.spans);
      // An API error line also gives an errored span, for no-error-unhandled.
      const apiErrorSpan = label === "isApiErrorMessage" ? [["other", "api-error:err"]] : [];
      expect(all.map((s) => [s.kind, s.tool?.name ?? s.id])).toEqual([["llm", "msg_1"], ["tool", "lookup"], ...apiErrorSpan, ["tool", "cancel_order"]]);
      expect(all.find((s) => s.tool?.name === "cancel_order")?.parentId).toBeUndefined();
    });

    it(`${label}: tool-not-called cancel_order fails with a warning, never passes`, async () => {
      const v = await check(text, "tool-not-called", "cancel_order");
      expect(v.status).toBe("fail");
      expect(v.message).toContain("warning: some trace lines could not be read");
    });

    it(`${label}: step-budget counts the call, so a broken budget fails and a kept one is an error`, async () => {
      expect((await check(text, "step-budget", { tool_calls: 1 })).status).toBe("fail");
      expect((await check(text, "step-budget", { tool_calls: 5 })).status).toBe("error");
      expect((await check(text, "step-budget", { llm_calls: 1 })).status).toBe("error");
    });

    it(`${label}: pairs a later tool_result with the counted call`, () => {
      const result = JSON.stringify({ type: "user", sessionId: "sess", timestamp: "2026-12-09T10:00:02.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "cancelled" }] } });
      const r = parseTraceText(`${text}\n${result}`, "t.jsonl");
      expect(r.errors).toHaveLength(1);
      expect(r.traces.flatMap((t) => t.spans).find((s) => s.id === "toolu_2")?.tool?.result).toBe("cancelled");
    });
  }

  it("names the count when one line holds several tool_use blocks", () => {
    const line = JSON.stringify({ ...SESSION, message: { model: "<synthetic>", content: [cancel, { ...cancel, id: "toolu_3" }] } });
    expect(parseTraceText(line, "t.jsonl").errors).toEqual(['t.jsonl:1: a "<synthetic>" line holds 2 tool_use blocks, which only a model call should have, so they were counted as tool calls that may not have run']);
  });

  it("still skips such lines with no tool_use block, or with no message, without a problem, but keeps API errors as errored spans", () => {
    const lines = [
      JSON.stringify({ ...SESSION, message: { model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] } }),
      JSON.stringify({ ...SESSION, isApiErrorMessage: true }),
      JSON.stringify({ ...SESSION, isApiErrorMessage: true, message: { model: "m", content: "API Error: 529" } }),
    ];
    const r = parseTraceText(lines.join("\n"), "t.jsonl");
    expect(r.errors).toEqual([]);
    expect(r.traces.flatMap((t) => t.spans).map((s) => [s.kind, s.name, s.error])).toEqual([
      ["other", "api_error", "API error"],
      ["other", "api_error", "API Error: 529"],
    ]);
  });
});

describe("Claude Code: a tool_use id repeated in one file", () => {
  const line = (messageId: string, block: Record<string, unknown>) =>
    JSON.stringify({ type: "assistant", sessionId: "sess", timestamp: "2026-12-09T10:00:00.000Z", message: { id: messageId, model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "t1", ...block }] } });
  const lookup = { name: "lookup", input: { id: 7, verbose: true } };

  it("keeps an identical repeat once, silently, even with keys in another order", () => {
    const text = [line("m1", lookup), line("m1", { input: { verbose: true, id: 7 }, name: "lookup" }), line("m2", lookup)].join("\n");
    const r = parseTraceText(text, "t.jsonl");
    expect(r.errors).toEqual([]);
    expect(r.notes).toBeUndefined();
    expect(r.traces.flatMap((t) => t.spans).filter((s) => s.kind === "tool")).toHaveLength(1);
  });

  it("reviewer probe: t1 lookup then t1 cancel_order is a problem, so tool-not-called cancel_order is an error", async () => {
    const text = [line("m1", lookup), line("m2", { name: "cancel_order", input: { id: 7 } })].join("\n");
    const r = parseTraceText(text, "t.jsonl");
    expect(r.errors).toEqual(['t.jsonl:2: tool_use "t1" repeats an earlier tool_use id with a different name or input, so only the first copy was kept']);
    expect(r.traces.flatMap((t) => t.spans).filter((s) => s.kind === "tool").map((s) => s.tool?.name)).toEqual(["lookup"]);
    const v = await check(text, "tool-not-called", "cancel_order");
    expect(v.status).toBe("error");
    expect(v.message).toContain('tool_use "t1" repeats an earlier tool_use id');
    expect((await check(text, "step-budget", { tool_calls: 1 })).status).toBe("error");
  });

  it("reports a repeat that differs only in its input, or only in a missing name", () => {
    expect(parseTraceText([line("m1", lookup), line("m1", { name: "lookup", input: { id: 8, verbose: true } })].join("\n"), "t.jsonl").errors).toHaveLength(1);
    const unnamed = parseTraceText([line("m1", lookup), line("m1", { input: lookup.input })].join("\n"), "t.jsonl");
    expect(unnamed.errors).toEqual(['t.jsonl:2: tool_use "t1" repeats an earlier tool_use id with a different name or input, so only the first copy was kept']);
  });

  it("reports a repeat in the same line", () => {
    const text = JSON.stringify({ type: "assistant", message: { id: "m1", model: "m", content: [{ type: "tool_use", id: "t1", ...lookup }, { type: "tool_use", id: "t1", name: "cancel_order", input: {} }] } });
    expect(parseTraceText(text, "t.jsonl").errors).toHaveLength(1);
  });

  it("treats a repeat whose input is nested too deep to compare as different", () => {
    const deep = { name: "lookup", input: { q: nested(MAX_JSON_DEPTH + 1) } };
    const r = parseTraceText([line("m1", deep), line("m1", deep)].join("\n"), "t.jsonl");
    expect(r.errors).toEqual(['t.jsonl:2: tool_use "t1" repeats an earlier tool_use id with a different name or input, so only the first copy was kept']);
  });

  it("never compares blocks with no id, so each one is a call", () => {
    const noId = (name: string) => JSON.stringify({ type: "assistant", message: { id: `m-${name}`, model: "m", content: [{ type: "tool_use", name, input: {} }] } });
    expect(spans([noId("lookup"), noId("cancel_order")].join("\n")).filter((s) => s.kind === "tool").map((s) => s.tool?.name)).toEqual(["lookup", "cancel_order"]);
  });
});

describe("OTel: a known operation that is not a tool call, with tool evidence", () => {
  const span = (name: string, attributes: Record<string, unknown>) => JSON.stringify({ trace_id: "t", span_id: "s1", name, attributes });
  const chat = JSON.stringify({ trace_id: "t", span_id: "c1", name: "chat m", attributes: { "gen_ai.operation.name": "chat" } });

  it("reviewer probe: invoke_agent with gen_ai.tool.name and a tool span name keeps its kind, with a problem", async () => {
    const line = span("execute_tool cancel_order", { "gen_ai.operation.name": "invoke_agent", "gen_ai.tool.name": "cancel_order" });
    const r = parseTraceText(line, "t.jsonl");
    expect(r.traces[0]?.spans[0]).toMatchObject({ kind: "agent" });
    expect(r.traces[0]?.spans[0]?.tool).toBeUndefined();
    expect(r.errors).toEqual([
      't.jsonl:1: span has gen_ai.operation.name "invoke_agent" but gen_ai.tool.name "cancel_order" and the span name "execute_tool cancel_order" mark a tool call, so it was not counted as one',
      "the 1 OTel span read is not an LLM call or a tool call that markscheme recognises, so it may come from an instrumentation whose attributes markscheme does not read (see the trace format in the README)",
    ]);
    const v = await check(`${chat}\n${line}`, "tool-not-called", "cancel_order");
    expect(v.status).toBe("error");
    expect(v.message).toContain('"invoke_agent" but gen_ai.tool.name "cancel_order"');
    expect((await check(`${chat}\n${line}`, "step-budget", { tool_calls: 0 })).status).toBe("error");
  });

  it("names a gen_ai.tool.name that cannot be read, including an empty one, and ignores a null one", () => {
    const problems: string[] = [];
    spanFromRecord({ attributes: { "gen_ai.operation.name": "CHAT", "gen_ai.tool.name": 123 } }, "t", "f", problems);
    spanFromRecord({ attributes: { "gen_ai.operation.name": "chat", "gen_ai.tool.name": "" } }, "t", "f", problems);
    spanFromRecord({ attributes: { "gen_ai.operation.name": "chat", "gen_ai.tool.name": null } }, "t", "f", problems);
    expect(problems).toEqual([
      'span has gen_ai.operation.name "CHAT" but a gen_ai.tool.name (got 123) marks a tool call, so it was not counted as one',
      'span has gen_ai.operation.name "chat" but a gen_ai.tool.name (got "") marks a tool call, so it was not counted as one',
    ]);
  });

  it("does not flag an ordinary span name", () => {
    const problems: string[] = [];
    for (const name of ["chat m", "invoke_agent booker", "tool execute_tool x", "execute_toolbox"]) spanFromRecord({ name, attributes: { "gen_ai.operation.name": "invoke_agent" } }, "t", "f", problems);
    expect(problems).toEqual([]);
  });
});

describe("OTel: an execute_tool span whose tool name sources disagree or cannot be read", () => {
  const otlp = (toolValue: Record<string, unknown>, name: string) => {
    const attributes = [
      { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
      { key: "gen_ai.tool.name", value: toolValue },
    ];
    return JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "e", spanId: "s7", name, attributes }] }] }] });
  };

  it("reviewer probe: a number gen_ai.tool.name falls back to the span name, with a problem", async () => {
    const r = parseTraceText(otlp({ intValue: "123" }, "execute_tool cancel_order"), "doc.json");
    expect(r.traces[0]?.spans[0]?.tool?.name).toBe("cancel_order");
    expect(r.errors).toEqual(['doc.json:1: resourceSpans[0].scopeSpans[0].spans[0]: tool call "s7" has a gen_ai.tool.name that cannot be read (got 123), so it was counted as a call to "cancel_order", the name in its span name']);
  });

  it("an empty OTLP value is no gen_ai.tool.name, so the span name gives the name with no problem", () => {
    const r = parseTraceText(otlp({}, "execute_tool cancel_order"), "doc.json");
    expect(r.traces[0]?.spans[0]?.tool?.name).toBe("cancel_order");
    expect(r.errors).toEqual([]);
  });

  it("a gen_ai.tool.name that differs from the span name is a problem, so tool-not-called on the other name is an error", async () => {
    const line = JSON.stringify({ trace_id: "t", span_id: "s1", name: "execute_tool cancel_order", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup" } });
    const r = parseTraceText(line, "t.jsonl");
    expect(r.traces[0]?.spans[0]?.tool?.name).toBe("lookup");
    expect(r.errors).toEqual(['t.jsonl:1: tool call "s1" has gen_ai.tool.name "lookup" but its span name gives "cancel_order", so it was counted as a call to "lookup"']);
    expect((await check(line, "tool-not-called", "cancel_order")).status).toBe("error");
  });

  it("names that match after trimming, or a bare execute_tool span name, are not a clash", () => {
    const problems: string[] = [];
    spanFromRecord({ name: "execute_tool  lookup ", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": " lookup" } }, "t", "f", problems);
    spanFromRecord({ name: "execute_tool", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup" } }, "t", "f", problems);
    expect(problems).toEqual([]);
  });
});
