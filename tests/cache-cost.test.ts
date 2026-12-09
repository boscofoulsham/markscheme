// Prompt-cache tokens: parsed from both trace formats, priced at the cache rates, and optionally left out of
// token-budget. Every expected number is worked out by hand in the comments, using the example prices in
// PRICE_TABLE (claude-sonnet-5-5: $3 input, $15 output per million tokens) and the example cache ratios
// (reads 10% of the input price, writes 125%): so sonnet reads cost $0.30 and writes $3.75 per million.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluateTrajectory, validateTrajectoryValue } from "../src/assertions/trajectory.ts";
import { addUsage, usageFromTraces } from "../src/reliability/index.ts";
import { CACHE_READ_RATIO, CACHE_WRITE_RATIO, estimateCostUsd, PRICE_TABLE, splitInput } from "../src/reliability/prices.ts";
import { parseTraceText } from "../src/traces/index.ts";
import type { Trace, TraceSpan, Usage } from "../src/types.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ms-cache-"));
  delete process.env.MARKSCHEME_PRICES;
});
afterEach(() => {
  delete process.env.MARKSCHEME_PRICES;
});

/** One Claude Code assistant line on claude-sonnet-5-5 with the given Messages API usage. */
function transcript(usage: Record<string, number>): Trace[] {
  const line = { type: "assistant", sessionId: "sess", timestamp: "2026-12-09T10:00:00.000Z", message: { id: "msg_1", model: "claude-sonnet-5-5", content: [], usage } };
  const r = parseTraceText(JSON.stringify(line), "session.jsonl");
  expect(r.errors).toEqual([]);
  return r.traces;
}

/** 1,000 fresh input, 200,000 cache-read and 500 output tokens: a typical cache-heavy Claude Code turn. */
const cacheHeavy = () => transcript({ input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 200_000, output_tokens: 500 });

/** One flat OTel chat span with the given attributes. */
function otelSpan(attributes: Record<string, unknown>): TraceSpan {
  const line = { trace_id: "t1", span_id: "s1", name: "chat", attributes: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "claude-sonnet-5-5", ...attributes } };
  const r = parseTraceText(JSON.stringify(line), "otel.jsonl");
  expect(r.errors).toEqual([]);
  return r.traces[0]!.spans[0]!;
}

describe("example cache ratios", () => {
  it("are 10% for reads and 125% for writes", () => {
    expect([CACHE_READ_RATIO, CACHE_WRITE_RATIO]).toEqual([0.1, 1.25]);
    expect(PRICE_TABLE["claude-sonnet-5-5"]).toEqual({ inputPerMTok: 3, outputPerMTok: 15 });
  });
});

describe("splitInput", () => {
  it("splits input into uncached, read and written parts", () => {
    // 201,000 - 200,000 - 0 = 1,000 uncached.
    expect(splitInput(201_000, { readTokens: 200_000, writeTokens: 0 })).toEqual({ uncached: 1000, read: 200_000, write: 0 });
    expect(splitInput(500)).toEqual({ uncached: 500, read: 0, write: 0 });
  });

  it("clamps reads first, then writes, so the parts never exceed the input", () => {
    // Reads 5,000 > input 1,000: reads become 1,000 and leave no room for writes.
    expect(splitInput(1000, { readTokens: 5000, writeTokens: 10 })).toEqual({ uncached: 0, read: 1000, write: 0 });
    // Reads 600 fit; writes 900 are cut to 1,000 - 600 = 400.
    expect(splitInput(1000, { readTokens: 600, writeTokens: 900 })).toEqual({ uncached: 0, read: 600, write: 400 });
  });
});

