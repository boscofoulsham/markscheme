// Grades calibration items with a live judge, using the same request the CI llm-rubric sends for a calibrated rubric.

import { calibratedRubricRequest, readRubricAnswer, type FewShotExample, type RubricVerdict } from "../assertions/rubric.ts";
import type { Judge, LabelRecord } from "../types.ts";
import { mapLimit } from "../util/concurrency.ts";

/** Judge calls in flight at once. */
export const JUDGE_CONCURRENCY = 4;
/** Failed items named in the error message; the rest are counted. */
const MAX_LISTED = 5;

export type LiveResult = { ok: true; verdicts: Map<string, RubricVerdict> } | { ok: false; message: string };

type Graded = { id: string; verdict: RubricVerdict } | { id: string; problem: string };

async function gradeOne(judge: Judge, rubric: { id: string; text: string; fewShot: readonly FewShotExample[] }, item: LabelRecord): Promise<Graded> {
  const request = calibratedRubricRequest(rubric, { input: item.input, output: item.output });
  try {
    const res = await judge.judge<unknown>(request);
    if (res.status !== "ok") return { id: item.id, problem: `${res.status}: ${res.reason}` };
    const answer = readRubricAnswer(res.output);
    return answer ? { id: item.id, verdict: answer.verdict } : { id: item.id, problem: "the answer had no verdict" };
  } catch (err) {
    return { id: item.id, problem: (err as Error).message };
  }
}

/**
 * Asks the judge about each item, one item per call. Every item must get a verdict: when any call fails, the
 * result lists the failures instead, because a calibration with silently missing items would mislead.
 */
export async function judgeItems(
  judge: Judge,
  rubric: { id: string; text: string; fewShot: readonly FewShotExample[] },
  items: readonly LabelRecord[],
): Promise<LiveResult> {
  const graded = await mapLimit(items, JUDGE_CONCURRENCY, (item) => gradeOne(judge, rubric, item));
  const failures = graded.filter((g): g is { id: string; problem: string } => "problem" in g);
  if (failures.length > 0) {
    // When every item failed for the same reason (a judge that is not signed in, say), say it once.
    const reasons = new Set(failures.map((f) => f.problem));
    const [onlyReason] = reasons;
    const sameForAll = reasons.size === 1 && failures.length === items.length && failures.length > 1 && onlyReason !== undefined;
    const listed = sameForAll ? [`  all ${failures.length}: ${onlyReason}`] : failures.slice(0, MAX_LISTED).map((f) => `  ${f.id}: ${f.problem}`);
    if (!sameForAll && failures.length > MAX_LISTED) listed.push(`  and ${failures.length - MAX_LISTED} more`);
    return {
      ok: false,
      message: `judge ${judge.id} gave no verdict for ${failures.length} of ${items.length} items:\n${listed.join("\n")}\n${
        failures.length < items.length
          ? "Answers that succeeded are cached, so a re-run only asks about the rest."
          : "No item got a verdict: fix the judge (for claude-cli, sign in with claude first), or pass --verdicts <verdicts.jsonl>."
      }`,
    };
  }
  const verdicts = new Map<string, RubricVerdict>();
  for (const g of graded) if ("verdict" in g) verdicts.set(g.id, g.verdict);
  return { ok: true, verdicts };
}
