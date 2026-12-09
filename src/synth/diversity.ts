// Diversity of a set of generated inputs: how different the inputs are from each other.

import { jaccard, wordNgrams, words } from "./similarity.ts";

export interface DiversityReport {
  inputs: number;
  /** Mean over all pairs of 1 - Jaccard similarity of the two inputs' word sets. Null with fewer than 2 inputs. */
  meanPairwiseDistance: number | null;
  /** Distinct word unigrams / all word unigrams over the inputs (distinct-1, Li et al. 2016). Null with no words. */
  distinct1: number | null;
  /** Distinct word bigrams / all word bigrams (distinct-2). Null with no bigrams. */
  distinct2: number | null;
  /** Mean number of words per input. Null with no inputs. */
  meanWords: number | null;
}

/** Distinct n-grams / total n-grams across texts; null when the texts have no n-grams. */
export function distinctNgramRatio(tokenLists: readonly string[][], n: number): number | null {
  const all = tokenLists.flatMap((tokens) => wordNgrams(tokens, n));
  return all.length === 0 ? null : new Set(all).size / all.length;
}

/** Mean of 1 - Jaccard over all unordered pairs of word sets; null with fewer than 2 sets. */
export function meanPairwiseDistance(sets: readonly ReadonlySet<string>[]): number | null {
  if (sets.length < 2) return null;
  let total = 0;
  let pairs = 0;
  for (let a = 0; a < sets.length; a++) {
    for (let b = a + 1; b < sets.length; b++) {
      total += 1 - jaccard(sets[a] as ReadonlySet<string>, sets[b] as ReadonlySet<string>);
      pairs++;
    }
  }
  return total / pairs;
}

export function diversityOf(texts: readonly string[]): DiversityReport {
  const tokenLists = texts.map(words);
  return {
    inputs: texts.length,
    meanPairwiseDistance: meanPairwiseDistance(tokenLists.map((tokens) => new Set(tokens))),
    distinct1: distinctNgramRatio(tokenLists, 1),
    distinct2: distinctNgramRatio(tokenLists, 2),
    meanWords: texts.length === 0 ? null : tokenLists.reduce((n, t) => n + t.length, 0) / texts.length,
  };
}
