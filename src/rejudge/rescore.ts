// Recomputes everything a run derives from its checks: attempt scores, case and suite reliability, the score
// summary, the retrieval means and the pass or fail verdict, and puts in the usage rejudge worked out again. It uses
// the same public functions as src/runner.ts (attemptScore, summarise, caseReliability, suiteReliability,
// summariseRetrieval, addUsage) and the same failure wording, so a rejudged run reads exactly as if it had been judged
// when it ran.

import { summariseRetrieval } from "../assertions/retrieval.ts";
import { addUsage, caseReliability, suiteReliability } from "../reliability/index.ts";
import { attemptScore } from "../runner.ts";
import { formatScoreAndThreshold, noScoreReason, summarise } from "../score.ts";
import type { AttemptResult, CaseResult, CheckResult, Judge, RunResult, ScoreSummary, Usage } from "../types.ts";
import { HARNESS_VERSION } from "../version.ts";

/** What decides whether a run passes. */
export interface Gates {
  threshold: number;
  requireJudge: boolean;
}

/** Why a run fails, worded as runSuite words it. Empty when it passes. */
export function failureReasonsFor(summary: ScoreSummary, gates: Gates, judge: Judge | undefined): string[] {
  const reasons: string[] = [];
  if (summary.overall === null) reasons.push(noScoreReason(summary));
  else if (summary.overall < gates.threshold) {
    const [score, threshold] = formatScoreAndThreshold(summary.overall, gates.threshold);
    reasons.push(`score ${score} is below the threshold of ${threshold}`);
  }
  if (gates.requireJudge && summary.judgeSkipped > 0) {
    const who = !judge || judge.id === "none" ? "no judge configured" : `judge ${judge.id} unavailable`;
    reasons.push(`judge required but ${summary.judgeSkipped} judged check${summary.judgeSkipped === 1 ? " was" : "s were"} skipped (${who})`);
  }
  return reasons;
}

/**
 * A case with new checks and usage. `perAttempt` holds the checks of each attempt in attempt order. `usage` holds the
 * usage of each attempt as rejudge worked it out again from the trace files, null where it could not; leave it empty
 * for a case whose usage the runner does not record. The usage, attempt scores and reliability in results.json are
 * never kept: the case's usage is the sum over its attempts when every attempt has one, and is left out otherwise.
 * When the case ran more than once (`perAttempt` has more than one attempt) and stored its attempts, each attempt's
 * score and passed are recomputed from its own checks, and so is the case's reliability. A case that ran once keeps
 * no attempts and gets no reliability, as the runner writes it, whatever results.json stored. Everything else
 * (input, output, exit code, duration, trace files) is kept, so the caller gives `c` with the suite's input in place
 * of the stored one (see rejudgeCase).
 */
export function rescoreCase(c: CaseResult, perAttempt: readonly CheckResult[][], usage: readonly (Usage | null)[] = []): CaseResult {
  const result: CaseResult = { ...c, checks: perAttempt.flat() };
  delete result.usage;
  delete result.reliability;
  const known = usage.filter((u): u is Usage => u !== null);
  if (known.length > 0 && known.length === usage.length) result.usage = addUsage(known);
  if (c.attempts === undefined || perAttempt.length < 2) {
    delete result.attempts;
    return result;
  }
  const attempts: AttemptResult[] = c.attempts.map((a, i) => {
    const attempt: AttemptResult = { ...a, ...attemptScore(perAttempt[i] ?? []) };
    delete attempt.usage;
    const again = usage[i];
    if (again) attempt.usage = again;
    return attempt;
  });
  result.attempts = attempts;
  result.reliability = caseReliability(attempts);
  return result;
}

/**
 * The run with its cases replaced and every derived figure recomputed. `judge` is the judge that judged it.
 * harnessVersion is this markscheme's version, since this markscheme scored the run, not the one results.json names.
 */
export function rescoreRun(run: RunResult, cases: CaseResult[], gates: Gates, judge: Judge): RunResult {
  const summary = summarise(cases.flatMap((c) => c.checks));
  const failureReasons = failureReasonsFor(summary, gates, judge);
  const result: RunResult = {
    ...run,
    harnessVersion: HARNESS_VERSION,
    judge: { id: judge.id, available: judge.available() },
    threshold: gates.threshold,
    passed: failureReasons.length === 0,
    failureReasons,
    summary,
    cases,
  };
  delete result.retrieval;
  delete result.reliability;
  const retrieval = summariseRetrieval(cases.flatMap((c) => c.checks));
  if (retrieval) result.retrieval = retrieval;
  const reliability = suiteReliability(cases);
  if (reliability) result.reliability = reliability;
  return result;
}
