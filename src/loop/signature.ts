// Are two failures the same kind of problem? A deterministic guess, used only when nobody named the kind.
//
// Numbers, paths, hashes and quoted text are blanked, common review wording is dropped, and what is left is compared
// as a set of words. What this misses, so that nobody trusts it further than it goes:
// - the same cause described in other words ("crashes on an empty file" and "zero-length input throws") is missed;
// - two different problems that share their nouns can be taken for one;
// - a failure made only of common words and placeholders matches only an identical one;
// - word endings are trimmed crudely and only English wording is dropped.
// The errors lean towards "different", because a wrong "same" interrupts a healthy loop. A reviewer who sets `kind`
// avoids all of it.

import type { Failure } from "./types.ts";

export const MAX_FAILURE_TEXT = 2000;
const MAX_WORDS = 60;

const COMMON = new Set(
  (
    "a an the is are was were be been being has have had do does did it its this that these those there of on in at to " +
    "for from by with and or but not no if when then than after before while so as up out into over under again still also " +
    "now only just can cannot will would should must may might all any some one two each every other another same new " +
    "fail fails failed failing failure error errors expected expect got actual test tests testing claim claims bug issue " +
    "problem wrong broken missing instead review round found pass passes passed passing work works working"
  ).split(" "),
);
// "missing" is deliberately common: nearly every second finding says it, and it says nothing about the cause.

const PLACEHOLDERS = new Set(["<n>", "<path>", "<hash>", "<str>"]);
const FILE_ENDING = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|c|h|cpp|cs|php|sh|json|ya?ml|toml|md|html|css|sql|txt|lock)$/;

function classify(token: string): string {
  const bare = token.replace(/^[([{<]+/, "").replace(/(?::\d+)*[)\]}>.,;:!?]*$/, "");
  if (!bare) return "";
  if (bare === "str_q") return "<str>";
  if (bare.includes("/") || bare.includes("\\") || FILE_ENDING.test(bare)) return "<path>";
  if (bare.length >= 7 && /^[0-9a-f-]+$/.test(bare) && /\d/.test(bare) && /[a-f]/.test(bare)) return "<hash>";
  if (/^v?\d+(?:[.,:-]\d+)*(?:%|s|ms|kb|mb)?$/.test(bare)) return "<n>";
  return bare.replace(/\d+/g, "<n>").replace(/^[^a-z0-9<_]+|[^a-z0-9>_]+$/g, "");
}

function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && (word.endsWith("ed") || word.endsWith("es"))) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

export interface Signature {
  kind: string | undefined;
  raw: string;
  normal: string;
  words: Set<string>;
}

export function signature(failure: Failure): Signature {
  const raw = failure.text.slice(0, MAX_FAILURE_TEXT).toLowerCase().replace(/\s+/g, " ").trim();
  // Quoted runs are bounded so that a page of stray quote marks costs nothing. An apostrophe inside a word is not a quote.
  const unquoted = raw.replace(/"[^"]{0,200}"|`[^`]{0,200}`|(?<![a-z0-9])'[^']{0,200}'(?![a-z0-9])/g, " str_q ");
  const tokens = unquoted.split(" ").map(classify).filter(Boolean);
  const words = new Set(tokens.filter((t) => !PLACEHOLDERS.has(t) && !COMMON.has(t) && t.length > 1).map(stem).slice(0, MAX_WORDS));
  const kind = failure.kind?.trim().toLowerCase() || undefined;
  return { kind, raw, normal: tokens.filter((t) => !["a", "an", "the", "all"].includes(t)).join(" "), words };
}

export function similar(a: Signature, b: Signature, threshold = 0.5): boolean {
  if (a.kind && b.kind) return a.kind === b.kind;
  if (a.raw === b.raw) return true;
  // With no telling words, blanking the path or string would make every such failure alike.
  if (a.words.size === 0 || b.words.size === 0) return a.normal === b.normal && !/<(?:path|str|hash)>/.test(a.normal);
  let shared = 0;
  for (const word of a.words) if (b.words.has(word)) shared++;
  const union = a.words.size + b.words.size - shared;
  if (shared === union) return true;
  return shared >= 2 && shared / union >= threshold;
}

export function sameKind(a: Failure, b: Failure, threshold?: number): boolean {
  return similar(signature(a), signature(b), threshold);
}
