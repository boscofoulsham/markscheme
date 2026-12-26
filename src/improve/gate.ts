// The gate: is the candidate really better on the held-out cases? The checks carry the guarantee: a paired sign-flip
// test on per-case pass rates, where look k at a held-out set is tested at alpha / (k (k + 1)), and those sum to
// alpha over any number of looks. The blind judge must agree at a plain alpha. A refusal is judged on its own: each
// answer is asked about alone, since preference is noisy between two sound refusals and can miss a broken one.

import { appendFileSync, readFileSync } from "node:fs";
import { pairedBootstrap, signFlipTest } from "../stats/index.ts";
import { UsageError } from "../errors.ts";
import type { JudgeResult } from "./judge.ts";

export const LOOKS_FILE = "looks.jsonl";

export type Verdict = "keep" | "reject" | "not enough evidence";

/**
 * Looks already taken at this held-out set, or at any of its cases, so that adding cases does not start the count
 * again. A line that cannot be read counts, so damage never lowers the bar.
 */
export function countLooks(path: string, heldoutSha: string, cases: readonly string[] = []): number {
  const mine = new Set(cases);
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
      const r = JSON.parse(line) as { heldout?: unknown; event?: unknown; cases?: unknown };
      return r.event === "look" && (r.heldout === heldoutSha || (Array.isArray(r.cases) && r.cases.some((c) => mine.has(c as string))));
    } catch {
      return true;
    }
  }).length;
}

export function logLook(path: string, record: Record<string, unknown>): void {
  appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
}

export const thresholdFor = (alpha: number, look: number): number => alpha / (look * (look + 1));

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
  /** The fewest cases that must differ between the versions for the test to be able to pass at all. */
  needed: number;
  /** Cases that always passed before and now always fail. */
  broken: string[];
}

export function judgePairs(pairs: readonly CasePair[], alpha: number, look: number): GateResult {
  const threshold = thresholdFor(alpha, look);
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
    needed: casesNeeded(threshold),
    broken,
  };
}

export interface Combined {
  verdict: Verdict;
  reason: string;
  /** Set when exactly one of the two held-out tests passed. */
  disagree: boolean;
}

/** Keep only when the checks and the blind judge both pass it. A judge that did not run is never a pass. */
export function combine(checks: GateResult, judge: { status: "ok"; wins: number; losses: number; ties: number; p: number; prefers: string } | { status: "skipped"; reason: string }, alpha: number): Combined {
  if (judge.status === "skipped") {
    return { verdict: checks.verdict === "reject" ? "reject" : "not enough evidence", reason: `missing the blind judge (${judge.reason}). Checks: ${checks.reason}`, disagree: false };
  }
  const byChecks = checks.verdict === "keep";
  const significant = judge.p <= alpha;
  const byJudge = judge.prefers === "candidate" && significant;
  const count = `${judge.wins} for the candidate, ${judge.losses} for the current version, ${judge.ties} tied, p ${judge.p.toPrecision(2)}`;
  if (byChecks && byJudge) return { verdict: "keep", reason: `both held-out tests pass it. Checks: ${checks.reason}. Blind judge: ${count}`, disagree: false };
  if (byChecks !== byJudge) {
    const why = byChecks ? `the checks pass it but the blind judge does not prefer it clearly enough (${count}, needed ${alpha})` : `the blind judge prefers it (${count}) but the checks do not pass it: ${checks.reason}`;
    return { verdict: "not enough evidence", reason: `the two held-out tests disagree: ${why}`, disagree: true };
  }
  const worse = checks.verdict === "reject" || (judge.prefers === "current" && significant);
  return { verdict: worse ? "reject" : "not enough evidence", reason: `neither held-out test passes it. Checks: ${checks.reason}. Blind judge: ${count}`, disagree: false };
}

export interface HeldoutVerdict extends Combined {
  checks: GateResult;
  /** Ids of cases that got worse, of refusals where a new answer failed without blocking, and of cases not fully judged. */
  worse: string[];
  failed: string[];
  unjudged: string[];
}

const mostFail = (v: { failed: number; asked: number }): boolean => v.failed * 2 > v.asked;

/**
 * Both tests and the rule for refusals. A refusal blocks a keep when its check rate drops, when the new version fails
 * what a good answer must do in most tries and the old one does not, or when one of those answers went unjudged.
 * Which answer the judge prefers on a refusal counts in its sign test and blocks nothing by itself.
 */
export function heldoutVerdict(pairs: readonly CasePair[], kinds: Readonly<Record<string, string>>, judge: JudgeResult, alpha: number, look: number, checks: GateResult = judgePairs(pairs, alpha, look)): HeldoutVerdict {
  let result = combine(checks, judge, alpha);
  const worse: string[] = [];
  const failed: string[] = [];
  const unjudged: string[] = [];
  const blocking: string[] = [];
  const unsure: string[] = [];
  for (const pair of pairs) {
    const judged = judge.status === "ok" ? judge.cases.find((k) => k.id === pair.id) : undefined;
    const dropped = pair.candidate < pair.current;
    if (judged?.unjudged || judged?.alone?.unjudged) unjudged.push(pair.id);
    if (kinds[pair.id] !== "refuse") {
      if (dropped || judged?.preference === "current") worse.push(pair.id);
      continue;
    }
    const alone = judged?.alone;
    if (judged && (!alone || alone.unjudged)) unsure.push(pair.id);
    if (dropped || (alone && !alone.unjudged && mostFail(alone.candidate) && !mostFail(alone.current))) {
      worse.push(pair.id);
      blocking.push(pair.id);
    } else if (alone && alone.candidate.failed > 0) failed.push(pair.id);
  }
  if (result.verdict === "keep" && unsure.length > 0) {
    result = { ...result, verdict: "not enough evidence", reason: `a held-out refuse case was not fully judged (${unsure.join(", ")}), which blocks a keep. ${result.reason}` };
  }
  if (blocking.length > 0) {
    result = { ...result, verdict: "reject", reason: `a held-out refuse case got worse (${blocking.join(", ")}), which blocks a keep. ${result.reason}` };
  }
  return { ...result, checks, worse, failed, unjudged };
}
