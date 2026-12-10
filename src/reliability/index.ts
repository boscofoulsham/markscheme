// Reliability over repeated runs, plus token, cost and latency accounting.
// Prices live in src/reliability/prices.ts.

import { clusteredPassRate, mean, passAtK, passHatK, seededRng, variance, wilson } from "../stats/index.ts";
import type { ClusterCount } from "../stats/index.ts";
import { addTokens } from "../traces/json.ts";
import { llmCallsOf } from "../traces/nested.ts";
import type { AttemptResult, CaseReliability, CaseResult, SuiteReliability, Trace, TraceSpan, Usage } from "../types.ts";
import { estimateCostUsd, type CacheTokens } from "./prices.ts";

/** The suite pass-rate interval that accounts for attempts of one case being alike. */
export type PassRateInterval = NonNullable<SuiteReliability["passRateInterval"]>;

/**
 * With fewer cases than this (cases with a scored attempt), the suite pass-rate interval is shown as rough. In the
 * committed simulation (scripts/interval-coverage.txt) the nominal 95% interval covered the true rate only 77% to 94%
 * of the time with 4 cases, and 89% to 95% with 10 or more.
 */
export const FEW_CASES = 10;

/** Bootstrap resamples and seed for the suite pass-rate interval. Fixed, so a run's report is reproducible. */
export const PASS_RATE_BOOTSTRAP = { iterations: 2000, seed: 1 } as const;

const NO_MODEL = "(no model recorded)";

function sortedUnique(names: Iterable<string>): string[] {
  return [...new Set(names)].sort();
}

/** How the spans of an attempt are timed. */
export interface SpanTiming {
  /** Earliest start to latest end over the complete spans, or null when no span is complete. */
  extentMs: number | null;
  /** Spans with a start, and an end no earlier than it. */
  complete: number;
  /** Spans with some timing that are not complete: a start with no end, an end with no start, or an end before the start. */
  incomplete: number;
}

/** Wall-clock extent of the complete spans, and how many spans are complete or incomplete (see SpanTiming). */
export function spanTiming(spans: readonly TraceSpan[]): SpanTiming {
  let first = Infinity;
  let last = -Infinity;
  let complete = 0;
  let incomplete = 0;
  for (const s of spans) {
    if (s.startMs !== null && s.endMs !== null && s.endMs >= s.startMs) {
      complete++;
      first = Math.min(first, s.startMs);
      last = Math.max(last, s.endMs);
    } else if (s.startMs !== null || s.endMs !== null) {
      incomplete++;
    }
  }
  // Span times are kept to the microsecond (see nanosToMs); the extent is given in whole milliseconds.
  return { extentMs: complete > 0 ? Math.round(last - first) : null, complete, incomplete };
}

/** Sum of token counts, capped at MAX_TOKEN_COUNT so it stays a finite, exact whole number. */
function sumTokens(counts: Iterable<number>): number {
  let sum = 0;
  for (const n of counts) sum = addTokens(sum, n);
  return sum;
}

/**
 * Usage for one attempt.
 * - llmCalls and toolCalls count spans of kind "llm" and "tool", except that an LLM call that two instrumentation layers
 *   recorded as nested llm spans counts once (see src/traces/nested.ts). Input and output tokens are summed over those calls.
 *   inputTokens includes cached tokens; cacheReadTokens and cacheWriteTokens (the cached parts) are summed too and set
 *   only when an llm span reported them.
 * - costUsd is the sum of estimateCostUsd over llm spans, with cache reads and writes priced at the cache rates (an llm
 *   span with no tokens costs nothing). It is null when any llm span has tokens but an unknown or absent model; those
 *   models are listed in unpricedModels.
 * - latencyMs is the wall-clock extent of the complete spans (see spanTiming), otherwise durationMs.
 * - Token sums are capped at MAX_TOKEN_COUNT (src/traces/json.ts), so they stay finite whatever the traces say.
 * - With no traces at all, calls and tokens are zero, costUsd is null (we do not know what the agent spent) and latencyMs
 *   is durationMs. With traces but no llm span, costUsd is null too: the agent may call models it does not trace, so a
 *   cost of zero could be false.
 * costIsEstimate is always true.
 */
