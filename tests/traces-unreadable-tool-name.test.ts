// Tool calls whose name cannot be read, and spans whose operation name is unknown, must never let an absence check or a
// budget pass. Each probe below is a case the reviewer found failing open: the reader now records a trace problem, so
// tool-not-called and step-budget return an error (or a fail that stands), never a pass.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { runSuite } from "../src/runner.ts";
import { parseTraceText } from "../src/traces/index.ts";
import { UNNAMED_TOOL, readToolName } from "../src/traces/json.ts";
import { spanFromRecord } from "../src/traces/otel.ts";
import type { AssertionType, SuiteConfig, TraceSpan } from "../src/types.ts";

const CHAT = JSON.stringify({ trace_id: "t", span_id: "c1", name: "chat m", attributes: { "gen_ai.operation.name": "chat" } });

/** A flat OTel span line with the given span name and attributes. */
const otelSpan = (name: string, attributes: Record<string, unknown>, spanId = "s1") => JSON.stringify({ trace_id: "t", span_id: spanId, name, attributes });

/** A Claude Code transcript: one assistant message with one tool_use block. */
const transcript = (block: Record<string, unknown>) =>
  JSON.stringify({ type: "assistant", sessionId: "sess", timestamp: "2026-12-09T10:00:00.000Z", message: { id: "msg_1", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "toolu_1", input: {}, ...block }] } });

async function check(text: string, type: AssertionType, value: unknown) {
  const r = parseTraceText(text, "t.jsonl");
  return evaluateTrajectory({ type, value }, { caseId: "c", index: 0, output: "", exitCode: 0, traces: r.traces, traceErrors: r.errors });
}

function spans(text: string): TraceSpan[] {
  return parseTraceText(text, "t.jsonl").traces.flatMap((t) => t.spans);
}

describe("readToolName", () => {
  it("trims a text name and refuses anything blank or not text", () => {
    expect(readToolName("cancel_order")).toBe("cancel_order");
    expect(readToolName("  cancel_order\n")).toBe("cancel_order");
    for (const bad of ["", "   ", "\t\n", ["cancel_order"], 42, null, undefined, { name: "x" }, true]) expect(readToolName(bad), JSON.stringify(bad)).toBeUndefined();
  });
});

