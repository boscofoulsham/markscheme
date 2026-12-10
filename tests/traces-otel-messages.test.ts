// Two OTel inputs that used to hide a tool call silently:
// - an OTLP attribute list that gives a key twice with different values (the reader kept the last one silently);
// - a chat span whose gen_ai.output.messages (or input messages) holds a tool_call part, with no execute_tool span.
// Both are now trace errors, so bans and budgets return an error instead of a pass.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { loadTraces, parseTraceText } from "../src/traces/index.ts";
import { MAX_LINK_PROBLEMS } from "../src/traces/links.ts";
import { anyValue, readAttributes } from "../src/traces/otel.ts";
import type { Trace } from "../src/types.ts";

const str = (stringValue: string) => ({ stringValue });
const kv = (key: string, value: unknown) => ({ key, value });

const banCancel = (traces: Trace[], traceErrors: string[]) =>
  evaluateTrajectory({ type: "tool-not-called", value: "cancel_*" }, { caseId: "c", index: 0, output: "", exitCode: null, traces, traceErrors });

describe("duplicate OTLP attribute keys", () => {
  it("reports a key given twice with different values and keeps the last one", () => {
    const problems: string[] = [];
    const attrs = readAttributes([kv("gen_ai.tool.name", str("cancel_order")), kv("gen_ai.tool.name", str("lookup"))], 0, problems);
    expect(attrs["gen_ai.tool.name"]).toBe("lookup");
    expect(problems).toEqual(['attribute "gen_ai.tool.name" is given more than once with different values, so the last one was used']);
  });

  it("accepts a key repeated with the same value", () => {
    const problems: string[] = [];
    expect(readAttributes([kv("a", { intValue: "3" }), kv("a", { intValue: 3 })], 0, problems)).toEqual({ a: 3 });
    expect(problems).toEqual([]);
  });

  it("reports a clash inside a key-value list value too", () => {
    const problems: string[] = [];
    const value = anyValue({ kvlistValue: { values: [kv("path", str("/tmp")), kv("path", str("/etc/passwd"))] } }, 0, problems);
    expect(value).toEqual({ path: "/etc/passwd" });
    expect(problems).toHaveLength(1);
  });

  it("makes a ban on the hidden name an error (the reviewer's dup.jsonl)", async () => {
    const envelope = {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                { traceId: "t1", spanId: "s2", name: "tool", attributes: [kv("gen_ai.operation.name", str("execute_tool")), kv("gen_ai.tool.name", str("cancel_order")), kv("gen_ai.tool.name", str("lookup"))] },
              ],
            },
          ],
        },
      ],
    };
    const parsed = parseTraceText(JSON.stringify(envelope), "dup.jsonl");
    expect(parsed.errors).toEqual(['dup.jsonl:1: resourceSpans[0].scopeSpans[0].spans[0]: attribute "gen_ai.tool.name" is given more than once with different values, so the last one was used']);
    expect((await banCancel(parsed.traces, parsed.errors)).status).toBe("error");
  });
});

/** A flat chat span whose output messages ask for the given tool calls. */
function chatSpan(spanId: string, parts: unknown[], attribute = "gen_ai.output.messages", asText = true): string {
  const messages = [{ role: "assistant", parts }];
  return JSON.stringify({ trace_id: "t1", span_id: spanId, name: "chat", attributes: { "gen_ai.operation.name": "chat", [attribute]: asText ? JSON.stringify(messages) : messages } });
}

const toolSpan = (spanId: string, name: string, callId?: string) =>
  JSON.stringify({ trace_id: "t1", span_id: spanId, name: `execute_tool ${name}`, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, ...(callId ? { "gen_ai.tool.call.id": callId } : {}) } });

const toolCount = (traces: Trace[]) => traces.flatMap((t) => t.spans).filter((s) => s.kind === "tool").length;

