// Markdown for a PR comment, and the structured JSON result.
import { formatPercent } from "../score.ts";
import { markdownCell } from "../util/markdown.ts";
import type { CaseComparison, CaseOutcome, Comparison, CompareOptions, FailPolicy, NoScoreCause, SkippedJudged } from "./analyse.ts";
import { ATTEMPT_PASS_RATE, confidenceLevel, formatP, listedIds, signed } from "./analyse.ts";
import type { JudgingGap } from "./skipped.ts";

/** Escapes untrusted text (case ids, suite names, warnings) for the comparison markdown. */
export const cell = markdownCell;

/** Why an outcome has no score, for the table: what happened, with pass or fail when its checks ran. */
function noScoreText(o: CaseOutcome, cause: NoScoreCause, gap: boolean): string {
  const checks = gap ? "deterministic checks" : "checks";
  const verdict = o.passed ? "pass" : "fail";
  const texts: Record<NoScoreCause, string> = {
    "no checks": `no ${checks}`,
    "all skipped": `all ${checks} skipped`,
    "weight 0": `${verdict}, ${checks} have weight 0`,
    "ran with weight 0": `${verdict}, ${checks} that ran have weight 0, the rest skipped`,
  };
  return texts[cause];
}

/**
 * A case outcome for the table, with why it has no score when cause is set. With a judging gap it is the outcome on
 * the checks that are not judged.
 */
function describe(o: CaseOutcome | null, cause: NoScoreCause | null, gap: JudgingGap | null): string {
  if (o === null) return "absent";
  if (cause !== null) return noScoreText(o, cause, gap !== null);
  return `${o.passed ? "pass" : "fail"}, ${formatPercent(o.score)}${gap === null ? "" : " (deterministic only)"}`;
}

/** Which run skipped judged checks that the other judged, for the change column. */
function gapText(gap: JudgingGap): string {
  if (gap.candidateSkipped > 0 && gap.baselineSkipped > 0) return "judged checks skipped in both runs, not compared";
  return `judged checks skipped in the ${gap.candidateSkipped > 0 ? "candidate" : "baseline"}, not compared`;
}

function changeText(c: CaseComparison): string {
  const base = c.baseline?.score;
  const cand = c.candidate?.score;
  let text: string = c.change;
  if (c.baseline !== null && c.candidate !== null && base != null && cand != null) {
    const points = Math.round((cand - base) * 100);
    text = `${c.change} (${points > 0 ? "+" : ""}${points} points)`;
  }
  return c.judgingGap === null ? text : `${text}; ${gapText(c.judgingGap)}`;
}

