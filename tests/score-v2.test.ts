import { describe, expect, it } from "vitest";
import { badgeFor, reliabilityLines } from "../src/score.ts";
import type { RunResult, SuiteReliability, Usage } from "../src/types.ts";

const usage = (over: Partial<Usage> = {}): Usage => ({ llmCalls: 20, toolCalls: 5, inputTokens: 9000, outputTokens: 1000, costUsd: 0.0123, costIsEstimate: true, latencyMs: 4000, ...over });

const reliability = (over: Partial<SuiteReliability> = {}): SuiteReliability => ({
  k: 5, cases: 3, passAtK: 1, passHatK: 0.8, passRate: 0.9, wilson: { lo: 0.69, hi: 0.85 }, meanScore: 0.9, scoreVariance: 0.01,
  usage: usage(), perAttempt: { costUsd: 0.001, latencyMs: 100, inputTokens: 10, outputTokens: 5 }, ...over,
});

function run(opts: { overall?: number | null; passed?: boolean; judgeSkipped?: number; metric?: "overall" | "pass_hat_k"; rel?: SuiteReliability | null }): RunResult {
  const rel = opts.rel === undefined ? reliability() : opts.rel;
  return {
    schema: "markscheme.run/v1", suite: "s", startedAt: "", finishedAt: "", harnessVersion: "x", judge: { id: null, available: false },
    threshold: 0.8, passed: opts.passed ?? true, failureReasons: [],
    summary: { deterministic: 1, judged: null, overall: opts.overall === undefined ? 0.97 : opts.overall, counts: { pass: 1, fail: 0, skipped: 0, error: 0 }, judgeSkipped: opts.judgeSkipped ?? 0 },
    cases: [], ...(opts.metric ? { badgeMetric: opts.metric } : {}), ...(rel ? { reliability: rel } : {}),
  };
}

describe("badgeFor with pass_hat_k", () => {
  it("shows pass^k and colours by the pass^k value", () => {
    expect(badgeFor(run({ metric: "pass_hat_k" }))).toEqual({ schemaVersion: 1, label: "markscheme", message: "pass^5 80%", color: "green" });
    expect(badgeFor(run({ metric: "pass_hat_k", rel: reliability({ passHatK: 0.95 }) }))).toMatchObject({ message: "pass^5 95%", color: "brightgreen" });
    expect(badgeFor(run({ metric: "pass_hat_k", rel: reliability({ passHatK: 0.2, k: 10 }) }))).toMatchObject({ message: "pass^10 20%", color: "yellow" });
  });
  it("is red when the run failed and marks a skipped judge", () => {
    expect(badgeFor(run({ metric: "pass_hat_k", passed: false })).color).toBe("red");
    expect(badgeFor(run({ metric: "pass_hat_k", judgeSkipped: 1 }))).toMatchObject({ message: "pass^5 80% (no judge)", color: "9cf" });
    expect(badgeFor(run({ metric: "pass_hat_k", judgeSkipped: 1, passed: false })).color).toBe("red");
  });
  it("still reports no checks when nothing ran", () => {
    expect(badgeFor(run({ metric: "pass_hat_k", overall: null }))).toMatchObject({ message: "no checks", isError: true });
  });
  it("falls back to the overall score without reliability data, or when the metric is overall", () => {
    expect(badgeFor(run({ metric: "pass_hat_k", rel: null })).message).toBe("97%");
    expect(badgeFor(run({ metric: "overall" })).message).toBe("97%");
    expect(badgeFor(run({})).message).toBe("97%");
  });
});

describe("reliabilityLines", () => {
  it("is empty for a v1 run", () => {
    expect(reliabilityLines(run({ rel: null }))).toEqual([]);
  });
  it("describes reliability and estimated cost", () => {
    expect(reliabilityLines(run({ rel: reliability({ k: 10, passAtK: 1, passHatK: 0.4, passRate: 0.78, wilson: { lo: 0.69, hi: 0.85 } }) }))).toEqual([
      "reliability: k = 10 over 3 cases; pass@10 100%, pass^10 40%; pass rate 78% (95% Wilson interval 69% to 85%, attempts treated as independent; rough: fewer than 10 cases)",
      "usage: 10000 tokens (20 LLM calls, 5 tool calls); estimated cost $0.0123",
    ]);
  });
  it("formats larger costs to cents", () => {
    expect(reliabilityLines(run({ rel: reliability({ usage: usage({ costUsd: 1.236 }) }) }))[1]).toContain("estimated cost $1.24");
  });
  it("says so when there are no traces", () => {
    const rel = reliability({ usage: usage({ llmCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: null, latencyMs: 2500 }) });
    expect(reliabilityLines(run({ rel }))[1]).toBe("usage: cost not estimated (no traces); 2500 ms of agent time");
  });
  it("names models without a price, or notes partial traces", () => {
    expect(reliabilityLines(run({ rel: reliability({ usage: usage({ costUsd: null, unpricedModels: ["a", "b"] }) }) }))[1]).toBe(
      "usage: 10000 tokens (20 LLM calls, 5 tool calls); cost not estimated (no price for a, b)",
    );
    expect(reliabilityLines(run({ rel: reliability({ usage: usage({ costUsd: null }) }) }))[1]).toContain("some attempts have no traces");
  });
});
