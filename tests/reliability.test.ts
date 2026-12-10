import { describe, expect, it } from "vitest";
import { addUsage, caseReliability, suiteReliability, usageFromTraces } from "../src/reliability/index.ts";
import { PRICE_TABLE } from "../src/reliability/prices.ts";
import { wilson } from "../src/stats/index.ts";
import type { AttemptResult, CaseResult, Trace, TraceSpan, Usage } from "../src/types.ts";

const llm = (over: Partial<TraceSpan> = {}): TraceSpan => ({
  id: "s", kind: "llm", name: "chat", startMs: null, endMs: null, model: "claude-haiku-5-5", inputTokens: 1_000_000, outputTokens: 0, ...over,
});
const tool = (over: Partial<TraceSpan> = {}): TraceSpan => ({ id: "t", kind: "tool", name: "execute_tool x", startMs: null, endMs: null, ...over });
const trace = (...spans: TraceSpan[]): Trace => ({ id: "tr", format: "otel-genai", spans });

describe("usageFromTraces", () => {
  it("counts calls, sums tokens and prices each llm span", () => {
    const u = usageFromTraces(
      [trace(llm({ inputTokens: 1_000_000, outputTokens: 0 }), llm({ model: "claude-sonnet-5-5", inputTokens: 0, outputTokens: 1_000_000 }), tool(), tool(), { id: "a", kind: "agent", name: "a", startMs: null, endMs: null })],
      500,
    );
    expect(u).toMatchObject({ llmCalls: 2, toolCalls: 2, inputTokens: 1_000_000, outputTokens: 1_000_000, costIsEstimate: true, latencyMs: 500 });
    expect(u.costUsd).toBeCloseTo(PRICE_TABLE["claude-haiku-5-5"]!.inputPerMTok + PRICE_TABLE["claude-sonnet-5-5"]!.outputPerMTok, 9);
    expect(u.unpricedModels).toBeUndefined();
  });

  it("takes latency from the wall-clock extent of timed spans, across traces", () => {
    const u = usageFromTraces(
      [trace(llm({ startMs: 1000, endMs: 1400 }), tool({ startMs: 1200, endMs: 2500 })), trace(tool({ startMs: 900, endMs: 950 }), tool())],
      99,
    );
    expect(u.latencyMs).toBe(1600);
  });

  it("falls back to durationMs when no span has both timestamps", () => {
    expect(usageFromTraces([trace(llm({ startMs: 5, endMs: null }), tool())], 321).latencyMs).toBe(321);
  });

  it("gives null cost and lists the model when a span with tokens has an unknown or absent model", () => {
    const u = usageFromTraces([trace(llm(), llm({ model: "mystery-1" }), llm({ model: undefined }), llm({ model: "mystery-1" }))], 10);
    expect(u.costUsd).toBeNull();
    expect(u.unpricedModels).toEqual(["(no model recorded)", "mystery-1"]);
    expect(u.llmCalls).toBe(4);
    expect(u.inputTokens).toBe(4_000_000);
  });

  it("ignores the model of an llm span with no tokens", () => {
    const u = usageFromTraces([trace(llm({ model: "mystery-1", inputTokens: undefined, outputTokens: undefined }))], 10);
    expect(u.costUsd).toBe(0);
    expect(u.llmCalls).toBe(1);
  });

  it("gives null cost for traces with tool spans only, since the agent may call models it does not trace", () => {
    expect(usageFromTraces([trace(tool())], 5)).toMatchObject({ llmCalls: 0, toolCalls: 1, costUsd: null });
    expect(usageFromTraces([trace()], 5).costUsd).toBeNull();
  });

  it("reports unknown cost and the command duration when there are no traces", () => {
    expect(usageFromTraces([], 750)).toEqual({ llmCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: null, costIsEstimate: true, latencyMs: 750 });
  });
});

const usage = (over: Partial<Usage> = {}): Usage => ({ llmCalls: 1, toolCalls: 2, inputTokens: 10, outputTokens: 5, costUsd: 0.5, costIsEstimate: true, latencyMs: 100, ...over });

describe("addUsage", () => {
  it("sums counts, cost and latency", () => {
    expect(addUsage([usage(), usage({ llmCalls: 3, toolCalls: 0, inputTokens: 1, outputTokens: 2, costUsd: 0.25, latencyMs: 50 })])).toEqual({
      llmCalls: 4, toolCalls: 2, inputTokens: 11, outputTokens: 7, costUsd: 0.75, costIsEstimate: true, latencyMs: 150,
    });
  });
  it("keeps cost null if any part is null and merges unpriced models", () => {
    const u = addUsage([usage({ costUsd: null, unpricedModels: ["b", "a"] }), usage(), usage({ costUsd: null, unpricedModels: ["a"] })]);
    expect(u.costUsd).toBeNull();
    expect(u.unpricedModels).toEqual(["a", "b"]);
  });
  it("sums an empty list to zero", () => {
    expect(addUsage([])).toEqual({ llmCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costIsEstimate: true, latencyMs: 0 });
  });
});

const attempt = (n: number, passed: boolean, score: number | null, u?: Usage): AttemptResult => ({ attempt: n, output: "", exitCode: 0, durationMs: 100, score, passed, ...(u ? { usage: u } : {}) });

