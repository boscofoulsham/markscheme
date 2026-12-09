// Word n-gram helpers shared by near-duplicate removal and the diversity report. No dependencies.

/** Default shingle size for near-duplicate detection: word 3-grams. */
export const DEFAULT_SHINGLE_WORDS = 3;

/** Lower-cased words (letters and digits, with inner apostrophes kept), after Unicode NFKC normalisation. */
export function words(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+(?:['\u2019][\p{L}\p{N}]+)*/gu) ?? [];
}

/** Every run of n consecutive words, joined by a space. */
export function wordNgrams(tokens: readonly string[], n: number): string[] {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`n must be a whole number of 1 or more, got ${n}`);
  const out: string[] = [];
  for (let i = 0; i + n <= tokens.length; i++) out.push(tokens.slice(i, i + n).join(" "));
  return out;
}

/**
 * The set of word n-grams of a text. A text with fewer than n words (but at least one) gives one shingle of all
 * its words, so short texts can still match.
 */
export function shingles(text: string, n: number = DEFAULT_SHINGLE_WORDS): Set<string> {
  const tokens = words(text);
  if (tokens.length > 0 && tokens.length < n) return new Set([tokens.join(" ")]);
  return new Set(wordNgrams(tokens, n));
}

/** Jaccard similarity |A and B| / |A or B|. Two empty sets count as identical (1). */
export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const item of small) if (large.has(item)) shared++;
  return shared / (a.size + b.size - shared);
}

/** Default shingle size for texts with no words: character 3-grams. */
export const DEFAULT_SYMBOL_SHINGLE = 3;

/** The text with Unicode NFKC normalisation, lower-casing and all white space removed. */
export function symbolForm(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
}

/**
 * Character n-grams (by code point) of a text, for texts that have no words, such as "???" or an emoji. A text of
 * fewer than n characters, but at least one, gives one shingle of all of them. A blank text gives an empty set.
 */
export function symbolShingles(text: string, n: number = DEFAULT_SYMBOL_SHINGLE): Set<string> {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`n must be a whole number of 1 or more, got ${n}`);
  const chars = Array.from(symbolForm(text));
  if (chars.length > 0 && chars.length < n) return new Set([chars.join("")]);
  const out = new Set<string>();
  for (let i = 0; i + n <= chars.length; i++) out.add(chars.slice(i, i + n).join(""));
  return out;
}