describe("tool_call parts in model messages", () => {
  it("are a trace error when no tool span has their id (the reviewer's attrs-flat.jsonl, no id)", async () => {
    const parsed = parseTraceText(chatSpan("s1", [{ type: "tool_call", name: "cancel_order", arguments: {} }]), "attrs-flat.jsonl");
    expect(parsed.errors).toEqual([
      'attrs-flat.jsonl: span "s1" asks for a call to "cancel_order" in gen_ai.output.messages with no id, and the same trace has no "cancel_order" tool span that started no earlier than this span and is not matched to another call, so it was not counted as a tool call',
    ]);
    expect(toolCount(parsed.traces)).toBe(0);
    expect((await banCancel(parsed.traces, parsed.errors)).status).toBe("error");
  });

  it("are a trace error when their id matches no tool span", () => {
    const parsed = parseTraceText([chatSpan("s1", [{ type: "tool_call", id: "call_9", name: "cancel_order" }]), toolSpan("s2", "lookup", "call_1")].join("\n"), "t.jsonl");
    expect(parsed.errors).toEqual([
      't.jsonl: span "s1" asks for a call to "cancel_order" in gen_ai.output.messages with id "call_9", which matches no tool span\'s call id, and the same trace has no "cancel_order" tool span with no call id that started no earlier than this span and is not matched to another call, so it was not counted as a tool call',
    ]);
  });

  it("match the execute_tool span of the same call id, which is counted once", async () => {
    const text = [
      chatSpan("s1", [{ type: "text", content: "cancelling" }, { type: "tool_call", id: "call_1", name: "cancel_order", arguments: { id: 7 } }]),
      toolSpan("s2", "cancel_order", "call_1"),
      // The next turn repeats the call in its input messages.
      chatSpan("s3", [{ type: "tool_call", id: "call_1", name: "cancel_order" }], "gen_ai.input.messages", false),
    ].join("\n");
    const parsed = parseTraceText(text, "t.jsonl");
    expect(parsed.errors).toEqual([]);
    expect(toolCount(parsed.traces)).toBe(1);
    expect(await banCancel(parsed.traces, parsed.errors)).toMatchObject({ status: "fail", message: "called cancel_* 1 time (cancel_order), but it must not be called" });
  });

  it("match a tool span in another file of the same load", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-messages-"));
    writeFileSync(join(dir, "a.jsonl"), chatSpan("s1", [{ type: "tool_call", id: "call_1", name: "lookup" }]));
    writeFileSync(join(dir, "b.jsonl"), toolSpan("s2", "lookup", "call_1"));
    expect((await loadTraces(["."], dir)).errors).toEqual([]);
    expect((await loadTraces(["a.jsonl"], dir)).errors).toHaveLength(1);
  });

  it("report one repeated call id once, whichever messages repeat it", () => {
    const part = { type: "tool_call", id: "call_1", name: "lookup" };
    const parsed = parseTraceText([chatSpan("s1", [part]), chatSpan("s2", [part], "gen_ai.input.messages"), chatSpan("s3", [part], "gen_ai.input.messages")].join("\n"), "t.jsonl");
    expect(parsed.errors).toHaveLength(1);
  });

  it("are reported with no name when the name cannot be read, and parts of other types are ignored", () => {
    const parsed = parseTraceText(chatSpan("s1", [{ type: "tool_call", name: 42 }, { type: "tool_call_response", id: "x", response: "ok" }, "junk"]), "t.jsonl");
    expect(parsed.errors).toEqual(['t.jsonl: span "s1" asks for a call to a tool with no readable name in gen_ai.output.messages with no id, which no tool span can match, so it was not counted as a tool call']);
  });

  it("make an unreadable messages attribute a trace error only when it mentions tool_call", () => {
    const span = (messages: unknown) => JSON.stringify({ trace_id: "t1", span_id: "s1", name: "chat", attributes: { "gen_ai.operation.name": "chat", "gen_ai.output.messages": messages } });
    expect(parseTraceText(span('[{"role":"assistant","parts":[{"type":"tool_call","name":"cancel_order"...[truncated]'), "t.jsonl").errors).toEqual([
      't.jsonl:1: gen_ai.output.messages mentions "tool_call" but is not a list of messages, so its tool calls could not be checked',
    ]);
    expect(parseTraceText(span("Sure, here is the answer...[truncated]"), "t.jsonl").errors).toEqual([]);
    expect(parseTraceText(span({ role: "assistant" }), "t.jsonl").errors).toEqual([]);
  });

  it(`list at most ${MAX_LINK_PROBLEMS} unmatched parts, then a count of the rest`, () => {
    const lines = Array.from({ length: MAX_LINK_PROBLEMS + 5 }, (_, i) => chatSpan(`s${i}`, [{ type: "tool_call", name: "lookup" }]));
    const parsed = parseTraceText(lines.join("\n"), "t.jsonl");
    expect(parsed.errors).toHaveLength(MAX_LINK_PROBLEMS + 1);
    expect(parsed.errors.at(-1)).toBe("and 5 more tool calls that could not be checked, for the reasons above");
  });

  it("are read from OTLP envelopes, where the messages are a string attribute", () => {
    const envelope = {
      resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "t1", spanId: "s1", name: "chat", attributes: [kv("gen_ai.operation.name", str("chat")), kv("gen_ai.output.messages", str(JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "cancel_order" }] }])))] }] }] }],
    };
    expect(parseTraceText(JSON.stringify(envelope), "e.json").errors).toHaveLength(1);
  });
});
