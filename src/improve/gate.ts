// The gate: is the candidate really better on the held-out cases? A paired sign-flip test on per-case pass rates,
// at alpha divided by the number of looks ever taken at this held-out set.

import { appendFileSync, readFileSync } from "node:fs";
import { pairedBootstrap, signFlipTest } from "../stats/index.ts";
import { UsageError } from "../errors.ts";

export const LOOKS_FILE = "looks.jsonl";

export type Verdict = "keep" | "reject" | "not enough evidence";

/** Looks already taken at this held-out set. A line that cannot be read counts, so damage never lowers the bar. */
export function countLooks(path: string, heldoutSha: string): number {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw new UsageError(`cannot read the log of looks ${path}`);
  }
  return text.split("\n").filter((line) => {
    if (!line.trim()) return false;
    try {
      const r = JSON.parse(line) as { heldout?: unknown; event?: unknown };
      return r.heldout === heldoutSha && r.event === "look";
    } catch {
      return true;
    }
  }).length;
}

export function logLook(path: string, record: Record<string, unknown>): void {
  appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
}

/** How many cases must all move the same way before the sign-flip test can reach the threshold: p = 2^(1-m). */
export function casesNeeded(threshold: number): number {
  return Math.max(1, Math.ceil(1 - Math.log2(threshold) - 1e-9));
}

export interface CasePair {
  id: string;
  current: number;
  candidate: number;
}

export interface GateResult {
  verdict: Verdict;
  reason: string;
  cases: number;
  look: number;
  threshold: number;
  difference: number;
  interval: [number, number];
  p: number;
  /** The smallest mean difference in pass rate that could have passed: whole cases going from fail to pass. */
  smallestDetectable: number;
  /** Cases that always passed before and now always fail. */
  broken: string[];
}

export function judgePairs(pairs: readonly CasePair[], alpha: number, look: number): GateResult {
  const threshold = alpha / look;
  const diffs = pairs.map((p) => p.candidate - p.current);
  const test = signFlipTest(diffs, { iterations: 100_000 });
  const boot = pairedBootstrap(pairs.map((p) => p.current), pairs.map((p) => p.candidate));
  const broken = pairs.filter((p) => p.current === 1 && p.candidate === 0).map((p) => p.id);
  const difference = test.meanDiff;
  let verdict: Verdict;
  let reason: string;
  if (broken.length > 0) {
    verdict = "reject";
    reason = `${broken.length} case(s) that always passed now always fail`;
  } else if (difference <= 1e-9) {
    verdict = "reject";
    reason = "it is no better on the held-out cases";
  } else if (test.pTwoSided <= threshold) {
    verdict = "keep";
    reason = `better on the held-out cases (p ${test.pTwoSided.toPrecision(2)}, needed ${threshold.toPrecision(2)})`;
  } else {
    verdict = "not enough evidence";
    reason = `better on these cases, but p ${test.pTwoSided.toPrecision(2)} is above ${threshold.toPrecision(2)}, so it could be luck`;
  }
  return {
    verdict,
    reason,
    cases: pairs.length,
    look,
    threshold,
    difference,
    interval: [boot.lo, boot.hi],
    p: test.pTwoSided,
    smallestDetectable: Math.min(1, casesNeeded(threshold) / pairs.length),
    broken,
  };
}
