// cost-budget against a stubbed price table, so these tests do not depend on real prices.
import { describe, expect, it, vi } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import type { Trace, TraceSpan } from "../src/types.ts";

vi.mock("../src/reliability/prices.ts", () => ({
  // $1 per million input tokens and $5 per million output tokens for "priced-model"; nothing else is priced.
  estimateCostUsd: (model: string, inputTokens: number, outputTokens: number): number | null =>
    model === "priced-model" ? (inputTokens * 1 + outputTokens * 5) / 1_000_000 : null,
}));

const llm = (id: string, model: string | undefined, inputTokens?: number, outputTokens?: number): TraceSpan => ({
  id,
  kind: "llm",
  name: "chat",
  startMs: 0,
  endMs: 1,
  ...(model ? { model } : {}),
  ...(inputTokens !== undefined ? { inputTokens } : {}),
  ...(outputTokens !== undefined ? { outputTokens } : {}),
});

const traces = (...spans: TraceSpan[]): Trace[] => [{ id: "t", format: "otel-genai", spans }];
const cost = (value: unknown, t: Trace[]) => evaluateTrajectory({ type: "cost-budget", value }, { caseId: "c", index: 0, output: "", exitCode: null, traces: t });

describe("cost-budget", () => {
  // 3,000 input and 400 output tokens: 3000 * 1e-6 + 400 * 5e-6 = 0.003 + 0.002 = $0.005.
  const priced = () => traces(llm("a", "priced-model", 1000, 100), llm("b", "priced-model", 2000, 300));

  it("passes at or under the budget and marks the cost as an estimate", async () => {
    const v = await cost(0.005, priced());
    expect(v).toMatchObject({ status: "pass", message: "estimated cost $0.0050 (budget $0.005)" });
    expect(v.details?.costUsd).toBeCloseTo(0.005, 12);
    expect(v.details).toMatchObject({ budgetUsd: 0.005, costIsEstimate: true });
  });

  it("fails over the budget", async () => {
    expect(await cost(0.004, priced())).toMatchObject({ status: "fail", message: "estimated cost $0.0050, over the budget of $0.004" });
  });

  it("errors naming every unpriced model, including spans with no model", async () => {
    const v = await cost(1, traces(llm("a", "priced-model", 10, 1), llm("b", "mystery-model", 10, 1), llm("c", undefined, 5, 0)));
    expect(v).toMatchObject({ status: "error", message: "cannot estimate cost: no price for mystery-model, (no model) in the price table" });
    expect(v.details).toEqual({ unpricedModels: ["mystery-model", "(no model)"] });
  });

  it("ignores LLM spans with zero tokens when looking for prices", async () => {
    expect(await cost(1, traces(llm("a", "priced-model", 10, 1), llm("b", "mystery-model", 0, 0)))).toMatchObject({ status: "pass" });
  });

  it("errors when no LLM span has token counts", async () => {
    expect(await cost(1, traces(llm("a", "priced-model")))).toMatchObject({ status: "error", message: "the traces have no LLM spans with token counts" });
  });
});
