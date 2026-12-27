// The bench.json format (markscheme.bench/v1): what `bench` writes and `choose` (and longrun) read.

import { z } from "zod";
import { UsageError } from "../errors.ts";

export const BENCH_SCHEMA = "markscheme.bench/v1";

const text = z.string();
const count = z.number().int().min(0);
const num = z.number();

/** A mean over cases with a 95% interval. lo and hi are null below 6 cases, and when every case gave the same time. */
const summary = z.object({ mean: num, lo: num.nullable(), hi: num.nullable(), n: count });
export type Summary = z.infer<typeof summary>;

const benchCase = z.object({
  caseId: text,
  kind: text,
  attempts: count,
  errors: count,
  /** Errors that were time-outs. */
  timeouts: count.default(0),
  /** Checks the judge gave no verdict on. */
  unjudged: count.default(0),
  /** Mean attempt score over this case, 0..1; null when no check ran or the judge gave no verdict. */
  quality: num.nullable(),
  passRate: num.nullable(),
  /** Mean time of the attempts that answered or timed out. A time-out counts at its elapsed time, which is too low. */
  ms: num.nullable(),
  inputTokens: num.nullable(),
  outputTokens: num.nullable(),
  cachedInputTokens: num.nullable(),
});
export type BenchCase = z.infer<typeof benchCase>;

const tokens = z.object({ input: summary, output: summary, cachedInput: summary });

const kindSummary = z.object({
  n: count,
  quality: summary.nullable(),
  ms: summary.nullable(),
  tokens: tokens.nullable(),
  /** What makes the arm's results for this kind doubtful (problems.ts). `choose` picks only among arms with none. */
  problems: z.array(text),
  /** Attempts that were cut off and started a second time, or whose judge failed and was asked a second time. */
  rerun: count.default(0),
});

const benchArm = z.object({
  id: text,
  adapter: z.enum(["claude", "codex", "gemini", "antigravity", "generic", "fake"]),
  lab: z.enum(["anthropic", "openai", "google", "other"]).nullable(),
  model: text.nullable(),
  effort: text.nullable(),
  skill: z.object({ path: text, sha256: text }).nullable(),
  /** The user's own figure for how much usage one token of this arm costs, relative to the other arms. */
  tokenWeight: num.positive().nullable(),
  status: z.enum(["complete", "incomplete", "skipped", "failed"]),
  reason: text.nullable(),
  provenLive: z.boolean().nullable(),
  modelsReported: z.array(text),
  planned: count,
  completed: count,
  errors: count,
  timeouts: count.default(0),
  /** Why attempts ended in an error, most frequent first. */
  errorReasons: z.array(z.object({ reason: text, count })).default([]),
  unjudged: count.default(0),
  /** Attempts whose answer named a path in the suite's, the project's or another attempt's folder. */
  outside: count.default(0),
  notes: z.array(text),
  quality: summary.nullable(),
  passRate: summary.nullable(),
  ms: summary.nullable(),
  tokens: tokens.nullable(),
  kinds: z.record(text, kindSummary),
  cases: z.array(benchCase),
});
export type BenchArm = z.infer<typeof benchArm>;

const comparison = z.object({
  /** "all" or a job kind. */
  scope: text,
  metric: z.enum(["quality", "ms", "tokens"]),
  a: text,
  b: text,
  /** Cases both arms have; for time and tokens, cases both answered. */
  n: count,
  /** Mean of b minus a per shared case. */
  meanDiff: num.nullable(),
  lo: num.nullable(),
  hi: num.nullable(),
  p: num.nullable(),
  /** Holm-adjusted over every pair of arms for this scope and metric. */
  pAdjusted: num.nullable(),
  verdict: z.enum(["a better", "b better", "no clear difference", "not comparable"]),
  /** Quality only: the loss these cases had an 80% chance of showing; null when they could not show any. */
  detectable: num.nullable(),
  minChangedCases: count.nullable(),
});
export type BenchComparison = z.infer<typeof comparison>;

const benchSchema = z.object({
  schema: z.literal(BENCH_SCHEMA),
  createdAt: text,
  suite: text,
  seed: num,
  repeat: count,
  judge: text.nullable(),
  cases: z.array(z.object({ id: text, kind: text })),
  arms: z.array(benchArm),
  comparisons: z.array(comparison),
});
export type Bench = z.infer<typeof benchSchema>;

/** Parses and validates bench.json. Throws UsageError. */
export function parseBench(json: string, source = "bench.json"): Bench {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (err) {
    throw new UsageError(`${source} is not JSON: ${(err as Error).message}`);
  }
  const arms = (raw as { arms?: unknown } | null)?.arms;
  const old = (arm: { kinds?: object } | null) => arm?.kinds !== undefined && !Object.values(arm.kinds).some((k) => Array.isArray((k as { problems?: unknown } | null)?.problems));
  if ((raw as { schema?: unknown } | null)?.schema === BENCH_SCHEMA && Array.isArray(arms) && arms.some(old)) {
    throw new UsageError(`${source} is from before bench listed the problems of each arm, so nothing can be chosen from it; run bench again`);
  }
  const r = benchSchema.safeParse(raw);
  if (!r.success) {
    const issues = r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new UsageError(`${source} is not a ${BENCH_SCHEMA} file: ${issues.join("; ")}`);
  }
  return r.data;
}
