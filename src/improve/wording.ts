// What a candidate holds that only the held-out checks had. Nothing is refused or blanked for it: the proposer never
// sees a held-out case, and the report lists each amount, code and long phrase for a person to read.

import type { SuiteCase } from "../types.ts";

const MIN_PHRASE_WORDS = 4;
const MAX_LISTED = 30;
const UNIT = /^(%|p|pence|pounds?|seconds?|mins?|minutes?|hours?|days?|weeks?|months?|years?|g|kg|mm|cm|m|km|miles?|ml|litres?|kb|mb|gb|am|pm|percent|words?|lines?|items?|people|times?)$/;

/** Whole tokens: an amount keeps its currency sign, a code its hyphens. */
const tokens = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/([£$€])\s+(?=\d)/g, "$1")
    .match(/[£$€]?\d+(?:[.,]\d+)*(?:%|[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*|(?:[-_][\p{L}\p{N}]+)+)?|[\p{L}\p{N}]+(?:[-_'’][\p{L}\p{N}]+)*/gu) ?? [];

/** A pattern as the text it looks for, cut where it offers a choice or a repeat. */
function patternText(pattern: string): string[] {
  const body = /^\/(.+)\/[dgimsuvy]*$/s.exec(pattern)?.[1] ?? pattern;
  return body
    .replace(/\\s[*+?]?/g, " ")
    .replace(/\\[bBdwWSD]/g, "|")
    .replace(/\(\?[:=!<]*/g, "|")
    .replace(/\\(.)/g, "$1")
    .split(/[|()[\]{}*+?^]+/);
}

function schemaStrings(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return [value];
  if (depth > 12 || typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([k, v]) => (k === "const" || k === "enum" || typeof v === "object" ? schemaStrings(v, depth + 1) : []));
}

/** The text of a case's checks. */
export function checkTexts(cases: readonly SuiteCase[]): string[] {
  return cases
    .flatMap((c) => c.assert)
    .flatMap((a) => {
      if (typeof a.value !== "string") return schemaStrings(a.value);
      return a.type === "regex" || a.type === "not-regex" ? patternText(a.value) : [a.value];
    });
}

/** Amounts with their unit, and codes. A single digit is neither. */
function exact(words: readonly string[]): string[] {
  return words.flatMap((w, i) => {
    if (/^[£$€]\d/.test(w) || /\d%$/.test(w)) return [w];
    const next = words[i + 1];
    if (/^\d+(?:[.,]\d+)*$/.test(w) && next !== undefined && UNIT.test(next)) return [`${w} ${next}`];
    return /\p{L}.*\d|\d.*\p{L}|^\d{3,}|_/u.test(w) ? [w] : [];
  });
}

const flat = (words: readonly string[]): string => ` ${words.join(" ")} `;

/** Amounts, codes and long phrases of the held-out checks that are in the candidate and nowhere in `seen`. */
export function unseenShared(candidate: string, heldout: readonly SuiteCase[], seen: readonly string[]): string[] {
  const inCandidate = flat(tokens(candidate));
  const shown = seen.map((s) => flat(tokens(s)));
  const shared = (piece: string) => inCandidate.includes(` ${piece} `) && !shown.some((s) => s.includes(` ${piece} `));
  const found = new Set<string>();
  const phrases = new Set<string>();
  for (const text of checkTexts(heldout)) {
    const words = tokens(text);
    for (const piece of exact(words)) if (shared(piece)) found.add(piece);
    let start = -1;
    let end = -1;
    const close = () => {
      if (start >= 0) phrases.add(words.slice(start, end).join(" "));
      start = -1;
    };
    for (let i = 0; i + MIN_PHRASE_WORDS <= words.length; i++) {
      if (!shared(words.slice(i, i + MIN_PHRASE_WORDS).join(" "))) continue;
      if (i > end) close();
      if (start < 0) start = i;
      end = i + MIN_PHRASE_WORDS;
    }
    close();
  }
  return [...found, ...phrases].slice(0, MAX_LISTED);
}
