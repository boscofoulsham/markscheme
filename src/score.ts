import type { CheckResult, RunResult, ScoreSummary, ShieldsBadge, Status, SuiteReliability } from "./types.ts";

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

export function formatPercent(score: number | null): string {
  return score === null ? "n/a" : `${Math.round(score * 100)}%`;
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

/**
 * One to three short lines for the CLI summary: reliability (when attempts were repeated) and usage.
 * Empty when the run has no reliability data.
 */
export function reliabilityLines(run: RunResult): string[] {
  const r = run.reliability;
  if (!r) return [];
  const pct = (x: number): string => `${Math.round(x * 100)}%`;
  const lines = [
    `reliability: ${r.k} attempts per case; pass@${r.k} ${pct(r.passAtK)}, pass^${r.k} ${pct(r.passHatK)}; pass rate ${pct(r.passRate)} (95% CI ${pct(r.wilson.lo)} to ${pct(r.wilson.hi)})`,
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
