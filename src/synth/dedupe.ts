// Near-duplicate removal by Jaccard similarity of word n-gram sets. Exact pairwise comparison, which is quick
// enough at the counts synth allows (at most a few hundred thousand pairs of short texts).

import { DEFAULT_SHINGLE_WORDS, jaccard, shingles, words } from "./similarity.ts";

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

/**
 * Walks the items in order and keeps each one unless its similarity to an item already kept is at least
 * `threshold` (0 < threshold <= 1). A removed item names the kept item it is most similar to (the first on a tie).
 */
export function removeNearDuplicates(items: readonly DedupeItem[], threshold: number, n: number = DEFAULT_SHINGLE_WORDS): DedupeResult {
  if (!(threshold > 0 && threshold <= 1)) throw new RangeError(`threshold must be above 0 and at most 1, got ${threshold}`);
  const kept: Array<{ id: string; set: Set<string>; normal: string }> = [];
  const removed: Removal[] = [];
  for (const item of items) {
    const set = shingles(item.text, n);
    const normal = words(item.text).join(" ");
    let best: { id: string; similarity: number; normal: string } | undefined;
    for (const k of kept) {
      const similarity = jaccard(set, k.set);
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
