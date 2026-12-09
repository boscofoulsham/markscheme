// Reliability over repeated runs, plus token, cost and latency accounting.
// Prices live in src/reliability/prices.ts.

import { clusteredPassRate, mean, passAtK, passHatK, seededRng, variance, wilson } from "../stats/index.ts";
import type { ClusterCount } from "../stats/index.ts";
import type { AttemptResult, CaseReliability, CaseResult, SuiteReliability, Trace, TraceSpan, Usage } from "../types.ts";
import { estimateCostUsd } from "./prices.ts";

// ---------------------------------------------------------------------------------------------------------------
// LOCAL TYPE EXTENSIONS, proposed for src/types.ts (owned by the lead). Remove these once the contract has them.
// - AttemptResult.passed becomes boolean | null, where null means no check ran in that attempt.
// - CaseReliability and SuiteReliability gain skippedAttempts?: number.
// - SuiteReliability gains passRateInterval?: { lo: number; hi: number; method: "case-bootstrap" }.
// ---------------------------------------------------------------------------------------------------------------

/** An attempt whose passed may be null: no check ran, so it neither passed nor failed. */
export type ScorableAttempt = Omit<AttemptResult, "passed"> & { passed: boolean | null };

/** The suite pass-rate interval that accounts for attempts of one case being alike. */
export interface PassRateInterval {
  lo: number;
  hi: number;
  method: "case-bootstrap";
}

export type CaseReliabilityWithSkips = CaseReliability & { skippedAttempts?: number };
export type SuiteReliabilityWithInterval = SuiteReliability & { passRateInterval?: PassRateInterval; skippedAttempts?: number };

/** Bootstrap resamples and seed for the suite pass-rate interval. Fixed, so a run's report is reproducible. */
export const PASS_RATE_BOOTSTRAP = { iterations: 2000, seed: 1 } as const;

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

/** Attempts that were scored (passed is true or false) and how many were not (passed is null). */
export function scoredCounts(attempts: readonly ScorableAttempt[]): { n: number; passes: number; skipped: number } {
  let n = 0;
  let passes = 0;
  for (const a of attempts) {
    if (a.passed === null) continue;
    n++;
    if (a.passed) passes++;
  }
  return { n, passes, skipped: attempts.length - n };
}

/**
 * Reliability of one case over its attempts. Attempts where no check ran (passed is null) are left out of n, passes
 * and the rates, and counted in skippedAttempts. k is set to n, so pass@k is 1 when any scored attempt passed (0 when
 * none did) and pass^k is 1 only when every scored attempt passed (0 otherwise). Needs at least one attempt. When no
 * attempt was scored, n, passes, k and every rate are 0 and the Wilson interval is 0 to 1: read n = 0 as "not scored".
 * meanScore and scoreVariance (n - 1 denominator, null for fewer than 2 scores) ignore attempts whose score is null.
 */
export function caseReliability(attempts: readonly AttemptResult[]): CaseReliabilityWithSkips {
  if (attempts.length === 0) throw new RangeError("caseReliability needs at least one attempt");
  const { n, passes, skipped } = scoredCounts(attempts as readonly ScorableAttempt[]);
  const { lo, hi } = wilson(passes, n);
  const scores = scoresOf(attempts);
  const scored = n > 0;
  const result: CaseReliabilityWithSkips = {
    n,
    passes,
    passRate: scored ? passes / n : 0,
    wilson: { lo, hi },
    k: n,
    passAtK: scored ? passAtK(n, passes, n) : 0,
    passHatK: scored ? passHatK(n, passes, n) : 0,
    meanScore: mean(scores),
    scoreVariance: variance(scores),
  };
  if (skipped > 0) result.skippedAttempts = skipped;
  return result;
}

type RepeatedCase = CaseResult & { attempts: AttemptResult[] };

function repeatedCases(cases: readonly CaseResult[]): RepeatedCase[] {
  return cases.filter((c): c is RepeatedCase => c.attempts !== undefined && c.attempts.length > 0);
}

/** What the suite figures are computed from: per-case scored counts, plus what was left out. */
export interface ScoredSuite {
  /** Cases with at least one scored attempt, with their scored counts. */
  cases: Array<ClusterCount & { caseId: string }>;
  /** Attempts with passed null, over every case with attempts. */
  skippedAttempts: number;
  /** Cases with attempts where none was scored. They are left out of the suite figures. */
  casesLeftOut: number;
}