function counted(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "the candidate skipped 3 judged checks in 2 cases that the baseline judged", or null when it skipped none. */
function skippedSentence(skipped: SkippedJudged, side: "baseline" | "candidate"): string | null {
  if (skipped.cases.length === 0) return null;
  const other = side === "baseline" ? "candidate" : "baseline";
  return `the ${side} skipped ${counted(skipped.checks, "judged check", "judged checks")} in ${counted(skipped.cases.length, "case", "cases")} that the ${other} judged`;
}

/**
 * Lines for stderr about judged checks one run skipped and the other judged. The candidate's skips are left out when
 * they already fail the gate, as the failure message names them.
 */
export function skippedWarnings(result: Comparison, candidateFailsGate: boolean): string[] {
  const sentences = [candidateFailsGate ? null : skippedSentence(result.skippedJudged.candidate, "candidate"), skippedSentence(result.skippedJudged.baseline, "baseline")];
  return sentences.filter((s) => s !== null).map((s) => `${s}; those cases were compared on their deterministic checks only`);
}

function capitalised(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** The paragraph on judged checks that only one run judged, shown under the verdict, or nothing when there are none. */
function skippedParagraph(result: Comparison): string[] {
  const { candidate, baseline, leftOut } = result.skippedJudged;
  const parts: string[] = [];
  const cand = skippedSentence(candidate, "candidate");
  if (cand !== null) {
    parts.push(
      `${capitalised(cand)}, for example because no judge was available. A judged regression in ${candidate.cases.length === 1 ? "that case" : "those cases"} would not show. Under \`--fail-on-regression significant\` or \`any\` this fails the comparison, unless \`--allow-skipped\` is given.`,
    );
  }
  const base = skippedSentence(baseline, "baseline");
  if (base !== null) parts.push(`${capitalised(base)}, so the candidate's judged results there have nothing to be compared with. This does not fail the comparison.`);
  if (parts.length === 0) return [];
  const total = new Set([...candidate.cases, ...baseline.cases]).size;
  const left = leftOut === 0 ? "" : ` ${leftOut} of them ${leftOut === 1 ? "has none, so it is" : "have none, so they are"} left out of every test.`;
  const compared = `${total === 1 ? "That case is" : "These cases are"} compared in both runs on ${total === 1 ? "its" : "their"} deterministic checks only.${left}`;
  return [`**Judged checks not compared.** ${parts.join(" ")} ${compared}`, ""];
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
    `**Verdict: ${result.verdict}.** ${capitalised(result.verdictReason)}.`,
    "",
    ...skippedParagraph(result),
  );
  const c = result.counts;
  lines.push(
    `Cases: ${c.regressed} regressed, ${c.fixed} fixed, ${c.worsened} worsened, ${c.improved} improved, ${c.same} unchanged, ${c.unscored} unscored, ${c.added} added, ${c.removed} removed.`,
    "",
  );
  const changed = result.cases.filter((x) => x.change !== "same" || x.judgingGap !== null);
  if (changed.length === 0) {
    lines.push("No case changed.", "");
  } else {
    lines.push("| Case | Baseline | Candidate | Change |", "|---|---|---|---|");
    for (const x of changed) lines.push(`| ${cell(x.caseId)} | ${cell(describe(x.baseline, x.noScore.baseline, x.judgingGap))} | ${cell(describe(x.candidate, x.noScore.candidate, x.judgingGap))} | ${cell(changeText(x))} |`);
    lines.push("");
  }
  if (result.usesAttempts) lines.push(attemptRuleLine(result), "");
  const reliability = reliabilityLine(result);
  if (reliability !== null) lines.push(reliability, "");
  lines.push("### Tests", "", signFlipLine(result), intervalLine(result), mcnemarLine(result), "");
  if (result.warnings.length > 0) {
    lines.push("### Warnings", "");
    for (const w of result.warnings) lines.push(`- ${cell(capitalised(w))}.`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`.replace(/\n{3,}$/, "\n");
}

/**
 * How a case that ran several times is scored and called passed, so a lower pass rate that is not a regression is
 * explained, and so is the check score of a case that ran several times in one run only.
 */
function attemptRuleLine(result: Comparison): string {
  const byPassRate = result.cases.some((c) => c.baseline?.fromAttempts === true || c.candidate?.fromAttempts === true);
  const sentences = byPassRate
    ? [
        `Cases that ran several times are scored by their attempt pass rate and count as passed at ${ATTEMPT_PASS_RATE * 100}% or more, so a case that ran several times counts as passed when at least half its attempts passed. A lower pass rate that stays at or above half shows as worsened, not regressed.`,
      ]
    : [`A case that ran several times counts as passed when at least half its attempts passed.`];
  const mixed = result.repeatedInOneRun;
  if (mixed.length > 0) {
    const one = mixed.length === 1;
    sentences.push(
      `${one ? "1 case" : `${mixed.length} cases`} ran several times in one run and once in the other (${cell(listedIds(mixed))}). A pass rate cannot be compared with one try, so ${one ? "that case is" : "those cases are"} scored by check score in both runs instead: the mean check score weighted by check weight, over the checks of all attempts in the run that repeated.`,
    );
  }
  return sentences.join(" ");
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
    allowSkipped: boolean;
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
    cases: result.cases.map((c) => ({ caseId: c.caseId, change: c.change, measure: c.measure, baseline: outcome(c.baseline), candidate: outcome(c.candidate), judgingGap: c.judgingGap })),
    mcnemar: result.mcnemar,
    signFlip: { ...result.signFlip, pairs: result.scoredPairs },
    bootstrap: { ...result.bootstrap, pairs: result.scoredPairs },
    verdictTest: "sign-flip",
    verdict: result.verdict,
    verdictReason: result.verdictReason,
    attemptPassRateThreshold: result.usesAttempts ? ATTEMPT_PASS_RATE : null,
    repeatedInOneRun: result.repeatedInOneRun,
    reliability: result.reliability,
    warnings: result.warnings,
    skippedJudged: { ...result.skippedJudged, allowSkipped: ctx.allowSkipped },
    comparedOverall: result.comparedOverall,
    gate: { policy: ctx.policy, allowMissing: ctx.allowMissing, failed: ctx.gate.failed, reason: ctx.gate.reason },
  };
}