describe("OTel: an execute_tool span with no readable tool name", () => {
  const NAMES: Array<[string, unknown, string]> = [
    ["a list", ["cancel_order"], "a list"],
    ["an empty string", "", '""'],
    ["white space", "   ", '"   "'],
    ["a number", 7, "7"],
    ["missing", undefined, ""],
  ];

  for (const [label, toolName, shown] of NAMES) {
    const attributes = { "gen_ai.operation.name": "execute_tool", ...(toolName === undefined ? {} : { "gen_ai.tool.name": toolName }) };
    const line = otelSpan("tool", attributes);
    const state = toolName === undefined ? "is missing" : `is ${shown}`;

    it(`${label}: becomes a call to an unnamed tool, with a problem naming the span id`, () => {
      const r = parseTraceText(line, "t.jsonl");
      expect(r.traces[0]?.spans[0]).toMatchObject({ kind: "tool", tool: { name: UNNAMED_TOOL } });
      expect(r.errors).toEqual([`t.jsonl:1: tool call "s1" has no readable tool name (gen_ai.tool.name ${state}, and the span name is not "execute_tool <name>"), so it was counted as a call to an unnamed tool`]);
    });

    it(`${label}: tool-not-called cancel_* is an error, never a pass`, async () => {
      const v = await check(`${CHAT}\n${line}`, "tool-not-called", "cancel_*");
      expect(v.status).toBe("error");
      expect(v.message).toContain('tool call "s1" has no readable tool name');
    });

    it(`${label}: tool-called cancel_order is an error, since the unnamed call may be it`, async () => {
      expect((await check(`${CHAT}\n${line}`, "tool-called", "cancel_order")).status).toBe("error");
    });

    it(`${label}: step-budget counts the call, so a broken tool budget fails and a kept one is an error`, async () => {
      expect((await check(`${CHAT}\n${line}`, "step-budget", { tool_calls: 0 })).status).toBe("fail");
      expect((await check(`${CHAT}\n${line}`, "step-budget", { tool_calls: 5 })).status).toBe("error");
      expect((await check(`${CHAT}\n${line}`, "step-budget", 5)).status).toBe("error");
    });
  }

  it("takes the name from a span name 'execute_tool <name>', with a problem for the unreadable gen_ai.tool.name, so checks see the call", async () => {
    for (const [toolName, shown] of [[["cancel_order"], "a list"], ["", '""'], ["  ", '"  "']] as const) {
      const line = otelSpan("execute_tool cancel_order", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": toolName });
      const r = parseTraceText(line, "t.jsonl");
      expect(r.traces[0]?.spans[0]?.tool?.name).toBe("cancel_order");
      expect(r.errors).toEqual([`t.jsonl:1: tool call "s1" has a gen_ai.tool.name that cannot be read (got ${shown}), so it was counted as a call to "cancel_order", the name in its span name`]);
      expect((await check(`${CHAT}\n${line}`, "tool-not-called", "cancel_*")).status).toBe("fail");
      expect((await check(`${CHAT}\n${line}`, "tool-called", "cancel_order")).status).toBe("pass");
    }
  });

  it("does not take a name from a bare 'execute_tool' span name", () => {
    const r = parseTraceText(otelSpan("execute_tool  ", { "gen_ai.operation.name": "execute_tool" }), "t.jsonl");
    expect(r.traces[0]?.spans[0]?.tool?.name).toBe(UNNAMED_TOOL);
    expect(r.errors).toHaveLength(1);
  });

  it("trims white space around a tool name, so a padded name still matches its pattern", async () => {
    const line = otelSpan("tool", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": " cancel_order " });
    expect(spans(line)[0]?.tool?.name).toBe("cancel_order");
    expect((await check(line, "tool-not-called", "cancel_*")).status).toBe("fail");
  });

  it("reads a list value from OTLP key-value pairs the same way", () => {
    const pairs = [
      { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
      { key: "gen_ai.tool.name", value: { arrayValue: { values: [{ stringValue: "cancel_order" }] } } },
    ];
    const doc = { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "e", spanId: "s7", name: "tool", attributes: pairs }] }] }] };
    const r = parseTraceText(JSON.stringify(doc), "doc.json");
    expect(r.traces[0]?.spans[0]?.tool?.name).toBe(UNNAMED_TOOL);
    expect(r.errors).toEqual([
      'doc.json:1: resourceSpans[0].scopeSpans[0].spans[0]: tool call "s7" has no readable tool name (gen_ai.tool.name is a list, and the span name is not "execute_tool <name>"), so it was counted as a call to an unnamed tool',
    ]);
  });

  it("quotes at most 100 characters of a long span id", () => {
    const problems: string[] = [];
    spanFromRecord({ span_id: "i".repeat(5000), attributes: { "gen_ai.operation.name": "execute_tool" } }, "t", "f", problems);
    expect(problems).toHaveLength(1);
    expect(problems[0]).not.toContain("i".repeat(101));
    expect(problems[0]?.length).toBeLessThan(300);
  });
});

