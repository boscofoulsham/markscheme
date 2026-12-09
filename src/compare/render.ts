// Markdown for a PR comment, and the structured JSON result.
import { formatPercent } from "../score.ts";
import { markdownCell } from "../util/markdown.ts";
import type { CaseComparison, CaseOutcome, Comparison, CompareOptions, FailPolicy } from "./analyse.ts";
import { ATTEMPT_PASS_RATE, confidenceLevel, formatP, signed } from "./analyse.ts";

/** Escapes untrusted text (case ids, suite names, warnings) for the comparison markdown. */
export const cell = markdownCell;

function describe(o: CaseOutcome | null): string {
  if (o === null) return "absent";
  const score = o.score === null ? "no checks ran" : formatPercent(o.score);
  return `${o.passed ? "pass" : "fail"}, ${score}`;
}

function changeText(c: CaseComparison): string {
  const base = c.baseline?.score;
  const cand = c.candidate?.score;
  if (c.baseline !== null && c.candidate !== null && base != null && cand != null) {
    const points = Math.round((cand - base) * 100);
    return `${c.change} (${points > 0 ? "+" : ""}${points} points)`;
  }
  return c.change;
}

function runLine(label: string, overall: number | null, passed: number, total: number): string {
  return `${label} ${formatPercent(overall)} (${passed} of ${total} cases passed)`;
}

