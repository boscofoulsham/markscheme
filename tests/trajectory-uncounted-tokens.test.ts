// Token and cost budgets when some LLM spans have no token counts. A span without a count the budget needs is not taken
// as zero: the budget is an error naming how many spans were not counted, unless the counted spans alone already break
// it (a fail). The deprecated OTel names gen_ai.usage.prompt_tokens and completion_tokens are read as input and output.
import { describe, expect, it } from "vitest";
import type { AssertionContext } from "../src/assertions.ts";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { parseTraceText } from "../src/traces/index.ts";
import type { AssertionType, Trace, TraceSpan } from "../src/types.ts";

let nextId = 0;

/** An LLM span with the given counts (left out when undefined). */
function llm(input?: number, output?: number): TraceSpan {
  nextId += 1;
  return { id: `l${nextId}`, kind: "llm", name: "chat", startMs: nextId, endMs: nextId + 1, model: "claude-haiku-5-5", ...(input === undefined ? {} : { inputTokens: input }), ...(output === undefined ? {} : { outputTokens: output }) };
}

const ctx = (traces: Trace[]): AssertionContext => ({ caseId: "c", index: 0, output: "", exitCode: null, traces });
const run = (type: AssertionType, value: unknown, spans: TraceSpan[]) => evaluateTrajectory({ type, value }, ctx([{ id: "t", format: "otel-genai", spans }]));

/** One flat OTel chat span line with these attributes. */
function chat(id: string, attributes: Record<string, unknown>): string {
  return JSON.stringify({ trace_id: "t", span_id: id, name: "chat", attributes: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "claude-haiku-5-5", ...attributes } });
}

describe("token-budget with LLM spans that have no counts", () => {
  it("is an error naming how many spans were not counted when the counted ones are within budget", async () => {
    expect(await run("token-budget", 100, [llm(10, 5), llm()])).toMatchObject({
      status: "error",
      message: "1 of 2 LLM spans has no input or output token count, so the budget cannot be checked: the spans that were counted used 15 tokens (input 10, output 5)",
      details: { totalTokens: 15, uncountedSpans: 1 },
    });
  });

  it("fails when the counted spans alone break the budget, and says the rest could only add more", async () => {
    expect(await run("token-budget", 100, [llm(95_000, 5), llm(), llm()])).toMatchObject({
      status: "fail",
      message: "95,005 total tokens, over the budget of 100; 2 of 3 LLM spans have no input or output token count, which could only add more",
    });
  });

  it("counts a span with only an input count as uncounted for a total budget", async () => {
    expect(await run("token-budget", 100, [llm(10, 5), llm(10)])).toMatchObject({ status: "error", details: { uncountedSpans: 1 } });
  });

  it("needs only the counts that the limits use", async () => {
    expect(await run("token-budget", { input: 100 }, [llm(10, 5), llm(10)])).toMatchObject({ status: "pass", message: "25 tokens (input 20, output 5), within budget (input at most 100)" });
    expect(await run("token-budget", { output: 100 }, [llm(10, 5), llm(10)])).toMatchObject({
      status: "error",
      message: "1 of 2 LLM spans has no output token count, so the budget cannot be checked: the spans that were counted used 25 tokens (input 20, output 5)",
    });
    expect(await run("token-budget", { input: 100 }, [llm(10, 5), llm(undefined, 5)])).toMatchObject({ status: "error", message: expect.stringMatching(/^1 of 2 LLM spans has no input token count/) as unknown });
  });

  it("keeps the old error when no span has any count", async () => {
    expect(await run("token-budget", 100, [llm(), llm()])).toMatchObject({ status: "error", message: "the traces have no LLM spans with token counts" });
  });

  it("passes as before when every span is counted", async () => {
    expect(await run("token-budget", 100, [llm(10, 5), llm(20, 5)])).toMatchObject({ status: "pass", message: "40 tokens (input 30, output 10), within budget (total at most 100)" });
  });
});

describe("cost-budget with LLM spans that have no counts", () => {
  it("is an error naming how many spans were not counted when the counted cost is within budget", async () => {
    const v = await run("cost-budget", 1, [llm(10, 5), llm()]);
    expect(v).toMatchObject({ status: "error", details: { uncountedSpans: 1 } });
    expect(v.message).toMatch(/^1 of 2 LLM spans has no input or output token count, so the cost cannot be checked: the spans that were counted cost an estimated \$0\.0000 \(budget \$1\)$/);
  });

  it("is an error when a span has only one of the two counts", async () => {
    expect(await run("cost-budget", 1, [llm(10, 5), llm(10)])).toMatchObject({ status: "error", details: { uncountedSpans: 1 } });
  });

  it("fails when the counted spans alone cost more than the budget", async () => {
    const v = await run("cost-budget", 0.001, [llm(1_000_000, 5), llm()]);
    expect(v.status).toBe("fail");
    expect(v.message).toMatch(/^estimated cost \$\d+\.\d{4}, over the budget of \$0\.001; 1 of 2 LLM spans has no input or output token count, which could only add more$/);
  });
});