describe("estimateCostUsd with cache tokens", () => {
  it("prices cache reads at the read rate", () => {
    // 1,000 x $3 + 200,000 x $0.30 + 500 x $15 = 3,000 + 60,000 + 7,500 = 70,500 per million = $0.0705.
    expect(estimateCostUsd("claude-sonnet-5-5", 201_000, 500, { readTokens: 200_000 })).toBeCloseTo(0.0705, 12);
    // The same call with no cache split: 201,000 x $3 + 7,500 = 610,500 per million = $0.6105.
    expect(estimateCostUsd("claude-sonnet-5-5", 201_000, 500)).toBeCloseTo(0.6105, 12);
  });

  it("prices cache writes at the write rate", () => {
    // 6,000 x $3 + 4,000 x $3.75 = 18,000 + 15,000 = 33,000 per million = $0.033.
    expect(estimateCostUsd("claude-sonnet-5-5", 10_000, 0, { writeTokens: 4000 })).toBeCloseTo(0.033, 12);
  });

  it("clamps cache parts that exceed the input", () => {
    // Reads cut to 1,000: 1,000 x $0.30 = 300 per million = $0.0003.
    expect(estimateCostUsd("claude-sonnet-5-5", 1000, 0, { readTokens: 5000 })).toBeCloseTo(0.0003, 12);
    // 600 reads x $0.30 + 400 writes x $3.75 = 180 + 1,500 = 1,680 per million = $0.00168.
    expect(estimateCostUsd("claude-sonnet-5-5", 1000, 0, { readTokens: 600, writeTokens: 900 })).toBeCloseTo(0.00168, 12);
  });

  it("keeps the three-argument call as before", () => {
    // 2,000 x $1 + 500 x $5 = 4,500 per million = $0.0045 (claude-haiku-5-5).
    expect(estimateCostUsd("claude-haiku-5-5", 2000, 500)).toBe(0.0045);
    expect(estimateCostUsd("claude-haiku-5-5", 2000, 500, {})).toBe(0.0045);
    expect(estimateCostUsd("claude-haiku-5-5", 2000, 500, { readTokens: 0, writeTokens: 0 })).toBe(0.0045);
    expect(estimateCostUsd("unknown-model", 2000, 500, { readTokens: 1000 })).toBeNull();
  });

  it("reads cache prices from an override file and falls back to the ratios without them", () => {
    const path = join(dir, "prices.json");
    writeFileSync(path, JSON.stringify({
      cached: { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.5, cacheWritePerMTok: 4 },
      plain: { inputPerMTok: 2, outputPerMTok: 10 },
    }));
    process.env.MARKSCHEME_PRICES = path;
    const cache = { readTokens: 400_000, writeTokens: 100_000 };
    // 500,000 x $2 + 400,000 x $0.50 + 100,000 x $4 = 1,000,000 + 200,000 + 400,000 = 1,600,000 per million = $1.60.
    expect(estimateCostUsd("cached", 1_000_000, 0, cache)).toBeCloseTo(1.6, 12);
    // Ratios: reads $0.20, writes $2.50. 1,000,000 + 400,000 x 0.2 + 100,000 x 2.5 = 1,000,000 + 80,000 + 250,000 = $1.33.
    expect(estimateCostUsd("plain", 1_000_000, 0, cache)).toBeCloseTo(1.33, 12);
  });

  it("rejects an override with a bad cache price", () => {
    const path = join(dir, "prices.json");
    process.env.MARKSCHEME_PRICES = path;
    writeFileSync(path, JSON.stringify({ m: { inputPerMTok: 1, outputPerMTok: 1, cacheReadPerMTok: -1 } }));
    expect(() => estimateCostUsd("m", 1, 1)).toThrow(/wrong shape at m\.cacheReadPerMTok/);
    writeFileSync(path, JSON.stringify({ m: { inputPerMTok: 1, outputPerMTok: 1, cacheWritePerMTok: "dear" } }));
    expect(() => estimateCostUsd("m", 1, 1)).toThrow(/wrong shape at m\.cacheWritePerMTok/);
    writeFileSync(path, JSON.stringify({ m: { inputPerMTok: 1, outputPerMTok: 1, cacheWrite: 1 } }));
    expect(() => estimateCostUsd("m", 1, 1)).toThrow(/wrong shape.*cacheReadPerMTok"\?: number/);
  });
});

describe("Claude Code transcripts with cache tokens", () => {
  it("keeps the OTel total and records the cache parts", () => {
    const span = cacheHeavy()[0]!.spans[0]!;
    // 1,000 + 0 + 200,000 = 201,000.
    expect(span).toMatchObject({ inputTokens: 201_000, outputTokens: 500, cacheReadTokens: 200_000, cacheWriteTokens: 0 });
  });

  it("leaves the cache fields out when the usage has no cache counts", () => {
    const span = transcript({ input_tokens: 10, output_tokens: 2 })[0]!.spans[0]!;
    expect(span.inputTokens).toBe(10);
    expect(span).not.toHaveProperty("cacheReadTokens");
    expect(span).not.toHaveProperty("cacheWriteTokens");
  });

  it("prices usage at the cache rates", () => {
    const u = usageFromTraces(cacheHeavy(), 0);
    expect(u).toMatchObject({ llmCalls: 1, inputTokens: 201_000, outputTokens: 500, cacheReadTokens: 200_000, cacheWriteTokens: 0 });
    // As above: $0.0705, not the $0.6105 that pricing every input token at $3 gives.
    expect(u.costUsd).toBeCloseTo(0.0705, 12);
  });

  it("passes a cost budget that the cache-blind estimate would fail", async () => {
    const v = await evaluateTrajectory({ type: "cost-budget", value: 0.1 }, { caseId: "c", index: 0, output: "", exitCode: null, traces: cacheHeavy() });
    expect(v).toMatchObject({ status: "pass", message: "estimated cost $0.0705 (budget $0.1)" });
    expect(v.details?.costUsd).toBeCloseTo(0.0705, 12);
  });

  it("prices cache writes in a transcript", async () => {
    // 1,000 x $3 + 8,000 x $3.75 + 2,000 x $0.30 + 100 x $15 = 3,000 + 30,000 + 600 + 1,500 = 35,100 per million.
    const traces = transcript({ input_tokens: 1000, cache_creation_input_tokens: 8000, cache_read_input_tokens: 2000, output_tokens: 100 });
    expect(usageFromTraces(traces, 0).costUsd).toBeCloseTo(0.0351, 12);
    expect(await evaluateTrajectory({ type: "cost-budget", value: 0.035 }, { caseId: "c", index: 0, output: "", exitCode: null, traces })).toMatchObject({
      status: "fail",
      message: "estimated cost $0.0351, over the budget of $0.035",
    });
  });
});

describe("OTel spans with cache attributes", () => {
  it("reads the semconv cache attributes as parts of input_tokens", () => {
    const span = otelSpan({ "gen_ai.usage.input_tokens": 1200, "gen_ai.usage.output_tokens": 30, "gen_ai.usage.cache_read.input_tokens": 1000, "gen_ai.usage.cache_creation.input_tokens": 100 });
    // Not added: input stays 1,200, of which 1,000 read and 100 written.
    expect(span).toMatchObject({ inputTokens: 1200, outputTokens: 30, cacheReadTokens: 1000, cacheWriteTokens: 100 });
  });

  it("reads OTLP intValue strings", () => {
    const envelope = {
      resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "t", spanId: "s", name: "chat", attributes: [
        { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
        { key: "gen_ai.usage.input_tokens", value: { intValue: "5000" } },
        { key: "gen_ai.usage.cache_read.input_tokens", value: { intValue: "4000" } },
      ] }] }] }],
    };
    const span = parseTraceText(JSON.stringify(envelope), "otlp.json").traces[0]!.spans[0]!;
    expect(span).toMatchObject({ inputTokens: 5000, cacheReadTokens: 4000 });
    expect(span).not.toHaveProperty("cacheWriteTokens");
  });

  it("clamps cache parts to the input, reads first", () => {
    // Reads 150 > input 100: reads 100, writes 100 - 100 = 0.
    expect(otelSpan({ "gen_ai.usage.input_tokens": 100, "gen_ai.usage.cache_read.input_tokens": 150, "gen_ai.usage.cache_creation.input_tokens": 20 }))
      .toMatchObject({ inputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 0 });
    // Reads 60 fit; writes 70 cut to 100 - 60 = 40.
    expect(otelSpan({ "gen_ai.usage.input_tokens": 100, "gen_ai.usage.cache_read.input_tokens": 60, "gen_ai.usage.cache_creation.input_tokens": 70 }))
      .toMatchObject({ inputTokens: 100, cacheReadTokens: 60, cacheWriteTokens: 40 });
  });

  it("ignores cache attributes on a span with no input_tokens, and bad values", () => {
    const noInput = otelSpan({ "gen_ai.usage.cache_read.input_tokens": 50 });
    expect(noInput).not.toHaveProperty("inputTokens");
    expect(noInput).not.toHaveProperty("cacheReadTokens");
    const bad = otelSpan({ "gen_ai.usage.input_tokens": 100, "gen_ai.usage.cache_read.input_tokens": -5, "gen_ai.usage.cache_creation.input_tokens": "many" });
    expect(bad).not.toHaveProperty("cacheReadTokens");
    expect(bad).not.toHaveProperty("cacheWriteTokens");
  });

  it("prices OTel cache reads at the read rate", () => {
    const span = otelSpan({ "gen_ai.usage.input_tokens": 201_000, "gen_ai.usage.output_tokens": 500, "gen_ai.usage.cache_read.input_tokens": 200_000 });
    // Same numbers as the transcript: $0.0705.
    expect(usageFromTraces([{ id: "t1", format: "otel-genai", spans: [span] }], 0).costUsd).toBeCloseTo(0.0705, 12);
  });
});

