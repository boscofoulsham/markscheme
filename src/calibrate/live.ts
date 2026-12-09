// Grades calibration items with a live judge, using the same request the CI llm-rubric sends for a calibrated rubric.

import { calibratedRubricRequest, readRubricAnswer, type FewShotExample, type RubricVerdict } from "../assertions/rubric.ts";
import type { Judge, LabelRecord } from "../types.ts";

/** Judge calls in flight at once. */
export const JUDGE_CONCURRENCY = 4;
/** Failed items named in the error message; the rest are counted. */
const MAX_LISTED = 5;

export type LiveResult = { ok: true; verdicts: Map<string, RubricVerdict> } | { ok: false; message: string };

/** Runs fn over items with at most `limit` calls in flight; results keep the input order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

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
    const listed = failures.slice(0, MAX_LISTED).map((f) => `  ${f.id}: ${f.problem}`);
    if (failures.length > MAX_LISTED) listed.push(`  and ${failures.length - MAX_LISTED} more`);
    return {
      ok: false,
      message: `judge ${judge.id} gave no verdict for ${failures.length} of ${items.length} items:\n${listed.join("\n")}\nAnswers that succeeded are cached, so a re-run only asks about the rest.`,
    };
  }
  const verdicts = new Map<string, RubricVerdict>();
  for (const g of graded) if ("verdict" in g) verdicts.set(g.id, g.verdict);
  return { ok: true, verdicts };
}
