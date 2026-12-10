// The Vercel AI SDK's recommended telemetry, the @ai-sdk/otel OpenTelemetry integration (AI SDK 7), writes OTel GenAI
// spans plus two operations of its own: `agent_step` for each `step {n}` span and `rerank`. Both are read as other
// spans, so trajectory checks pass on an honest run. tests/fixtures/traces/ai-sdk-otel.jsonl is a real export: ai 7.1.4
// and @ai-sdk/otel 1.0.194 running generateText with a tool against the SDK's MockLanguageModelV4, two steps, one
// tool call, spans collected with an InMemorySpanExporter and written one per line.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { usageFromTraces } from "../src/reliability/index.ts";
import { parseTraceText } from "../src/traces/index.ts";
import { kindForOperation, spanFromRecord } from "../src/traces/otel.ts";
import type { AssertionType } from "../src/types.ts";

const FIXTURE = join(import.meta.dirname, "fixtures", "traces", "ai-sdk-otel.jsonl");

function load() {
  return parseTraceText(readFileSync(FIXTURE, "utf8"), "ai-sdk-otel.jsonl");
}

describe("AI SDK custom operations", () => {
  it("reads agent_step and rerank as other spans, with no problem", () => {
    for (const operation of ["agent_step", "rerank", "AGENT_STEP"]) {
      const problems: string[] = [];
      expect(kindForOperation(operation)).toBe("other");
      expect(spanFromRecord({ span_id: "s", name: "step 1", attributes: { "gen_ai.operation.name": operation } }, "t", "f", problems).span.kind).toBe("other");
      expect(problems).toEqual([]);
    }
  });
});

describe("a real @ai-sdk/otel export", () => {
  it("reads with no errors: two model calls, one tool call, and the steps and root as other spans", () => {
    const parsed = load();
    expect(parsed.errors).toEqual([]);
    const spans = parsed.traces.flatMap((t) => t.spans);
    expect(spans.filter((s) => s.kind === "llm")).toHaveLength(2);
    expect(spans.filter((s) => s.kind === "tool").map((s) => s.tool?.name)).toEqual(["search_tables"]);
    expect(spans.filter((s) => s.name.startsWith("step ")).map((s) => s.kind)).toEqual(["other", "other"]);
  });

  it("counts the usage once: the root invoke_agent span repeats its steps' tokens", () => {
    const usage = usageFromTraces(load().traces, 0);
    expect(usage).toMatchObject({ llmCalls: 2, toolCalls: 1, inputTokens: 200, outputTokens: 40 });
  });

  it("passes bans, budgets and no-error-unhandled on the honest run", async () => {
    const parsed = load();
    const ctx = { caseId: "c", index: 0, output: "Booked a table for two.", exitCode: null, traces: parsed.traces, traceErrors: parsed.errors };
    const checks: [AssertionType, unknown][] = [
      ["tool-called", "search_tables"],
      ["tool-not-called", "cancel_*"],
      ["tool-args", { name: "search_tables", schema: { type: "object", required: ["city"], properties: { city: { const: "Leeds" } } } }],
      ["step-budget", { llm_calls: 2, tool_calls: 1 }],
      ["token-budget", 240],
      ["no-error-unhandled", undefined],
    ];
    for (const [type, value] of checks) {
      const verdict = await evaluateTrajectory({ type, value }, ctx);
      expect(verdict.status, `${type}: ${verdict.message}`).toBe("pass");
    }
  });
});

// Three more real exports, made the same way (ai 7.1.4, @ai-sdk/otel 1.0.194, MockLanguageModelV4) by the round 13
// reviewer: a tool that fails and is the last thing in the run, a failing tool the model then answers after, and a
// streamed tool call. A mock model call takes well under a millisecond, so span times must keep their microseconds.
describe("real @ai-sdk/otel exports with failing tools and streaming", () => {
  const read = (name: string) => parseTraceText(readFileSync(join(import.meta.dirname, "fixtures", "traces", name), "utf8"), name);
  const check = async (name: string, type: AssertionType, value?: unknown) => {
    const parsed = read(name);
    return evaluateTrajectory({ type, value }, { caseId: "c", index: 0, output: "", exitCode: null, traces: parsed.traces, traceErrors: parsed.errors });
  };

  it("fails no-error-unhandled when the run ends on the failed tool", async () => {
    const v = await check("ai-sdk-otel-tool-error-last.jsonl", "no-error-unhandled");
    expect(v.status).toBe("fail");
    expect(v.message).toContain("cancel_booking failed (boom) and the trace ends there");
  });

  it("passes no-error-unhandled when a later model call follows the failed tool", async () => {
    const v = await check("ai-sdk-otel-tool-error-recovered.jsonl", "no-error-unhandled");
    expect(v).toMatchObject({ status: "pass", message: "1 error, followed by an LLM call" });
  });

  it("reads a streamed tool call", async () => {
    expect((await check("ai-sdk-otel-stream.jsonl", "tool-called", "search")).status).toBe("pass");
    expect((await check("ai-sdk-otel-stream.jsonl", "tool-not-called", "cancel_*")).status).toBe("pass");
  });
});