describe("OTel: a span named 'execute_tool <name>' with a missing, unknown or unreadable operation name", () => {
  const OPERATIONS: Array<[string, unknown, string]> = [
    ["unknown", "tool_call", 'has gen_ai.operation.name "tool_call", which is not a known operation'],
    ["missing", undefined, "has no gen_ai.operation.name"],
    ["not text", ["execute_tool"], "has a gen_ai.operation.name that is not text (got a list)"],
  ];

  for (const [label, operation, because] of OPERATIONS) {
    const line = otelSpan("execute_tool cancel_order", operation === undefined ? {} : { "gen_ai.operation.name": operation });

    it(`${label}: counts as a call to the tool the span name gives, with a problem naming the operation`, () => {
      const r = parseTraceText(line, "t.jsonl");
      expect(r.traces[0]?.spans[0]).toMatchObject({ kind: "tool", name: "execute_tool cancel_order", tool: { name: "cancel_order" } });
      expect(r.errors).toEqual([`t.jsonl:1: span is named "execute_tool cancel_order" but ${because}, so it was counted as a call to that tool`]);
    });

    it(`${label}: tool-not-called cancel_* fails with a warning, tool-called passes with a warning`, async () => {
      const banned = await check(`${CHAT}\n${line}`, "tool-not-called", "cancel_*");
      expect(banned.status).toBe("fail");
      expect(banned.message).toContain("warning: some trace lines could not be read");
      const required = await check(`${CHAT}\n${line}`, "tool-called", "cancel_order");
      expect(required.status).toBe("pass");
      expect(required.message).toContain("warning: some trace lines could not be read");
    });

    it(`${label}: step-budget counts the call`, async () => {
      expect((await check(`${CHAT}\n${line}`, "step-budget", { tool_calls: 0 })).status).toBe("fail");
      expect((await check(`${CHAT}\n${line}`, "step-budget", { tool_calls: 1 })).status).toBe("error");
    });
  }

  it("matches the span name prefix in any letter case", () => {
    expect(spans(otelSpan("EXECUTE_TOOL cancel_order", { "gen_ai.operation.name": "tool_call" }))[0]?.tool?.name).toBe("cancel_order");
  });

  it("keeps the kind of a known operation that is not a tool call, with a problem for the tool span name", () => {
    const r = parseTraceText(otelSpan("execute_tool search", { "gen_ai.operation.name": "chat" }), "t.jsonl");
    expect(r.traces[0]?.spans[0]?.kind).toBe("llm");
    expect(r.errors).toEqual(['t.jsonl:1: span has gen_ai.operation.name "chat" but the span name "execute_tool search" marks a tool call, so it was not counted as one']);
  });

  it("prefers gen_ai.tool.name over the span name", () => {
    const r = parseTraceText(otelSpan("execute_tool other", { "gen_ai.operation.name": "tool_call", "gen_ai.tool.name": "cancel_order" }), "t.jsonl");
    expect(r.traces[0]?.spans[0]?.tool?.name).toBe("cancel_order");
    expect(r.errors[0]).toContain('span has gen_ai.tool.name "cancel_order" but gen_ai.operation.name "tool_call"');
  });
});

describe("OTel: an unknown operation name with no sign of a tool", () => {
  const line = otelSpan("step", { "gen_ai.operation.name": "tool_call" });

  it("is not counted as a call, with a problem naming the operation", () => {
    const r = parseTraceText(line, "t.jsonl");
    expect(r.traces[0]?.spans[0]?.kind).toBe("other");
    expect(r.errors).toEqual(['t.jsonl:1: span has gen_ai.operation.name "tool_call", which is not a known operation, so it was not counted as an LLM or tool call', "the 1 OTel span read is not an LLM call or a tool call that markscheme recognises, so it may come from an instrumentation whose attributes markscheme does not read (see the trace format in the README)"]);
  });

  it("makes tool-not-called, tool-called and step-budget an error, never a pass", async () => {
    expect((await check(`${CHAT}\n${line}`, "tool-not-called", "cancel_*")).status).toBe("error");
    expect((await check(`${CHAT}\n${line}`, "tool-called", "cancel_order")).status).toBe("error");
    expect((await check(`${CHAT}\n${line}`, "step-budget", { llm_calls: 5, tool_calls: 5 })).status).toBe("error");
  });

  it("reports an operation name that is not text", () => {
    const r = parseTraceText(otelSpan("step", { "gen_ai.operation.name": { op: "chat" } }), "t.jsonl");
    expect(r.errors).toEqual(["t.jsonl:1: span has a gen_ai.operation.name that is not text (got an object), so it was not counted as an LLM or tool call", "the 1 OTel span read is not an LLM call or a tool call that markscheme recognises, so it may come from an instrumentation whose attributes markscheme does not read (see the trace format in the README)"]);
  });

  it("quotes at most 100 characters of a long operation name", () => {
    const r = parseTraceText(otelSpan("step", { "gen_ai.operation.name": "o".repeat(5000) }), "t.jsonl");
    expect(r.errors).toHaveLength(2);
    expect(r.errors[0]).not.toContain("o".repeat(101));
    expect(r.errors[0]?.length).toBeLessThan(300);
  });

  it("stays silent for a span with no operation name and no tool name, such as an HTTP span, beside an LLM call", () => {
    for (const operation of [undefined, "", null]) {
      const r = parseTraceText(`${CHAT}\n${otelSpan("GET /orders", operation === undefined ? {} : { "gen_ai.operation.name": operation })}`, "t.jsonl");
      expect(r.traces[0]?.spans.find((s) => s.name === "GET /orders")?.kind).toBe("other");
      expect(r.errors).toEqual([]);
    }
  });
});

