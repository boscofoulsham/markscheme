// Near-duplicate removal by Jaccard similarity of word n-gram sets. Exact pairwise comparison, which is quick
// enough at the counts synth allows (at most a few hundred thousand pairs of short texts).

import { DEFAULT_SHINGLE_WORDS, jaccard, shingles, symbolForm, symbolShingles, words } from "./similarity.ts";

export interface DedupeItem {
  id: string;
  text: string;
}

export interface Removal {
  id: string;
  /** The kept item it is most similar to. */
  similarTo: string;
  similarity: number;
  /** "same words": identical after lower-casing and dropping punctuation; otherwise "near-duplicate". */
  reason: "same words" | "near-duplicate";
}

export interface DedupeResult {
  kept: string[];
  removed: Removal[];
}

/** The comparison form of a text: its word shingles, or character shingles when it has no words. */
function signature(text: string, n: number): { set: Set<string>; normal: string } {
  const tokens = words(text);
  if (tokens.length > 0) return { set: shingles(text, n), normal: tokens.join(" ") };
  return { set: symbolShingles(text), normal: symbolForm(text) };
}

/** Jaccard similarity, except that two empty sets (blank texts) are identical only when their cleaned texts are equal. */
function similarityOf(a: { set: Set<string>; normal: string }, b: { set: Set<string>; normal: string }): number {
  if (a.set.size === 0 && b.set.size === 0) return a.normal === b.normal ? 1 : 0;
  return jaccard(a.set, b.set);
}

/**
 * Walks the items in order and keeps each one unless its similarity to an item already kept is at least
 * `threshold` (0 < threshold <= 1). A text with no words is compared by its character 3-grams instead, so "???" and
 * "\u{1F389}" are different inputs. A removed item names the kept item it is most similar to (the first on a tie).
 */
export function removeNearDuplicates(items: readonly DedupeItem[], threshold: number, n: number = DEFAULT_SHINGLE_WORDS): DedupeResult {
  if (!(threshold > 0 && threshold <= 1)) throw new RangeError(`threshold must be above 0 and at most 1, got ${threshold}`);
  const kept: Array<{ id: string; set: Set<string>; normal: string }> = [];
  const removed: Removal[] = [];
  for (const item of items) {
    const { set, normal } = signature(item.text, n);
    let best: { id: string; similarity: number; normal: string } | undefined;
    for (const k of kept) {
      const similarity = similarityOf({ set, normal }, k);
      if (best === undefined || similarity > best.similarity) best = { id: k.id, similarity, normal: k.normal };
    }
    if (best !== undefined && best.similarity >= threshold) {
      removed.push({ id: item.id, similarTo: best.id, similarity: best.similarity, reason: best.normal === normal ? "same words" : "near-duplicate" });
    } else {
      kept.push({ id: item.id, set, normal });
    }
  }
  return { kept: kept.map((k) => k.id), removed };
}
