// The wording of the checks. The proposer is never shown it, and a candidate that arrives at it anyway, without
// the old target or a dev case having it, is teaching to the test.

import type { SuiteCase } from "../types.ts";
import { normalise } from "./failures.ts";

const MIN_WORDING = 4;
const MIN_LITERAL = 5;
const MIN_SENTENCE = 25;
export const WITHHELD = "[withheld]";

/** The text a pattern looks for: its runs of plain words. */
function literals(pattern: string): string[] {
  const body = /^\/(.+)\/[dgimsuvy]*$/s.exec(pattern)?.[1] ?? pattern;
  // Amounts are short, and are looked for first with the pattern's spacing and escaped dots read plainly.
  const amounts = body.replace(/\\s[*+?]?/g, " ").replace(/\\([.$])/g, "$1").match(/[£$€] ?\d+(?:[.,]\d+)?/g) ?? [];
  const words = body
    .replace(/\\./g, "|")
    .replace(/\[[^\]]*\]|\{[\d,]*\}|\(\?[:=!<]*/g, "|")
    .split(/[^\p{L}\p{N} '-]+/u)
    .map((s) => s.trim())
    .filter((s) => s.length >= MIN_LITERAL);
  return [...amounts, ...words];
}

function schemaStrings(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return [value];
  if (depth > 12 || typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([k, v]) => (k === "const" || k === "enum" || typeof v === "object" ? schemaStrings(v, depth + 1) : []));
}

/** Every phrase the checks of these cases look for or are written in, longest first. */
export function checkWordings(cases: readonly SuiteCase[]): string[] {
  const out = new Set<string>();
  for (const a of cases.flatMap((c) => c.assert)) {
    const v = a.value;
    if (a.type === "json-schema" || (a.type === "equals" && typeof v !== "string")) for (const s of schemaStrings(v)) out.add(s);
    if (typeof v !== "string") continue;
    out.add(v);
    if (a.type === "regex" || a.type === "not-regex") for (const s of literals(v)) out.add(s);
    if (a.type === "llm-rubric") for (const s of v.split(/(?<=[.!?;:])\s+|\n+/)) if (s.length >= MIN_SENTENCE) out.add(s);
  }
  return [...out].filter((s) => normalise(s).length >= MIN_WORDING || AMOUNT.test(s)).sort((a, b) => b.length - a.length);
}

const holds = (text: string, phrase: string): boolean => ` ${normalise(text)} `.includes(` ${normalise(phrase)} `);
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Removes from a plain-words note any check wording that the proposer could not already see in `seen`. */
export function redactWording(note: string, wordings: readonly string[], seen: readonly string[]): string {
  let out = note;
  for (const phrase of wordings) {
    if (seen.some((s) => holds(s, phrase))) continue;
    out = out.replaceAll(phrase, WITHHELD);
    const words = normalise(phrase).split(" ").map(escapeRegExp);
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${words.join("[^\\p{L}\\p{N}]+")}(?![\\p{L}\\p{N}])`, "giu"), WITHHELD);
  }
  return out;
}

const MIN_PHRASE_WORDS = 4;
const AMOUNT = /[£$€] ?\d|\d ?(?:%|\p{L}{1,10}\b)/u;
const CODE = /\p{L}\d|\d\p{L}|\d{3,}|[\p{L}\d]_[\p{L}\d]|\p{Lu}{2,}-[\p{Lu}\d]/u;

/** Which rule a piece of check wording falls under, or null when it is ordinary wording anyone might use. */
export function wordingRule(w: string): "phrase" | "literal" | null {
  if (AMOUNT.test(w) || CODE.test(w)) return "literal";
  return normalise(w).split(" ").length >= MIN_PHRASE_WORDS ? "phrase" : null;
}

/** Check wording in the candidate that neither the old target nor any dev input had. */
export function teachesToTheTest(before: string, after: string, devInputs: readonly string[], wordings: readonly string[]): string[] {
  return wordings.filter((w) => wordingRule(w) !== null && holds(after, w) && !holds(before, w) && !devInputs.some((i) => holds(i, w)));
}
