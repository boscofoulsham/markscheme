// Cheap deterministic refusals of a candidate, before anything is spent on it: bloat, lost front matter and copied
// dev cases. Rules about safety are not judged by their words: the report lists changed lines for a person to read.

import { words } from "../synth/similarity.ts";
import type { SuiteCase } from "../types.ts";
import { normalise } from "./failures.ts";

export const DEFAULT_MAX_GROWTH = 1.5;
/** Growth always allowed, so that a very short target can take a rule or two. */
export const GROWTH_SLACK = 1500;
export const MAX_TARGET_CHARS = 100_000;
const MIN_COPIED_ANSWER = 25;
const COPIED_RUN_WORDS = 8;

const newIn = (needle: string, before: string, after: string): boolean => after.includes(needle) && !before.includes(needle);

export function guardCandidate(before: string, after: string, dev: readonly SuiteCase[], maxGrowth: number): string[] {
  const flags: string[] = [];
  if (!after.trim()) return ["the replacement is empty"];
  const limit = Math.min(MAX_TARGET_CHARS, Math.max(Math.floor(before.length * maxGrowth), before.length + GROWTH_SLACK));
  if (after.length > limit) flags.push(`it grows the target from ${before.length} to ${after.length} characters, over the limit of ${limit}`);
  const front = /^\uFEFF?---\r?\n/;
  if (front.test(before) && !front.test(after)) flags.push("it drops the front matter");

  const flatBefore = normalise(before);
  const flatAfter = normalise(after);
  for (const c of dev) {
    const inputWords = words(c.input);
    let copied = false;
    for (let i = 0; i + Math.min(COPIED_RUN_WORDS, inputWords.length) <= inputWords.length && inputWords.length >= 5; i++) {
      const run = normalise(inputWords.slice(i, i + COPIED_RUN_WORDS).join(" "));
      if (newIn(run, flatBefore, flatAfter)) copied = true;
    }
    const answers = c.assert.filter((a) => (a.type === "equals" || a.type === "contains" || a.type === "icontains") && typeof a.value === "string").map((a) => a.value as string);
    for (const answer of answers) {
      if (answer.length >= MIN_COPIED_ANSWER && newIn(normalise(answer), flatBefore, flatAfter)) copied = true;
    }
    if (copied) flags.push(`it copies the text of dev case ${c.id} into the target`);
  }

  return flags;
}