describe("addUsage with cache tokens", () => {
  const base: Usage = { llmCalls: 1, toolCalls: 0, inputTokens: 100, outputTokens: 10, costUsd: 0, costIsEstimate: true, latencyMs: 1 };

  it("sums cache counts over the parts that have them", () => {
    const sum = addUsage([{ ...base, cacheReadTokens: 60, cacheWriteTokens: 5 }, base, { ...base, cacheReadTokens: 30 }]);
    // Reads 60 + 30 = 90; writes 5.
    expect(sum).toMatchObject({ inputTokens: 300, cacheReadTokens: 90, cacheWriteTokens: 5 });
  });

  it("leaves the cache counts out when no part has them", () => {
    const sum = addUsage([base, base]);
    expect(sum).not.toHaveProperty("cacheReadTokens");
    expect(sum).not.toHaveProperty("cacheWriteTokens");
  });
});

describe("token-budget cached option", () => {
  const budget = (value: unknown, traces: Trace[]) => evaluateTrajectory({ type: "token-budget", value }, { caseId: "c", index: 0, output: "", exitCode: null, traces });

  it("counts cache reads by default, as before", async () => {
    // 201,000 input + 500 output = 201,500.
    const v = await budget({ total: 10_000 }, cacheHeavy());
    expect(v).toMatchObject({ status: "fail", message: "201,500 total tokens, over the budget of 10,000" });
    expect(v.details).toEqual({ inputTokens: 201_000, outputTokens: 500, totalTokens: 201_500, budget: { total: 10_000 }, cacheReadTokens: 200_000 });
    expect(await budget({ total: 10_000, cached: "count" }, cacheHeavy())).toMatchObject({ status: "fail" });
  });

  it("leaves cache reads out with cached: exclude", async () => {
    // 201,000 - 200,000 = 1,000 input; 1,000 + 500 = 1,500 total.
    const v = await budget({ total: 10_000, cached: "exclude" }, cacheHeavy());
    expect(v).toMatchObject({ status: "pass", message: "1,500 tokens (input 1,000, output 500; 200,000 cache-read tokens left out), within budget (total at most 10,000)" });
    expect(v.details).toEqual({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500, budget: { total: 10_000 }, cacheReadTokens: 200_000, cached: "exclude" });
    expect(await budget({ input: 999, cached: "exclude" }, cacheHeavy())).toMatchObject({
      status: "fail",
      message: "1,000 input tokens, over the budget of 999 (200,000 cache-read tokens left out)",
    });
  });

  it("still counts cache writes with cached: exclude", async () => {
    // 1,000 fresh + 8,000 written + 2,000 read = 11,000 input; excluding reads leaves 9,000.
    const traces = transcript({ input_tokens: 1000, cache_creation_input_tokens: 8000, cache_read_input_tokens: 2000, output_tokens: 100 });
    expect((await budget({ input: 9000, cached: "exclude" }, traces)).status).toBe("pass");
    expect((await budget({ input: 8999, cached: "exclude" }, traces)).status).toBe("fail");
  });

  it("excludes nothing from spans with no cache counts, and never more than a span's input", async () => {
    const spans: TraceSpan[] = [
      { id: "a", kind: "llm", name: "chat", startMs: null, endMs: null, inputTokens: 300, outputTokens: 0 },
      // A hand-built span whose cache reads exceed its input: only its 100 input tokens are left out.
      { id: "b", kind: "llm", name: "chat", startMs: null, endMs: null, inputTokens: 100, outputTokens: 0, cacheReadTokens: 150 },
    ];
    const v = await budget({ input: 300, cached: "exclude" }, [{ id: "t", format: "otel-genai", spans }]);
    // 300 + (100 - 100) = 300 input; 100 cache-read tokens left out.
    expect(v).toMatchObject({ status: "pass", details: { inputTokens: 300, cacheReadTokens: 100 } });
    const plain = await budget({ input: 300, cached: "exclude" }, [{ id: "t", format: "otel-genai", spans: [spans[0]!] }]);
    expect(plain.message).toBe("300 tokens (input 300, output 0; 0 cache-read tokens left out), within budget (input at most 300)");
  });

  it("validates the cached value", () => {
    expect(validateTrajectoryValue("token-budget", { total: 1, cached: "count" })).toBeNull();
    expect(validateTrajectoryValue("token-budget", { output: 1, cached: "exclude" })).toBeNull();
    expect(validateTrajectoryValue("token-budget", { total: 1, cached: "skip" })).toBe(`"token-budget" cached must be "count" or "exclude"`);
    expect(validateTrajectoryValue("token-budget", { total: 1, cached: true })).toBe(`"token-budget" cached must be "count" or "exclude"`);
    expect(validateTrajectoryValue("token-budget", { total: 1, cache: "exclude" })).toBe(`"token-budget" has an unknown key "cache" (allowed: input, output, total, cached)`);
    expect(validateTrajectoryValue("token-budget", { cached: "exclude" })).toBe(
      `"token-budget" needs a whole number of tokens (input plus output), or { input?, output?, total? } with at least one whole number of 0 or more`,
    );
  });
});
