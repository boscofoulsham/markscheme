// openai-agents handoffs traced by OpenInference (review round 9, 5.1). The instrumentation writes a handoff as a TOOL
// span named "handoff to <agent>" with no tool.name, while the model asked for transfer_to_<agent>. Such a span counts
// as a call to that default tool name, and a model request of that name must confirm it, so a handoff whose tool the
// app renamed (tool_name_override) is an error rather than a call to the wrong name.
//
// The two fixtures are real span.to_json() lines, exported on 2026-12-10 from an in-memory exporter, not written by
// hand: openinference-instrumentation-openai-agents 2.9.1 with openai-agents 0.27.0 and openai 3.66.0. Runner.run ran
// a "Triage agent" whose handoffs list holds a "Billing agent" with a function tool refund(order: int), on
// OpenAIResponsesModel. Only the HTTP transport was replaced (httpx.MockTransport), returning three Responses API
// bodies: a function_call to the handoff tool (call_h), a function_call to refund (call_r) and a text message.
// - openinference-openai-agents-run.jsonl: the handoff tool has its default name, transfer_to_billing_agent.
// - openinference-openai-agents-run-override.jsonl: the same run with handoff(billing, tool_name_override="escalate").
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { defaultHandoffToolName, openAiAgentsHandoff } from "../src/traces/conventions.ts";
import { parseTraceText } from "../src/traces/index.ts";
import type { AssertionType } from "../src/types.ts";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/traces/${name}`, import.meta.url), "utf8");

async function check(text: string, type: AssertionType, value?: unknown) {
  const r = parseTraceText(text, "t.jsonl");
  return evaluateTrajectory({ type, value }, { caseId: "c", index: 0, output: "", exitCode: 0, traces: r.traces, traceErrors: r.errors });
}

const toolNames = (text: string): string[] =>
  parseTraceText(text, "t.jsonl")
    .traces.flatMap((t) => t.spans)
    .flatMap((s) => (s.tool === undefined ? [] : [s.tool.name]));

/** Nanoseconds for second `s` of the test traces. */
const at = (s: number) => String(1796810400000000000n + BigInt(s) * 1000000000n);

/** A flat span line, in the shape of the reviewer's /tmp/rev9/tr/oa.jsonl. */
function line(spanId: string, name: string, attributes: Record<string, unknown>, start: number, traceId = "t1"): string {
  return JSON.stringify({ trace_id: traceId, span_id: spanId, name, start_time_unix_nano: at(start), end_time_unix_nano: at(start + 1), attributes });
}

/** A Responses API model span that asks for one tool call, as the instrumentation writes it. */
const response = (spanId: string, start: number, callId: string, name: string, traceId = "t1") =>
  line(
    spanId,
    "response",
    {
      "openinference.span.kind": "LLM",
      "llm.model_name": "gpt-5",
      "llm.token_count.prompt": 100,
      "llm.token_count.completion": 20,
      "llm.output_messages.0.message.role": "assistant",
      "llm.output_messages.0.message.tool_calls.0.tool_call.id": callId,
      "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": name,
      "llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments": "{}",
    },
    start,
    traceId,
  );

/** A handoff span: from_agent in input.value, to_agent in output.value and the span name. */
const handoff = (spanId: string, start: number, toAgent = "Billing agent", traceId = "t1") =>
  line(spanId, `handoff to ${toAgent}`, { "openinference.span.kind": "TOOL", "input.value": "Triage agent", "output.value": toAgent }, start, traceId);

const unconfirmed = (spanId: string, toAgent: string, tool: string) =>
  `t.jsonl: span "${spanId}" is an openai-agents handoff to "${toAgent}", counted as a call to "${tool}" (the tool name openai-agents gives it by default), but no model request for "${tool}" in the same trace was matched to it, so the tool the model called is not known (an app can give a handoff tool another name)`;

describe("a real openai-agents run with a handoff", () => {
  const text = fixture("openinference-openai-agents-run.jsonl");

  it("reads the handoff as a call to transfer_to_billing_agent, matched to the model's request, with no trace error", () => {
    const r = parseTraceText(text, "t.jsonl");
    expect(r.errors).toEqual([]);
    expect(r.notes).toBeUndefined();
    expect(toolNames(text)).toEqual(["transfer_to_billing_agent", "refund"]);
  });

  it("lets bans and budgets pass, and still counts the handoff for a ban on it", async () => {
    expect(await check(text, "tool-not-called", "cancel_*")).toMatchObject({ status: "pass" });
    expect(await check(text, "step-budget", 10)).toMatchObject({ status: "pass" });
    expect(await check(text, "tool-called", { name: "refund", args: { order: 1 } })).toMatchObject({ status: "pass" });
    expect(await check(text, "tool-called", "transfer_to_billing_agent")).toMatchObject({ status: "pass" });
    expect(await check(text, "tool-not-called", "transfer_to_*")).toMatchObject({ status: "fail" });
  });
});

describe("a real openai-agents run whose handoff tool was renamed with tool_name_override", () => {
  const text = fixture("openinference-openai-agents-run-override.jsonl");

  it("reports both the request for escalate and the handoff span that no request confirms", () => {
    const r = parseTraceText(text, "t.jsonl");
    expect(r.errors).toHaveLength(2);
    expect(r.errors[0]).toMatch(/^t\.jsonl: span "[0-9a-f]+" asks for a call to "escalate" in llm\.output_messages\.0\.message\.tool_calls\.0 with id "call_h", which matches no tool span's call id/);
    expect(r.errors[1]).toMatch(/^t\.jsonl: span "[0-9a-f]+" is an openai-agents handoff to "Billing agent", counted as a call to "transfer_to_billing_agent" \(the tool name openai-agents gives it by default\), but no model request/);
  });

  it("makes a ban on the renamed tool an error, never a pass", async () => {
    expect(await check(text, "tool-not-called", "escalate")).toMatchObject({ status: "error" });
    expect(await check(text, "step-budget", 10)).toMatchObject({ status: "error" });
  });
});

describe("handoff spans in the instrumentation's shape", () => {
  it("matches the reviewer's /tmp/rev9/tr/oa.jsonl: a request with an id, a handoff span with none", () => {
    const r = parseTraceText([response("r1", 0, "call_h", "transfer_to_billing_agent"), handoff("h1", 1)].join("\n"), "t.jsonl");
    expect(r.errors).toEqual([]);
  });

  it("needs one request for each handoff span", () => {
    const r = parseTraceText([response("r1", 0, "call_h", "transfer_to_billing_agent"), handoff("h1", 1), handoff("h2", 2)].join("\n"), "t.jsonl");
    expect(r.errors).toEqual([unconfirmed("h2", "Billing agent", "transfer_to_billing_agent")]);
  });

  it("does not confirm a handoff with a request from another trace", () => {
    const r = parseTraceText([response("r1", 0, "call_h", "transfer_to_billing_agent", "t0"), handoff("h1", 1)].join("\n"), "t.jsonl");
    expect(r.errors).toHaveLength(2);
    expect(r.errors[1]).toBe(unconfirmed("h1", "Billing agent", "transfer_to_billing_agent"));
  });

  it("does not confirm a handoff with a request that came after it", () => {
    const r = parseTraceText([handoff("h1", 0), response("r1", 1, "call_h", "transfer_to_billing_agent")].join("\n"), "t.jsonl");
    expect(r.errors).toHaveLength(2);
    expect(r.errors[1]).toBe(unconfirmed("h1", "Billing agent", "transfer_to_billing_agent"));
  });

  it("leaves a failed handoff (no to_agent, so the span is named \"handoff\") as an unnamed tool call", () => {
    const failed = line("h1", "handoff", { "openinference.span.kind": "TOOL", "input.value": "Triage agent" }, 1);
    const r = parseTraceText([response("r1", 0, "call_h", "transfer_to_billing_agent"), failed].join("\n"), "t.jsonl");
    expect(toolNames(failed)).toEqual(["(unnamed tool)"]);
    expect(r.errors).toContain('t.jsonl:2: tool call "h1" has no readable tool name (tool.name is missing), so it was counted as a call to an unnamed tool');
  });

  it("names a TOOL span by tool.name or gen_ai.tool.name when it has one, even if its span name looks like a handoff", () => {
    const named = line("h1", "handoff to Billing agent", { "openinference.span.kind": "TOOL", "tool.name": "route", "output.value": "Billing agent" }, 1);
    expect(toolNames(named)).toEqual(["route"]);
    const genAi = line("h1", "handoff to Billing agent", { "openinference.span.kind": "TOOL", "gen_ai.tool.name": "route", "output.value": "Billing agent" }, 1);
    expect(toolNames(genAi)).toEqual(["route"]);
    expect(parseTraceText(genAi, "t.jsonl").errors).toEqual([]);
  });
});

describe("openAiAgentsHandoff", () => {
  it("reads the agent from a span named \"handoff to <agent>\" whose output.value is that agent", () => {
    expect(openAiAgentsHandoff({ "output.value": "Billing agent" }, "handoff to Billing agent")).toEqual({ toAgent: "Billing agent", toolName: "transfer_to_billing_agent" });
  });

  it("gives undefined when the span name and output.value disagree, or either is missing", () => {
    expect(openAiAgentsHandoff({ "output.value": "Sales" }, "handoff to Billing agent")).toBeUndefined();
    expect(openAiAgentsHandoff({}, "handoff to Billing agent")).toBeUndefined();
    expect(openAiAgentsHandoff({ "output.value": "Billing agent" }, "Billing agent")).toBeUndefined();
    expect(openAiAgentsHandoff({ "output.value": "Billing agent" }, undefined)).toBeUndefined();
    expect(openAiAgentsHandoff({ "output.value": "" }, "handoff to ")).toBeUndefined();
  });
});

describe("defaultHandoffToolName", () => {
  // Expected values printed by openai-agents 0.27.0 itself:
  // transform_string_function_style("transfer_to_" + name, warn_on_whitespace=False).
  const vectors: [string, string][] = [
    ["Billing agent", "transfer_to_billing_agent"],
    ["billing", "transfer_to_billing"],
    ["Café-Bot", "transfer_to_caf__bot"],
    ["Agent \u{1F916} 2", "transfer_to_agent___2"],
    ["  Tab\tName ", "transfer_to___tab_name_"],
    ["ÄÖ", "transfer_to___"],
  ];
  for (const [agent, tool] of vectors) {
    it(`names a handoff to ${JSON.stringify(agent)} ${tool}`, () => {
      expect(defaultHandoffToolName(agent)).toBe(tool);
    });
  }
});
