// Reliability over repeated runs, plus token, cost and latency accounting.
// Prices live in src/reliability/prices.ts.

import { mean, passAtK, passHatK, variance, wilson } from "../stats/index.ts";
import type { AttemptResult, CaseReliability, CaseResult, SuiteReliability, Trace, TraceSpan, Usage } from "../types.ts";
import { estimateCostUsd } from "./prices.ts";

const NO_MODEL = "(no model recorded)";

function sortedUnique(names: Iterable<string>): string[] {
  return [...new Set(names)].sort();
}

/** Wall-clock extent (earliest start to latest end) of spans that have both timestamps, or null if none do. */
function timedExtentMs(spans: readonly TraceSpan[]): number | null {
  let first = Infinity;
  let last = -Infinity;
  for (const s of spans) {
    if (s.startMs === null || s.endMs === null) continue;
    first = Math.min(first, s.startMs);
    last = Math.max(last, s.endMs);
  }
  return last >= first ? last - first : null;
}

/**
 * Usage for one attempt.
 * - llmCalls and toolCalls count spans of kind "llm" and "tool". Input and output tokens are summed over llm spans.
 * - costUsd is the sum of estimateCostUsd over llm spans (an llm span with no tokens costs nothing). It is null when any
 *   llm span has tokens but an unknown or absent model; those models are listed in unpricedModels.
 * - latencyMs is the wall-clock extent of spans that have start and end times, otherwise durationMs.
 * - With no traces at all, calls and tokens are zero, costUsd is null (we do not know what the agent spent) and latencyMs
 *   is durationMs.
 * costIsEstimate is always true.
 */
export function usageFromTraces(traces: readonly Trace[], durationMs: number): Usage {
  const spans = traces.flatMap((t) => t.spans);
  const llm = spans.filter((s) => s.kind === "llm");
  const inputTokens = llm.reduce((sum, s) => sum + (s.inputTokens ?? 0), 0);
  const outputTokens = llm.reduce((sum, s) => sum + (s.outputTokens ?? 0), 0);

  const unpriced = new Set<string>();
  let cost = 0;
  for (const s of llm) {
    const input = s.inputTokens ?? 0;
    const output = s.outputTokens ?? 0;
    if (input === 0 && output === 0) continue;
    const spanCost = s.model === undefined ? null : estimateCostUsd(s.model, input, output);
    if (spanCost === null) unpriced.add(s.model ?? NO_MODEL);
    else cost += spanCost;
  }

  const usage: Usage = {
    llmCalls: llm.length,
    toolCalls: spans.filter((s) => s.kind === "tool").length,
    inputTokens,
    outputTokens,
    costUsd: traces.length === 0 || unpriced.size > 0 ? null : cost,
    costIsEstimate: true,
    latencyMs: timedExtentMs(spans) ?? durationMs,
  };
  if (unpriced.size > 0) usage.unpricedModels = sortedUnique(unpriced);
  return usage;
}

/** Sums usages. costUsd stays null if any part is null (an empty list sums to 0); latency adds up; unpricedModels are merged. */
export function addUsage(parts: readonly Usage[]): Usage {
  const unpriced = sortedUnique(parts.flatMap((p) => p.unpricedModels ?? []));
  const usage: Usage = {
    llmCalls: parts.reduce((sum, p) => sum + p.llmCalls, 0),
    toolCalls: parts.reduce((sum, p) => sum + p.toolCalls, 0),
    inputTokens: parts.reduce((sum, p) => sum + p.inputTokens, 0),
    outputTokens: parts.reduce((sum, p) => sum + p.outputTokens, 0),
    costUsd: parts.some((p) => p.costUsd === null) ? null : parts.reduce((sum, p) => sum + (p.costUsd ?? 0), 0),
    costIsEstimate: true,
    latencyMs: parts.reduce((sum, p) => sum + p.latencyMs, 0),
  };
  if (unpriced.length > 0) usage.unpricedModels = unpriced;
  return usage;
}

function scoresOf(attempts: readonly AttemptResult[]): number[] {
  return attempts.flatMap((a) => (a.score === null ? [] : [a.score]));
}

/**
 * Reliability of one case over its attempts. k is set to n, so pass@k is 1 when any attempt passed (0 when none did) and
 * pass^k is 1 only when every attempt passed (0 otherwise). Needs at least one attempt. meanScore and scoreVariance
 * (n - 1 denominator, null for fewer than 2 scores) ignore attempts whose score is null.
 */
export function caseReliability(attempts: readonly AttemptResult[]): CaseReliability {
  const n = attempts.length;
  if (n === 0) throw new RangeError("caseReliability needs at least one attempt");
  const passes = attempts.filter((a) => a.passed).length;
  const { lo, hi } = wilson(passes, n);
  const scores = scoresOf(attempts);
  return {
    n,
    passes,
    passRate: passes / n,
    wilson: { lo, hi },
    k: n,
    passAtK: passAtK(n, passes, n),
    passHatK: passHatK(n, passes, n),
    meanScore: mean(scores),
    scoreVariance: variance(scores),
  };
}

/**
 * Reliability over a suite, using only cases that have attempts (undefined when there are none, as in v1 runs).
 * k is the smallest attempt count among those cases. Each case gets pass@k and pass^k at that k from the unbiased
 * estimators over its own n and pass count, so a case with 10 attempts and a case with 5 are compared fairly at k = 5.
 * Suite passAtK and passHatK are means over cases. The pass rate pools every attempt (with a Wilson interval), and the
 * score mean and variance run over all non-null attempt scores. perAttempt means divide the summed usage by the attempt
 * count; its cost is null when the total is.
 */
export function suiteReliability(cases: readonly CaseResult[]): SuiteReliability | undefined {
  const repeated = cases.filter((c): c is CaseResult & { attempts: AttemptResult[] } => c.attempts !== undefined && c.attempts.length > 0);
  if (repeated.length === 0) return undefined;
  const k = Math.min(...repeated.map((c) => c.attempts.length));
  const attempts = repeated.flatMap((c) => c.attempts);
  const perCase = repeated.map((c) => {
    const n = c.attempts.length;
    const passes = c.attempts.filter((a) => a.passed).length;
    return { atK: passAtK(n, passes, k), hatK: passHatK(n, passes, k) };
  });
  const passes = attempts.filter((a) => a.passed).length;
  const { lo, hi } = wilson(passes, attempts.length);
  const scores = scoresOf(attempts);
  const usage = addUsage(attempts.map((a) => a.usage ?? emptyUsage(a.durationMs)));
  const count = attempts.length;
  return {
    k,
    cases: repeated.length,
    passAtK: mean(perCase.map((p) => p.atK)) as number,
    passHatK: mean(perCase.map((p) => p.hatK)) as number,
    passRate: passes / count,
    wilson: { lo, hi },
    meanScore: mean(scores),
    scoreVariance: variance(scores),
    usage,
    perAttempt: {
      costUsd: usage.costUsd === null ? null : usage.costUsd / count,
      latencyMs: usage.latencyMs / count,
      inputTokens: usage.inputTokens / count,
      outputTokens: usage.outputTokens / count,
    },
  };
}

/** Usage for an attempt that has none recorded: no calls, unknown cost, command duration as latency. */
function emptyUsage(durationMs: number): Usage {
  return usageFromTraces([], durationMs);
}
