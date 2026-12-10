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

/** True for the id of a mock judge ("mock" or "mock:<fixture>"), which answers from a fixture file, not a model. */
export function isMockJudgeId(id: string | null | undefined): boolean {
  const lower = (id ?? "").trim().toLowerCase();
  return lower === "mock" || lower.startsWith("mock:");
}

/** The model name a mock judge gives with every answer (src/judge/mock.ts). */
const MOCK_MODEL = "mock";

/**
 * Judged checks whose pass or fail came from a mock judge: every such check when the run's judge is a mock, otherwise
 * those whose answer names the mock model (an escalation judge that is a mock). Errors and skipped checks are not
 * counted, because they have no verdict.
 */
export function mockJudgedCount(run: RunResult): number {
  // A results file written by hand, or by an older markscheme, may lack the judge or the cases: count what is there.
  const runJudgeIsMock = isMockJudgeId(run.judge?.id);
  let n = 0;
  for (const c of run.cases ?? []) {
    for (const k of c.checks ?? []) {
      if (!k.judged || (k.status !== "pass" && k.status !== "fail")) continue;
      if (runJudgeIsMock || k.details?.model === MOCK_MODEL) n += 1;
    }
  }
  return n;
}

/** One sentence on the mock judge for the console and summary.md, or null when no verdict came from one. */
export function mockJudgeText(run: RunResult): string | null {
  const n = mockJudgedCount(run);
  if (n === 0) return null;
  const id = run.judge?.id;
  const which = isMockJudgeId(id) ? `the mock judge ${id}` : "a mock judge";
  return `${n} judged ${n === 1 ? "check was" : "checks were"} answered by ${which} from a fixture file, not by a model, so the judged score does not measure the agent`;
}

/**
 * Why the badge shows the overall score although the suite asks for pass^k, or null when it does not need to. pass^k
 * goes on the badge only when it covers every case: each case ran more than once and has a scored attempt. Otherwise
 * a case that ran once, and may have failed, would not count towards a number that reads as the suite's.
 */
export function passHatKFallback(run: RunResult): string | null {
  if (run.badgeMetric !== "pass_hat_k") return null;
  if (run.reliability === undefined) return "badge: pass_hat_k, but no case has a scored repeated attempt, so the badge shows the overall score";
  const gap = passHatKGap(run);
  if (gap === null) return null;
  return `badge: pass_hat_k, but ${gap}, so the badge shows the overall score. Set repeat on the suite to show pass^k`;
}

/** Which cases pass^k leaves out. */
const NOT_COVERED = "the others ran once or have no scored attempt";

/**
 * Why the run's pass^k does not stand for the whole suite, or null when it covers every case (or the run has no
 * pass^k). A case that ran once, or has no scored attempt, is not in pass^k, so a suite with a case that always fails
 * could otherwise read pass^k 100%. The badge, the pass-hat-k action output and the console line all use this.
 */
export function passHatKGap(run: RunResult): string | null {
  const r = run.reliability;
  const total = run.cases?.length ?? 0;
  if (r === undefined || r.cases >= total) return null;
  return `pass^${r.k} covers only ${r.cases} of ${total} cases (${NOT_COVERED})`;
}

/**
 * shields.io endpoint badge for a run. A failed run is always red. A run that passed with a mock judge is grey and
 * says "(mock judge)", so a score from canned answers never looks like a judged result. A run that passed with a
 * skipped judge is grey-blue, so a partial score never looks fully green. pass^k is shown only when it covers every
 * case (see passHatKFallback).
 */
export function badgeFor(run: RunResult, label = "markscheme"): ShieldsBadge {
  const { overall, judgeSkipped } = run.summary;
  if (overall === null) return { schemaVersion: 1, label, message: "no checks", color: "lightgrey", isError: true };
  const useHatK = run.badgeMetric === "pass_hat_k" && passHatKFallback(run) === null;
  const shown = useHatK ? (run.reliability as SuiteReliability).passHatK : overall;
  const prefix = useHatK ? `pass^${(run.reliability as SuiteReliability).k} ` : "";
  const mock = mockJudgedCount(run) > 0;
  const message = prefix + formatPercent(shown) + (judgeSkipped > 0 ? " (no judge)" : "") + (mock ? " (mock judge)" : "");
  let color: string;
  if (!run.passed) color = "red";
  else if (mock) color = "grey";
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

/** Why a run with traces has no cost estimate (see usageFromTraces). */
function costGap(u: SuiteReliability["usage"]): string {
  if (u.unpricedModels?.length) return `no price for ${u.unpricedModels.join(", ")}`;
  if (u.llmCalls === 0) return "no LLM calls in the traces";
  return "some attempts have no traces or no LLM calls in them";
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
  const total = run.cases?.length ?? 0;
  const coverage = r.cases < total ? ` (over ${r.cases} of ${total} cases; ${NOT_COVERED})` : "";
  const lines = [
    `reliability: ${attemptsText(run)}; pass@${r.k} ${pct(r.passAtK)}, pass^${r.k} ${pct(r.passHatK)}${coverage}; pass rate ${pct(r.passRate)} (${interval}${rough})${leftOut === "" ? "" : `; ${leftOut}`}`,
  ];
  const u = r.usage;
  const tokens = `${u.inputTokens + u.outputTokens} tokens (${u.llmCalls} LLM calls, ${u.toolCalls} tool calls)`;
  const noTraces = u.llmCalls === 0 && u.toolCalls === 0 && u.inputTokens === 0 && u.outputTokens === 0;
  if (u.costUsd !== null) lines.push(`usage: ${tokens}; estimated cost ${money(u.costUsd)}`);
  else if (noTraces) lines.push(`usage: cost not estimated (no traces); ${Math.round(u.latencyMs)} ms of agent time`);
  else lines.push(`usage: ${tokens}; cost not estimated (${costGap(u)})`);
  return lines;
}