describe("caseReliability", () => {
  it("computes rate, interval, scores and k = n for a mixed case", () => {
    // 4 attempts, 3 passes. Scores 1, 1, 1, 0.5: mean 0.875, squared deviations 3 * 0.015625 + 0.140625 = 0.1875, variance 0.1875 / 3.
    const r = caseReliability([attempt(1, true, 1), attempt(2, true, 1), attempt(3, false, 0.5), attempt(4, true, 1)]);
    expect(r).toMatchObject({ n: 4, passes: 3, passRate: 0.75, k: 4, passAtK: 1, passHatK: 0, meanScore: 0.875 });
    expect(r.scoreVariance).toBeCloseTo(0.0625, 12);
    expect(r.wilson).toEqual({ lo: wilson(3, 4).lo, hi: wilson(3, 4).hi });
    expect(r.wilson.lo).toBeCloseTo(0.3006, 3);
    expect(r.wilson.hi).toBeCloseTo(0.9544, 3);
  });
  it("has pass^k of 1 only when every attempt passed", () => {
    expect(caseReliability([attempt(1, true, 1), attempt(2, true, 1), attempt(3, true, 1)])).toMatchObject({ passRate: 1, passAtK: 1, passHatK: 1, scoreVariance: 0 });
  });
  it("has pass@k and pass^k of 0 with zero passes", () => {
    const r = caseReliability([attempt(1, false, 0), attempt(2, false, 0.5)]);
    expect(r).toMatchObject({ passes: 0, passRate: 0, passAtK: 0, passHatK: 0, meanScore: 0.25 });
    expect(r.wilson.lo).toBe(0);
  });
  it("handles a single attempt: variance is null", () => {
    expect(caseReliability([attempt(1, true, 0.9)])).toMatchObject({ n: 1, k: 1, passRate: 1, passAtK: 1, passHatK: 1, meanScore: 0.9, scoreVariance: null });
  });
  it("ignores null scores in the mean and variance", () => {
    const r = caseReliability([attempt(1, false, null), attempt(2, true, 1), attempt(3, true, 0)]);
    expect(r.meanScore).toBe(0.5);
    expect(r.scoreVariance).toBe(0.5);
    expect(caseReliability([attempt(1, false, null), attempt(2, false, null)])).toMatchObject({ meanScore: null, scoreVariance: null });
    expect(caseReliability([attempt(1, false, null), attempt(2, true, 1)]).scoreVariance).toBeNull();
  });
  it("rejects an empty attempt list", () => {
    expect(() => caseReliability([])).toThrow(RangeError);
  });
});

const caseWith = (id: string, attempts?: AttemptResult[]): CaseResult => ({ caseId: id, output: "", exitCode: 0, durationMs: 0, checks: [], ...(attempts ? { attempts } : {}) });
const many = (n: number, passes: number, u?: Usage): AttemptResult[] => Array.from({ length: n }, (_, i) => attempt(i + 1, i < passes, i < passes ? 1 : 0, u));

describe("suiteReliability", () => {
  it("is undefined when no case has attempts", () => {
    expect(suiteReliability([])).toBeUndefined();
    expect(suiteReliability([caseWith("a"), caseWith("b")])).toBeUndefined();
  });

  it("averages per-case pass@k and pass^k when every case has the same n", () => {
    // Cases with 3/4 and 4/4 passes, k = 4: pass^4 = 0 and 1, pass@4 = 1 and 1.
    const s = suiteReliability([caseWith("a", many(4, 3)), caseWith("b", many(4, 4))]);
    expect(s).toMatchObject({ k: 4, cases: 2, passAtK: 1, passHatK: 0.5, passRate: 7 / 8 });
    expect(s?.wilson).toEqual({ lo: wilson(7, 8).lo, hi: wilson(7, 8).hi });
  });

  it("uses the smallest n as k and the unbiased estimators for larger cases", () => {
    // Case a: n = 10, c = 8, k = 5. pass^5 = C(8,5)/C(10,5) = 56/252. pass@5 = 1 - C(2,5)/C(10,5) = 1.
    // Case b: n = 5, c = 1, k = 5. pass^5 = 0. pass@5 = 1.
    const s = suiteReliability([caseWith("a", many(10, 8)), caseWith("b", many(5, 1))]);
    expect(s?.k).toBe(5);
    expect(s?.passHatK).toBeCloseTo(56 / 252 / 2, 12);
    expect(s?.passAtK).toBe(1);
    expect(s?.passRate).toBeCloseTo(9 / 15, 12);
  });

  it("leaves out cases without attempts", () => {
    const s = suiteReliability([caseWith("single"), caseWith("a", many(2, 0))]);
    expect(s).toMatchObject({ k: 2, cases: 1, passAtK: 0, passHatK: 0, passRate: 0 });
  });

  it("pools score mean and variance over all attempt scores", () => {
    // Scores 1, 0, 1, 1: mean 0.75, variance 0.75 / 3.
    const s = suiteReliability([caseWith("a", many(2, 1)), caseWith("b", many(2, 2))]);
    expect(s?.meanScore).toBe(0.75);
    expect(s?.scoreVariance).toBeCloseTo(0.25, 12);
  });

  it("sums usage and reports per-attempt means", () => {
    const u = usage({ inputTokens: 100, outputTokens: 40, costUsd: 0.02, latencyMs: 300 });
    const s = suiteReliability([caseWith("a", many(2, 1, u)), caseWith("b", many(2, 2, u))]);
    expect(s?.usage).toMatchObject({ inputTokens: 400, outputTokens: 160, llmCalls: 4, costUsd: 0.08, latencyMs: 1200 });
    expect(s?.perAttempt).toEqual({ costUsd: 0.02, latencyMs: 300, inputTokens: 100, outputTokens: 40 });
  });

  it("has null cost when an attempt has no usage or an unpriced model, and falls back to its duration", () => {
    const s = suiteReliability([caseWith("a", [attempt(1, true, 1), attempt(2, true, 1, usage({ latencyMs: 20 }))])]);
    expect(s?.usage.costUsd).toBeNull();
    expect(s?.perAttempt.costUsd).toBeNull();
    expect(s?.usage.latencyMs).toBe(100 + 20);
  });
});