describe("Claude Code: a tool_use block with no readable name", () => {
  const BLOCKS: Array<[string, Record<string, unknown>, string]> = [
    ["missing", {}, "none"],
    ["a list", { name: ["cancel_order"] }, "a list"],
    ["an empty string", { name: "" }, '""'],
    ["white space", { name: "  " }, '"  "'],
    ["a number", { name: 3 }, "3"],
  ];

  for (const [label, block, got] of BLOCKS) {
    const line = transcript(block);

    it(`${label}: becomes a call to an unnamed tool, with a problem naming the tool_use id`, () => {
      const r = parseTraceText(line, "s.jsonl");
      const tool = r.traces[0]?.spans.find((s) => s.kind === "tool");
      expect(tool).toMatchObject({ id: "toolu_1", name: `execute_tool ${UNNAMED_TOOL}`, tool: { name: UNNAMED_TOOL } });
      expect(r.errors).toEqual([`s.jsonl:1: tool_use "toolu_1" has no readable name (got ${got}), so it was counted as a call to an unnamed tool`]);
    });

    it(`${label}: tool-not-called and tool-called are errors; step-budget counts the call`, async () => {
      expect((await check(line, "tool-not-called", "cancel_*")).status).toBe("error");
      expect((await check(line, "tool-called", "cancel_order")).status).toBe("error");
      expect((await check(line, "step-budget", { tool_calls: 0 })).status).toBe("fail");
      expect((await check(line, "step-budget", { tool_calls: 5 })).status).toBe("error");
    });
  }

  it("reports a repeated tool_use id once", () => {
    const r = parseTraceText(`${transcript({ name: "" })}\n${transcript({ name: "" })}`, "s.jsonl");
    expect(r.errors).toHaveLength(1);
  });

  it("trims white space around a name, so a padded name still matches its pattern", async () => {
    const line = transcript({ name: " cancel_order " });
    expect(parseTraceText(line, "s.jsonl").errors).toEqual([]);
    expect((await check(line, "tool-not-called", "cancel_*")).status).toBe("fail");
  });
});

describe("reviewer repros through the runner: the suite does not pass", () => {
  async function runCase(lines: string[], assert: SuiteConfig["cases"][number]["assert"]) {
    const dir = mkdtempSync(join(tmpdir(), "ms-unnamed-tool-"));
    writeFileSync(join(dir, "t.jsonl"), `${lines.join("\n")}\n`);
    const config: SuiteConfig = { version: 1, name: "r", threshold: 1, cases: [{ id: "c", input: "", output: "x", traces: ["t.jsonl"], assert }] };
    return runSuite(config, { cwd: dir });
  }

  const probes: Array<[string, string]> = [
    ["OTel tool name given as a list", otelSpan("tool", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": ["cancel_order"] })],
    ["OTel empty tool name", otelSpan("tool", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "" })],
    ["OTel unknown operation, no tool name", otelSpan("execute_tool cancel_order", { "gen_ai.operation.name": "tool_call" })],
    ["Claude Code tool_use with no name", transcript({})],
  ];

  for (const [label, line] of probes) {
    it(`${label}: tool-not-called cancel_* does not pass`, async () => {
      const result = await runCase([CHAT, line], [{ type: "tool-not-called", value: "cancel_*" }]);
      expect(["fail", "error"]).toContain(result.cases[0]?.checks[0]?.status);
      expect(result.passed).toBe(false);
    });
  }
});
