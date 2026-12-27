// The stop-hook cases, split by repo: no repo is in both splits.

import { seededRng } from "../../src/stats/rng.ts";
import type { Split, StopCase } from "./lib.ts";
import { dev } from "./repos/dev.ts";
import { heldout } from "./repos/heldout.ts";

export const CASES: StopCase[] = [...dev, ...heldout];

/** The cases of one split, in a fixed shuffled order so that a partial run is not all one kind. */
export function casesFor(split: Split): StopCase[] {
  const rng = seededRng(7);
  const out = CASES.filter((c) => c.split === split);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}
