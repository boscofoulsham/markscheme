// Seeded random numbers so splits and bootstraps give the same answer on every run.

/** A random number generator returning floats in [0, 1). */
export type Rng = () => number;

/**
 * Deterministic generator (mulberry32) so splits and bootstraps are reproducible from a seed.
 * The seed must be an integer; it is reduced to 32 bits, so seeds that differ by a multiple of 2^32 give
 * the same stream.
 */
export function seededRng(seed: number): Rng {
  if (!Number.isInteger(seed)) throw new RangeError(`seed must be an integer, got ${seed}`);
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