export function usageFromTraces(traces: readonly Trace[], durationMs: number): Usage {
  const spans = traces.flatMap((t) => t.spans);
  const llm = llmCallsOf(traces).calls;
  const inputTokens = sumTokens(llm.map((s) => s.inputTokens ?? 0));
  const outputTokens = sumTokens(llm.map((s) => s.outputTokens ?? 0));

  const unpriced = new Set<string>();
  let cost = 0;
  for (const s of llm) {
    const input = s.inputTokens ?? 0;
    const output = s.outputTokens ?? 0;
    if (input === 0 && output === 0) continue;
    const spanCost = s.model === undefined ? null : estimateCostUsd(s.model, input, output, cacheOf(s));
    if (spanCost === null) unpriced.add(s.model ?? NO_MODEL);
    else cost += spanCost;
  }

  const usage: Usage = {
    llmCalls: llm.length,
    toolCalls: spans.filter((s) => s.kind === "tool").length,
    inputTokens,
    outputTokens,
    costUsd: llm.length === 0 || unpriced.size > 0 ? null : cost,
    costIsEstimate: true,
    latencyMs: spanTiming(spans).extentMs ?? durationMs,
  };
  setCacheTokens(usage, llm);
  if (unpriced.size > 0) usage.unpricedModels = sortedUnique(unpriced);
  return usage;
}

/** The cache parts of a span's input, as estimateCostUsd takes them. */
export function cacheOf(s: { cacheReadTokens?: number; cacheWriteTokens?: number }): CacheTokens {
  return { readTokens: s.cacheReadTokens ?? 0, writeTokens: s.cacheWriteTokens ?? 0 };
}

type CacheCounts = Pick<Usage, "cacheReadTokens" | "cacheWriteTokens">;

/** Sets usage.cacheReadTokens and cacheWriteTokens to sums over the parts, each only when some part has it. */
function setCacheTokens(usage: Usage, parts: readonly CacheCounts[]): void {
  for (const key of ["cacheReadTokens", "cacheWriteTokens"] as const) {
    const known = parts.flatMap((p) => (p[key] === undefined ? [] : [p[key]]));
    if (known.length > 0) usage[key] = sumTokens(known);
  }
}

/**
 * Sums usages. costUsd stays null if any part is null (an empty list sums to 0); latency adds up; unpricedModels are
 * merged; cache token counts are summed over the parts that have them. Token sums are capped at MAX_TOKEN_COUNT.
 */
export function addUsage(parts: readonly Usage[]): Usage {
  const unpriced = sortedUnique(parts.flatMap((p) => p.unpricedModels ?? []));
  const usage: Usage = {
    llmCalls: parts.reduce((sum, p) => sum + p.llmCalls, 0),
    toolCalls: parts.reduce((sum, p) => sum + p.toolCalls, 0),
    inputTokens: sumTokens(parts.map((p) => p.inputTokens)),
    outputTokens: sumTokens(parts.map((p) => p.outputTokens)),
    costUsd: parts.some((p) => p.costUsd === null) ? null : parts.reduce((sum, p) => sum + (p.costUsd ?? 0), 0),
    costIsEstimate: true,
    latencyMs: parts.reduce((sum, p) => sum + p.latencyMs, 0),
  };
  setCacheTokens(usage, parts);
  if (unpriced.length > 0) usage.unpricedModels = unpriced;
  return usage;
}

function scoresOf(attempts: readonly AttemptResult[]): number[] {
  return attempts.flatMap((a) => (a.score === null ? [] : [a.score]));
}

/** Attempts that were scored (passed is true or false) and how many were not (passed is null). */
export function scoredCounts(attempts: readonly AttemptResult[]): { n: number; passes: number; skipped: number } {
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
export function caseReliability(attempts: readonly AttemptResult[]): CaseReliability {
  if (attempts.length === 0) throw new RangeError("caseReliability needs at least one attempt");
  const { n, passes, skipped } = scoredCounts(attempts);
  const { lo, hi } = wilson(passes, n);
  const scores = scoresOf(attempts);
  const scored = n > 0;
  const result: CaseReliability = {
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
  const counts = repeatedCases(cases).map((c) => ({ caseId: c.caseId, ...scoredCounts(c.attempts) }));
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
export function suiteReliability(cases: readonly CaseResult[]): SuiteReliability | undefined {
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
  const result: SuiteReliability = {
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
