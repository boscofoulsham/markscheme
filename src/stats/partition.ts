// Agreement between two groupings (partitions) of the same items: pair counts and the adjusted Rand index.

/** One group label per item. Items with equal labels are in the same group. */
export type Partition = ReadonlyArray<string | number>;

/**
 * Pair counts of two partitions of the same n items, over all n(n - 1) / 2 unordered pairs of items:
 * - total: every pair;
 * - first: pairs that the first partition puts in one group;
 * - second: pairs that the second partition puts in one group;
 * - both: pairs that both partitions put in one group.
 */
export interface PairCounts {
  total: number;
  first: number;
  second: number;
  both: number;
}

function pairsOf(n: number): number {
  return n < 2 ? 0 : (n * (n - 1)) / 2;
}

function sizes(labels: Iterable<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return counts;
}

function sumPairs(counts: Map<string, number>): number {
  let sum = 0;
  for (const size of counts.values()) sum += pairsOf(size);
  return sum;
}

/** A key per item that is equal for equal labels and keeps the string 1 apart from the number 1. */
function keys(partition: Partition): string[] {
  return partition.map((label) => `${typeof label}:${label}`);
}

/**
 * Counts pairs from the contingency table of the two partitions: both = sum of C(n_ij, 2) over its cells,
 * first = sum of C(a_i, 2) over its row sums, second = sum of C(b_j, 2) over its column sums.
 * Throws a RangeError when the two partitions are not of the same length.
 */
export function pairCounts(first: Partition, second: Partition): PairCounts {
  if (first.length !== second.length) throw new RangeError(`the partitions must cover the same items, got ${first.length} and ${second.length} labels`);
  const a = keys(first);
  const b = keys(second);
  return {
    total: pairsOf(a.length),
    first: sumPairs(sizes(a)),
    second: sumPairs(sizes(b)),
    both: sumPairs(sizes(a.map((key, i) => JSON.stringify([key, b[i]])))),
  };
}

/**
 * Adjusted Rand index of Hubert and Arabie (1985): (index - expected) / (max - expected), with
 * index = both, expected = first * second / total (the index expected under random labelling with the same group
 * sizes) and max = (first + second) / 2. It is 1 for identical partitions (up to the names of the groups), close to 0
 * for unrelated ones, and can be negative. It is symmetric in its two arguments.
 *
 * Null when it is undefined (max = expected): fewer than two items, or both partitions put every item in its own
 * group, or both put all items in one group. Then the partitions are identical, but they hold no pairs that could
 * agree or disagree beyond chance. Throws a RangeError when the partitions are not of the same length.
 */
export function adjustedRandIndex(first: Partition, second: Partition): number | null {
  const c = pairCounts(first, second);
  // max = expected exactly when first = second and both are 0 or both are total; tested on the integer counts.
  if (c.total === 0 || (c.first === c.second && (c.first === 0 || c.first === c.total))) return null;
  const expected = (c.first * c.second) / c.total;
  return (c.both - expected) / ((c.first + c.second) / 2 - expected);
}