/** Markdown comparison: headline, verdict, changed cases, the tests, then warnings. */
export function renderMarkdown(result: Comparison, baselineTotal: number, candidateTotal: number): string {
  const lines: string[] = [];
  lines.push(
    `## markscheme comparison: baseline ${formatPercent(result.baselineOverall)} vs candidate ${formatPercent(result.candidateOverall)}`,
    "",
    `${runLine("Baseline", result.baselineOverall, result.baselinePassed, baselineTotal)}. ${runLine("Candidate", result.candidateOverall, result.candidatePassed, candidateTotal)}.`,
    "",
    `**Verdict: ${result.verdict}.** ${result.verdictReason.charAt(0).toUpperCase()}${result.verdictReason.slice(1)}.`,
    "",
  );
  const c = result.counts;
  lines.push(
    `Cases: ${c.regressed} regressed, ${c.fixed} fixed, ${c.worsened} worsened, ${c.improved} improved, ${c.same} unchanged, ${c.unscored} unscored, ${c.added} added, ${c.removed} removed.`,
    "",
  );
  const changed = result.cases.filter((x) => x.change !== "same");
  if (changed.length === 0) {
    lines.push("No case changed.", "");
  } else {
    lines.push("| Case | Baseline | Candidate | Change |", "|---|---|---|---|");
    for (const x of changed) lines.push(`| ${cell(x.caseId)} | ${cell(describe(x.baseline))} | ${cell(describe(x.candidate))} | ${cell(changeText(x))} |`);
    lines.push("");
  }
  if (result.usesAttempts) lines.push(attemptRuleLine(), "");
  const reliability = reliabilityLine(result);
  if (reliability !== null) lines.push(reliability, "");
  lines.push("### Tests", "", signFlipLine(result), intervalLine(result), mcnemarLine(result), "");
  if (result.warnings.length > 0) {
    lines.push("### Warnings", "");
    for (const w of result.warnings) lines.push(`- ${cell(w.charAt(0).toUpperCase() + w.slice(1))}.`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`.replace(/\n{3,}$/, "\n");
}

/** How a case that ran several times is called passed, so a lower pass rate that is not a regression is explained. */
function attemptRuleLine(): string {
  return `Cases that ran several times are scored by their attempt pass rate and count as passed at ${ATTEMPT_PASS_RATE * 100}% or more, so a case that ran several times counts as passed when at least half its attempts passed. A lower pass rate that stays at or above half shows as worsened, not regressed.`;
}

/** pass^k of both runs, shown whenever both used repeat, so a reliability drop shows even when no case verdict changed. */
function reliabilityLine(result: Comparison): string | null {
  const { baseline, candidate } = result.reliability;
  if (baseline === null || candidate === null) return null;
  return `Reliability (for information, not part of the verdict): pass^k baseline ${formatPercent(baseline.passHatK)} (k = ${baseline.k}) vs candidate ${formatPercent(candidate.passHatK)} (k = ${candidate.k}).`;
}

function signFlipLine(result: Comparison): string {
  const t = result.signFlip;
  const intro = `- Verdict test, paired sign-flip test on case scores (${result.scoredPairs} ${result.scoredPairs === 1 ? "case" : "cases"} with a score in both runs, ${t.nonZero} changed)`;
  if (result.scoredPairs === 0) return `${intro}: not run, because no shared case has a score in both runs.`;
  const how = t.method === "exact" ? `exact over all ${t.patterns} sign patterns` : `Monte Carlo over ${t.patterns} random sign patterns`;
  const oneSided = t.meanDiff === 0 ? "" : ` (one-sided ${formatP(t.pOneSided)}, in the direction of the change)`;
  return `${intro}: mean difference ${signed(t.meanDiff)} (candidate minus baseline), p = ${formatP(t.pTwoSided)} two-sided${oneSided}, ${how}.`;
}

function intervalLine(result: Comparison): string {
  const b = result.bootstrap;
  if (b.iterations === 0) return "- Size of the change: no interval, because there are no paired scores for the bootstrap.";
  return `- Size of the change: ${confidenceLevel(result.alpha)} bootstrap interval for the mean score difference ${signed(b.lo)} to ${signed(b.hi)} (${b.iterations} resamples). It shows how large the change may be. It is not the test.`;
}

function mcnemarLine(result: Comparison): string {
  const m = result.mcnemar;
  const stat = m.statistic === null ? "" : `, statistic ${m.statistic.toFixed(3)}`;
  const method = m.method === "exact" ? "exact binomial" : "chi-square with continuity correction";
  return `- McNemar on pass or fail, for information (${result.scoredPairs} shared ${result.scoredPairs === 1 ? "case" : "cases"} with a score in both runs): b = ${m.b} (passed in the baseline, failed in the candidate), c = ${m.c} (failed in the baseline, passed in the candidate), p = ${formatP(m.pValue)}, method ${method}${stat}.`;
}

/** Structured result for --json. */
export function toJson(
  result: Comparison,
  ctx: {
    baselineFile: string;
    candidateFile: string;
    baselineTotal: number;
    candidateTotal: number;
    options: CompareOptions;
    policy: FailPolicy;
    allowMissing: boolean;
    gate: { failed: boolean; reason: string };
  },
): Record<string, unknown> {
  const outcome = (o: CaseOutcome | null) => (o === null ? null : { score: o.score, passed: o.passed });
  return {
    schema: "markscheme.compare/v1",
    baseline: { file: ctx.baselineFile, overall: result.baselineOverall, casesPassed: result.baselinePassed, cases: ctx.baselineTotal },
    candidate: { file: ctx.candidateFile, overall: result.candidateOverall, casesPassed: result.candidatePassed, cases: ctx.candidateTotal },
    options: ctx.options,
    sharedCases: result.shared,
    counts: result.counts,
    cases: result.cases.map((c) => ({ caseId: c.caseId, change: c.change, baseline: outcome(c.baseline), candidate: outcome(c.candidate) })),
    mcnemar: result.mcnemar,
    signFlip: { ...result.signFlip, pairs: result.scoredPairs },
    bootstrap: { ...result.bootstrap, pairs: result.scoredPairs },
    verdictTest: "sign-flip",
    verdict: result.verdict,
    verdictReason: result.verdictReason,
    attemptPassRateThreshold: result.usesAttempts ? ATTEMPT_PASS_RATE : null,
    reliability: result.reliability,
    warnings: result.warnings,
    gate: { policy: ctx.policy, allowMissing: ctx.allowMissing, failed: ctx.gate.failed, reason: ctx.gate.reason },
  };
}
