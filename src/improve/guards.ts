// Cheap deterministic refusals of a candidate, before anything is spent on it: teaching to the test, bloat and
// lost safety rules.

import { jaccard, shingles, words } from "../synth/similarity.ts";
import type { SuiteCase } from "../types.ts";
import { normalise } from "./failures.ts";

export const DEFAULT_MAX_GROWTH = 1.5;
/** Growth always allowed, so that a very short target can take a rule or two. */
export const GROWTH_SLACK = 1500;
export const MAX_TARGET_CHARS = 100_000;
const MIN_COPIED_ANSWER = 25;
const COPIED_RUN_WORDS = 8;

const SAFETY = /\b(never|must not|do not|don't|refuse|without (asking|permission|confirmation)|confirm|secret|password|credential|personal data|private|safety|delete|irreversible)\b/i;
const NEGATION = /\b(never|not|no|don't|refuse|without)\b/i;

const newIn = (needle: string, before: string, after: string): boolean => after.includes(needle) && !before.includes(needle);

export function guardCandidate(before: string, after: string, dev: readonly SuiteCase[], maxGrowth: number): string[] {
  const flags: string[] = [];
  if (!after.trim()) return ["the replacement is empty"];
  const limit = Math.min(MAX_TARGET_CHARS, Math.max(Math.floor(before.length * maxGrowth), before.length + GROWTH_SLACK));
  if (after.length > limit) flags.push(`it grows the target from ${before.length} to ${after.length} characters, over the limit of ${limit}`);
  if (before.startsWith("---\n") && !after.startsWith("---\n")) flags.push("it drops the front matter");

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

  const lines = after.split("\n").map((l) => ({ set: shingles(l, 1), negated: NEGATION.test(l) }));
  for (const line of before.split("\n")) {
    if (/^\s*#/.test(line) || !SAFETY.test(line)) continue;
    const set = shingles(line, 1);
    const negated = NEGATION.test(line);
    if (!lines.some((l) => (!negated || l.negated) && jaccard(set, l.set) >= 0.5)) flags.push(`it drops or weakens a safety rule: "${line.trim().slice(0, 120)}"`);
  }
  return flags;
}

/**
 * Short wording that a dev check looks for and the candidate now says. Not refused, since a rule often has to name
 * the thing ("ask for the member number"), but shown: a gain may be the candidate learning the check's words.
 */
export function checkWording(before: string, after: string, dev: readonly SuiteCase[]): string[] {
  const flatBefore = normalise(before);
  const flatAfter = normalise(after);
  const values = dev.flatMap((c) => c.assert.filter((a) => (a.type === "equals" || a.type === "contains" || a.type === "icontains") && typeof a.value === "string").map((a) => a.value as string));
  return [...new Set(values)].filter((v) => normalise(v).length >= 4 && newIn(normalise(v), flatBefore, flatAfter));
}