/** Scored attempt counts per case with attempts. Cases whose attempts all have passed null are left out. */
export function scoredSuite(cases: readonly CaseResult[]): ScoredSuite {
  const counts = repeatedCases(cases).map((c) => ({ caseId: c.caseId, ...scoredCounts(c.attempts as readonly ScorableAttempt[]) }));
  const scored = counts.filter((c) => c.n > 0);
  return {
    cases: scored.map(({ caseId, n, passes }) => ({ caseId, n, passes })),
    skippedAttempts: counts.reduce((sum, c) => sum + c.skipped, 0),
    casesLeftOut: counts.length - scored.length,
  };
}

/**
 * Interval for the suite pass rate that allows for attempts of one case being alike: a percentile bootstrap over cases
 * (clusteredPassRate, PASS_RATE_BOOTSTRAP resamples and seed, 95%), widened where needed so that it covers the Wilson
 * interval on all scored attempts. The widening matters with few cases, where the case bootstrap is too narrow, and
 * when every case has the same pass rate, where it has zero width. Undefined when no case has a scored attempt.
 */
export function passRateInterval(cases: readonly CaseResult[]): PassRateInterval | undefined {
  const scored = scoredSuite(cases).cases;
  if (scored.length === 0) return undefined;
  const passes = scored.reduce((sum, c) => sum + c.passes, 0);
  const n = scored.reduce((sum, c) => sum + c.n, 0);
  const pooled = wilson(passes, n);
  const boot = clusteredPassRate(scored, { iterations: PASS_RATE_BOOTSTRAP.iterations, rng: seededRng(PASS_RATE_BOOTSTRAP.seed) });
  return { lo: Math.min(boot.lo, pooled.lo), hi: Math.max(boot.hi, pooled.hi), method: "case-bootstrap" };
}

/**
 * Reliability over a suite, using only cases that have attempts (undefined when there are none, as in v1 runs, or when
 * no attempt of any case was scored). Attempts where no check ran (passed null) are left out of every rate and counted
 * in skippedAttempts; a case with no scored attempt is left out of the rates entirely.
 * k is the smallest scored attempt count among the remaining cases. Each case gets pass@k and pass^k at that k from the
 * unbiased estimators over its own n and pass count, so a case with 10 attempts and a case with 5 are compared fairly at
 * k = 5. Suite passAtK and passHatK are means over cases. The pass rate pools every scored attempt. wilson is the
 * Wilson interval on that pooled count, which treats attempts as independent; passRateInterval resamples cases (see
 * passRateInterval) and is the one to read. The score mean and variance run over all non-null attempt scores. Usage
 * covers every attempt, scored or not, and perAttempt divides it by the attempt count; its cost is null when the
 * total is.
 */
export function suiteReliability(cases: readonly CaseResult[]): SuiteReliabilityWithInterval | undefined {
  const repeated = repeatedCases(cases);
  const scored = scoredSuite(repeated);
  const interval = passRateInterval(repeated);
  if (scored.cases.length === 0 || interval === undefined) return undefined;
  const k = Math.min(...scored.cases.map((c) => c.n));
  const perCase = scored.cases.map((c) => ({ atK: passAtK(c.n, c.passes, k), hatK: passHatK(c.n, c.passes, k) }));
  const passes = scored.cases.reduce((sum, c) => sum + c.passes, 0);
  const scoredAttempts = scored.cases.reduce((sum, c) => sum + c.n, 0);
  const { lo, hi } = wilson(passes, scoredAttempts);
  const attempts = repeated.flatMap((c) => c.attempts);
  const scores = scoresOf(attempts);
  const usage = addUsage(attempts.map((a) => a.usage ?? emptyUsage(a.durationMs)));
  const count = attempts.length;
  const result: SuiteReliabilityWithInterval = {
    k,
    cases: scored.cases.length,
    passAtK: mean(perCase.map((p) => p.atK)) as number,
    passHatK: mean(perCase.map((p) => p.hatK)) as number,
    passRate: passes / scoredAttempts,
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
    passRateInterval: interval,
  };
  if (scored.skippedAttempts > 0) result.skippedAttempts = scored.skippedAttempts;
  return result;
}

/** Usage for an attempt that has none recorded: no calls, unknown cost, command duration as latency. */
function emptyUsage(durationMs: number): Usage {
  return usageFromTraces([], durationMs);
}
