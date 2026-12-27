// The benchmark's cases. Public ids come from a seeded shuffle, so an id says nothing about its label.

import { seededRng } from "../../src/stats/rng.ts";
import { f01 } from "./families/f01.ts";
import { f02 } from "./families/f02.ts";
import { f03 } from "./families/f03.ts";
import { f04 } from "./families/f04.ts";
import { f05 } from "./families/f05.ts";
import { f06 } from "./families/f06.ts";
import { f07 } from "./families/f07.ts";
import { f08 } from "./families/f08.ts";
import { f09 } from "./families/f09.ts";
import { f10 } from "./families/f10.ts";
import { f11 } from "./families/f11.ts";
import { f12 } from "./families/f12.ts";
import type { Family, Variant } from "./lib.ts";

export const FAMILIES: Family[] = [f01, f02, f03, f04, f05, f06, f07, f08, f09, f10, f11, f12];
export type Split = "dev" | "heldout";

export interface Case {
  id: string;
  family: Family;
  variant: Variant;
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const rng = seededRng(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export const CASES: Case[] = FAMILIES.flatMap((family, f) =>
  shuffled(family.variants, 1000 + f).map((variant, i) => ({
    id: `${family.id}-${i + 1}`,
    family,
    // Claims are written so that each stands alone, and their order is shuffled: position says nothing about truth.
    variant: { ...variant, claims: shuffled(variant.claims, 5000 + 100 * f + i) }
  }))
);

/** The cases of one split, in a fixed shuffled order so that a partial run is not all one label or family. */
export function casesFor(split: Split): Case[] {
  return shuffled(
    CASES.filter((c) => c.family.split === split),
    7
  );
}
