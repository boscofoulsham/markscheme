import type { CheckResult, RunResult, ScoreSummary, ShieldsBadge, Status } from "./types.ts";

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
  const message = formatPercent(overall) + (judgeSkipped > 0 ? " (no judge)" : "");
  let color: string;
  if (!run.passed) color = "red";
  else if (judgeSkipped > 0) color = "9cf";
  else if (overall >= 0.9) color = "brightgreen";
  else if (overall >= 0.8) color = "green";
  else color = "yellow";
  return { schemaVersion: 1, label, message, color };
}
