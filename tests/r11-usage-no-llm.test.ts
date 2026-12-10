// Traces with tool spans but no LLM span say nothing about what the agent spent on models it did not trace, so the
// cost is not estimated rather than shown as $0.0000.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { addUsage, usageFromTraces } from "../src/reliability/index.ts";
import { reliabilityLines } from "../src/score.ts";
import type { RunResult, SuiteReliability, Trace, TraceSpan, Usage } from "../src/types.ts";

const span = (kind: TraceSpan["kind"], over: Partial<TraceSpan> = {}): TraceSpan =>
  ({ kind, name: kind === "tool" ? "lookup" : "chat", startMs: null, endMs: null, ...over }) as TraceSpan;
const trace = (...spans: TraceSpan[]): Trace => ({ id: "t", format: "otel-genai", spans });

function linesFor(usage: Usage): string[] {
  const reliability = { k: 2, cases: 1, passAtK: 1, passHatK: 1, passRate: 1, wilson: { lo: 0.5, hi: 1 }, meanScore: 1, scoreVariance: 0, usage, perAttempt: { costUsd: usage.costUsd, latencyMs: 1, inputTokens: 0, outputTokens: 0 } } as SuiteReliability;
  return reliabilityLines({ cases: [], reliability } as unknown as RunResult);
}

describe("cost with no LLM span in the traces", () => {
  it("is null for tool spans only, and for an empty trace", () => {
    expect(usageFromTraces([trace(span("tool"), span("tool"))], 5)).toMatchObject({ llmCalls: 0, toolCalls: 2, costUsd: null });
    expect(usageFromTraces([trace()], 5).costUsd).toBeNull();
  });

  it("is still estimated when an LLM span is there, even one with no tokens", () => {
    expect(usageFromTraces([trace(span("tool"), span("llm", { model: "claude-haiku-5-5", inputTokens: 0, outputTokens: 0 }))], 5).costUsd).toBe(0);
  });

  it("says why on the usage line", () => {
    const toolsOnly = usageFromTraces([trace(span("tool"))], 5);
    expect(linesFor(addUsage([toolsOnly, toolsOnly]))[1]).toBe("usage: 0 tokens (0 LLM calls, 2 tool calls); cost not estimated (no LLM calls in the traces)");
    const priced = { ...toolsOnly, llmCalls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.001 };
    expect(linesFor(addUsage([priced, toolsOnly]))[1]).toBe("usage: 15 tokens (1 LLM calls, 2 tool calls); cost not estimated (some attempts have no traces or no LLM calls in them)");
  });

  it("is what the traces-agent example prints with repeat (the reviewer's repro)", async () => {
    const out: string[] = [];
    const io = { stdout: (t: string) => void out.push(t), stderr: () => {}, env: {}, cwd: process.cwd() };
    const dir = mkdtempSync(join(tmpdir(), "ms-usage-no-llm-"));
    expect(await main(["run", "--config", "examples/traces-agent/markscheme.yml", "--out", dir, "--repeat", "2"], io)).toBe(0);
    expect(out.join("")).toContain("  usage: 0 tokens (0 LLM calls, 4 tool calls); cost not estimated (no LLM calls in the traces)\n");
    expect(out.join("")).not.toContain("$0.0000");
  });
});