describe("the reviewer's OTel trace (/tmp/rev4/otel/t2.jsonl)", () => {
  const text = [
    chat("a", { "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 5 }),
    chat("b", { "gen_ai.usage.prompt_tokens": 90_000, "gen_ai.usage.completion_tokens": 5000 }),
    chat("c", {}),
  ].join("\n");

  it("reads the deprecated prompt_tokens and completion_tokens names as input and output", () => {
    const parsed = parseTraceText(text, "t2.jsonl");
    expect(parsed.errors).toEqual([]);
    expect(parsed.traces[0]?.spans.map((s) => [s.inputTokens, s.outputTokens])).toEqual([
      [10, 5],
      [90_000, 5000],
      [undefined, undefined],
    ]);
  });

  it("fails token-budget and cost-budget instead of passing them", async () => {
    const traces = parseTraceText(text, "t2.jsonl").traces;
    const tokens = await evaluateTrajectory({ type: "token-budget", value: 100 }, ctx(traces));
    expect(tokens).toMatchObject({ status: "fail", message: "95,015 total tokens, over the budget of 100; 1 of 3 LLM spans has no input or output token count, which could only add more" });
    const cost = await evaluateTrajectory({ type: "cost-budget", value: 0.001 }, ctx(traces));
    expect(cost.status).toBe("fail");
  });

  it("is an error under a budget the counted spans do not break", async () => {
    const traces = parseTraceText(text, "t2.jsonl").traces;
    expect(await evaluateTrajectory({ type: "token-budget", value: 1_000_000 }, ctx(traces))).toMatchObject({ status: "error", details: { uncountedSpans: 1 } });
  });
});

describe("deprecated token count names", () => {
  it("uses the current name when both are given and equal, with no problem", () => {
    const parsed = parseTraceText(chat("a", { "gen_ai.usage.input_tokens": 7, "gen_ai.usage.prompt_tokens": 7 }), "t.jsonl");
    expect(parsed.errors).toEqual([]);
    expect(parsed.traces[0]?.spans[0]?.inputTokens).toBe(7);
  });

  it("uses the current name when both differ, with a problem", () => {
    const parsed = parseTraceText(chat("a", { "gen_ai.usage.output_tokens": 7, "gen_ai.usage.completion_tokens": 900 }), "t.jsonl");
    expect(parsed.errors).toEqual(["t.jsonl:1: gen_ai.usage.output_tokens is 7 but the deprecated gen_ai.usage.completion_tokens is 900, so gen_ai.usage.output_tokens was used"]);
    expect(parsed.traces[0]?.spans[0]?.outputTokens).toBe(7);
  });

  it("reports a deprecated count that is not a whole number, naming it", () => {
    const parsed = parseTraceText(chat("a", { "gen_ai.usage.prompt_tokens": -3 }), "t.jsonl");
    expect(parsed.errors).toEqual([`t.jsonl:1: gen_ai.usage.prompt_tokens is not a whole number from 0 to ${Number.MAX_SAFE_INTEGER} (got -3), so it was ignored`]);
    expect(parsed.traces[0]?.spans[0]?.inputTokens).toBeUndefined();
  });
});

describe("Claude Code assistant lines without usage", () => {
  it("make token-budget an error instead of a pass", async () => {
    const line = (id: string, usage?: unknown) =>
      JSON.stringify({ type: "assistant", sessionId: "s", timestamp: "2026-12-01T10:00:01Z", message: { id, model: "claude-sonnet-5-5", content: [{ type: "text", text: "hi" }], ...(usage === undefined ? {} : { usage }) } });
    const traces = parseTraceText([line("m1", { input_tokens: 10, output_tokens: 5 }), line("m2")].join("\n"), "s.jsonl").traces;
    expect(await evaluateTrajectory({ type: "token-budget", value: 100 }, ctx(traces))).toMatchObject({ status: "error", message: expect.stringMatching(/^1 of 2 LLM spans has no input or output token count/) as unknown });
  });
});