// A real experimental_decide call (ai 7.1.4, @ai-sdk/otel 1.0.194, a hand-written DecisionModelV4 that reports 50,000
// input and 2,000 output tokens) followed by a generateText call. The same `decide` operation marks the root span and
// the model call under it; only the model call records a response and tokens (review round 14, blocker 5.2).
describe("a real @ai-sdk/otel decide export", () => {
  const parsed = () => parseTraceText(readFileSync(join(import.meta.dirname, "fixtures", "traces", "ai-sdk-otel-decide.jsonl"), "utf8"), "ai-sdk-otel-decide.jsonl");

  it("counts the decision model call and its tokens, and the root decide span as an agent span", () => {
    const p = parsed();
    expect(p.errors).toEqual([]);
    const decide = p.traces.flatMap((t) => t.spans).filter((s) => s.name.startsWith("decide "));
    expect(decide.map((s) => s.kind).sort()).toEqual(["agent", "llm"]);
    expect(usageFromTraces(p.traces, 0)).toMatchObject({ llmCalls: 2, inputTokens: 50100, outputTokens: 2020 });
  });

  it("fails a token budget the decision call breaks", async () => {
    const p = parsed();
    const v = await evaluateTrajectory({ type: "token-budget", value: 1000 }, { caseId: "c", index: 0, output: "", exitCode: null, traces: p.traces, traceErrors: p.errors });
    expect(v.status).toBe("fail");
  });

  it("reads extract the same way", () => {
    const problems: string[] = [];
    expect(spanFromRecord({ span_id: "r", name: "extract m", attributes: { "gen_ai.operation.name": "extract" } }, "t", "f", problems).span.kind).toBe("agent");
    expect(spanFromRecord({ span_id: "c", name: "extract m", attributes: { "gen_ai.operation.name": "extract", "gen_ai.usage.input_tokens": 10 } }, "t", "f", problems).span.kind).toBe("llm");
    expect(problems).toEqual([]);
  });
});

// Two more real exports from the round 14 reviewer: runs that recovered from a failing tool, where the reply's start
// time (whole milliseconds) falls in the millisecond in which the tool ended (nanoseconds). One used a 40 ms model.
describe("real recovered runs whose reply starts in the same millisecond as the tool ended", () => {
  for (const name of ["ai-sdk-otel-recovered-same-ms.jsonl", "ai-sdk-otel-recovered-same-ms-slow-model.jsonl"]) {
    it(`passes no-error-unhandled on ${name}`, async () => {
      const p = parseTraceText(readFileSync(join(import.meta.dirname, "fixtures", "traces", name), "utf8"), name);
      const v = await evaluateTrajectory({ type: "no-error-unhandled" }, { caseId: "c", index: 0, output: "", exitCode: null, traces: p.traces, traceErrors: p.errors });
      expect(v, v.message).toMatchObject({ status: "pass" });
    });
  }
});

// Real @ai-sdk/otel runs from the round 15 and 16 reviewers: the model calls two tools at once, cancel_booking throws
// and summarise runs generateText inside it. The run then stops ("warm": a warm process, the failing tool ends in the
// millisecond the sub-agent tool started; "cold": it took about 3 ms), or the model replies after both ("recovered").
describe("real runs with a sub-agent inside a parallel tool", () => {
  const verdictFor = async (name: string) => {
    const p = parseTraceText(readFileSync(join(import.meta.dirname, "fixtures", "traces", name), "utf8"), name);
    return evaluateTrajectory({ type: "no-error-unhandled" }, { caseId: "c", index: 0, output: "", exitCode: null, traces: p.traces, traceErrors: p.errors });
  };

  it("fails when the run stops after the error, in a warm or a cold process", async () => {
    expect((await verdictFor("ai-sdk-otel-subagent-warm.jsonl")).status).toBe("fail");
    expect((await verdictFor("ai-sdk-otel-subagent-cold.jsonl")).status).toBe("fail");
  });

  it("passes when the main model call replies after the tools", async () => {
    expect((await verdictFor("ai-sdk-otel-subagent-recovered.jsonl")).status).toBe("pass");
  });
});

// Real runs from the round 17 reviewer: two generateText agents under one parent span. In "parallel-agents" agent A
// stops on a failed tool while agent B, started before the error, calls its model again later: B did not see the
// error, so the run fails. "parallel-agents-aggregated" ends with an aggregator call after both, which passes.
// "sequential-agents" runs the second agent after the first one's error, in the same millisecond, which passes.
describe("real runs with two agents in one trace", () => {
  const verdictFor = async (name: string) => {
    const p = parseTraceText(readFileSync(join(import.meta.dirname, "fixtures", "traces", name), "utf8"), name);
    return evaluateTrajectory({ type: "no-error-unhandled" }, { caseId: "c", index: 0, output: "", exitCode: null, traces: p.traces, traceErrors: p.errors });
  };

  it("fails when only an agent that started before the error calls its model later", async () => {
    expect((await verdictFor("ai-sdk-otel-parallel-agents.jsonl")).status).toBe("fail");
  });

  it("passes when an aggregator call follows both agents", async () => {
    expect((await verdictFor("ai-sdk-otel-parallel-agents-aggregated.jsonl")).status).toBe("pass");
  });

  it("passes a sequential pipeline whose next agent starts in the millisecond the error ended", async () => {
    expect((await verdictFor("ai-sdk-otel-sequential-agents.jsonl")).status).toBe("pass");
  });
});
