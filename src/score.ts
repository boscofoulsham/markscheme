import type { CheckResult, RunResult, ScoreSummary, ShieldsBadge, Status, SuiteReliability } from "./types.ts";
import { FEW_CASES, passRateInterval, scoredSuite } from "./reliability/index.ts";

function weightedMean(checks: CheckResult[]): number | null {
  let total = 0;
  let weight = 0;
  for (const c of checks) {
    const w = c.weight > 0 ? c.weight : 0;
    total += (c.status === "pass" || c.status === "fail" ? c.score : 0) * w;
    weight += w;
  }
  return weight === 0 ? null : total / weight;
}

/** Aggregate checks. Skipped checks are excluded; errors count as 0. */
export function summarise(checks: CheckResult[]): ScoreSummary {
  const counts: Record<Status, number> = { pass: 0, fail: 0, skipped: 0, error: 0 };
  for (const c of checks) counts[c.status] += 1;
  const ran = checks.filter((c) => c.status !== "skipped");
  return {
    deterministic: weightedMean(ran.filter((c) => !c.judged)),
    judged: weightedMean(ran.filter((c) => c.judged)),
    overall: weightedMean(ran),
    counts,
    judgeSkipped: checks.filter((c) => c.judged && c.status === "skipped").length,
  };
}

/**
 * Why a run has no score (its overall is null): no check ran, or every check that ran has weight 0. Skipped checks
 * have not run; a check that ended in error has.
 */
export function noScoreReason(summary: ScoreSummary): string {
  const ran = summary.counts.pass + summary.counts.fail + summary.counts.error;
  return ran === 0 ? "no checks ran, so there is no score" : "every check that ran has weight 0, so there is no score";
}

export function formatPercent(score: number | null): string {
  return score === null ? "n/a" : `${Math.round(score * 100)}%`;
}

/**
 * A score and a threshold formatted so that a score below the threshold never reads the same as it (79.9% rather
 * than 80% against 80%): with more decimal places only when whole percents would hide the gap.
 */
export function formatScoreAndThreshold(score: number | null, threshold: number): [string, string] {
  if (score === null || score >= threshold) return [formatPercent(score), formatPercent(threshold)];
  let places = 0;
  while (places < 3 && (score * 100).toFixed(places) === (threshold * 100).toFixed(places)) places++;
  return [`${(score * 100).toFixed(places)}%`, `${(threshold * 100).toFixed(places)}%`];
}

/**
 * shields.io endpoint badge for a run. A failed run is always red. A run that passed with a skipped
 * judge is grey-blue, so a partial score never looks fully green.
 */
export function badgeFor(run: RunResult, label = "markscheme"): ShieldsBadge {
  const { overall, judgeSkipped } = run.summary;
  if (overall === null) return { schemaVersion: 1, label, message: "no checks", color: "lightgrey", isError: true };
  const useHatK = run.badgeMetric === "pass_hat_k" && run.reliability !== undefined;
  const shown = useHatK ? (run.reliability as SuiteReliability).passHatK : overall;
  const prefix = useHatK ? `pass^${(run.reliability as SuiteReliability).k} ` : "";
  const message = prefix + formatPercent(shown) + (judgeSkipped > 0 ? " (no judge)" : "");
  let color: string;
  if (!run.passed) color = "red";
  else if (judgeSkipped > 0) color = "9cf";
  else if (shown >= 0.9) color = "brightgreen";
  else if (shown >= 0.8) color = "green";
  else color = "yellow";
  return { schemaVersion: 1, label, message, color };
}

function money(usd: number): string {
  return `$${usd < 0.1 ? usd.toFixed(4) : usd.toFixed(2)}`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** How many attempts each case ran: one count when every case ran the same number, otherwise k and the range. */
export function attemptsText(run: RunResult): string {
  const r = run.reliability as SuiteReliability;
  const counts = scoredSuite(run.cases).cases.map((c) => c.n);
  const cases = plural(r.cases, "case", "cases");
  if (counts.length === 0) return `k = ${r.k} over ${cases}`;
  const fewest = Math.min(...counts);
  const most = Math.max(...counts);
  if (fewest === most) return `${plural(r.k, "attempt", "attempts")} per case over ${cases}`;
  return `k = ${r.k} (smallest attempt count over ${cases}, which ran ${fewest} to ${most} times)`;
}

/** What was left out of the reliability figures because no check ran; empty when nothing was. */
export function leftOutText(run: RunResult): string {
  const { skippedAttempts, casesLeftOut } = scoredSuite(run.cases);
  if (skippedAttempts === 0) return "";
  const cases = casesLeftOut > 0 ? `, so ${plural(casesLeftOut, "case has", "cases have")} no scored attempt` : "";
  return `${plural(skippedAttempts, "attempt", "attempts")} not scored (no check ran) and left out${cases}`;
}

/**
 * One to three short lines for the CLI summary: reliability (when attempts were repeated) and usage.
 * Empty when the run has no reliability data. The pass-rate interval resamples cases (computed from the cases when
 * an older results file does not store it); without cases to resample it falls back to the Wilson interval on all
 * attempts and says so. With fewer than FEW_CASES cases the interval is marked rough.
 */
export function reliabilityLines(run: RunResult): string[] {
  const r = run.reliability as SuiteReliability | undefined;
  if (!r) return [];
  const pct = (x: number): string => `${Math.round(x * 100)}%`;
  const clustered = r.passRateInterval ?? passRateInterval(run.cases);
  const interval = clustered
    ? `95% interval ${pct(clustered.lo)} to ${pct(clustered.hi)}, resampling cases`
    : `95% Wilson interval ${pct(r.wilson.lo)} to ${pct(r.wilson.hi)}, attempts treated as independent`;
  const rough = r.cases < FEW_CASES ? `; rough: fewer than ${FEW_CASES} cases` : "";
  const leftOut = leftOutText(run);
  const lines = [
    `reliability: ${attemptsText(run)}; pass@${r.k} ${pct(r.passAtK)}, pass^${r.k} ${pct(r.passHatK)}; pass rate ${pct(r.passRate)} (${interval}${rough})${leftOut === "" ? "" : `; ${leftOut}`}`,
  ];
  const u = r.usage;
  const tokens = `${u.inputTokens + u.outputTokens} tokens (${u.llmCalls} LLM calls, ${u.toolCalls} tool calls)`;
  const noTraces = u.llmCalls === 0 && u.toolCalls === 0 && u.inputTokens === 0 && u.outputTokens === 0;
  if (u.costUsd !== null) lines.push(`usage: ${tokens}; estimated cost ${money(u.costUsd)}`);
  else if (noTraces) lines.push(`usage: cost not estimated (no traces); ${Math.round(u.latencyMs)} ms of agent time`);
  else {
    const why = u.unpricedModels?.length ? `no price for ${u.unpricedModels.join(", ")}` : "some attempts have no traces";
    lines.push(`usage: ${tokens}; cost not estimated (${why})`);
  }
  return lines;
}
