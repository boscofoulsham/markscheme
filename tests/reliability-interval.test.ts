import { describe, expect, it } from "vitest";
import { clusteredPassRate, passHatK, seededRng, wilson } from "../src/stats/index.ts";
import { caseReliability, passRateInterval, scoredSuite, suiteReliability } from "../src/reliability/index.ts";
import { reliabilityLines } from "../src/score.ts";
import type { AttemptResult, CaseResult } from "../src/types.ts";
import { baseRun } from "./report-helpers.ts";

/**
 * An attempt; passed null means no check ran. AttemptResult.passed is boolean in this tree's src/types.ts until the
 * lead widens it to boolean | null, hence the cast.
 */
function attempt(n: number, passed: boolean | null): AttemptResult {
  const a: AttemptResult = { attempt: n, output: "", exitCode: 0, durationMs: 10, score: passed === null ? null : passed ? 1 : 0, passed };
  return a as AttemptResult;
}

function caseWith(caseId: string, results: Array<boolean | null>): CaseResult {
  return { caseId, output: "", exitCode: 0, durationMs: 10, checks: [], attempts: results.map((p, i) => attempt(i + 1, p)) };
}

const times = <T,>(n: number, value: T): T[] => Array<T>(n).fill(value);

describe("clusteredPassRate", () => {
  it("matches a numpy case bootstrap (400000 resamples) to two decimals", () => {
    // numpy: passes [10,9,10,2,8,10,5,10,7,9] of 10 each; pooled 0.8; 2.5% and 97.5% quantiles 0.63 and 0.94.
    const clusters = [10, 9, 10, 2, 8, 10, 5, 10, 7, 9].map((passes) => ({ passes, n: 10 }));
    const r = clusteredPassRate(clusters, { iterations: 20000 });
    expect(r.p).toBe(0.8);
    expect(r.lo).toBeCloseTo(0.63, 2);
    expect(r.hi).toBeCloseTo(0.94, 2);
    expect(r.iterations).toBe(20000);
  });
  it("spans 0 to 1 for one all-pass and one all-fail case", () => {
    // Resamples give 0, 0.5 or 1 with chances 1/4, 1/2 and 1/4, so the 2.5% and 97.5% quantiles are 0 and 1.
    expect(clusteredPassRate([{ passes: 0, n: 5 }, { passes: 5, n: 5 }])).toMatchObject({ p: 0.5, lo: 0, hi: 1, iterations: 2000 });
  });
  it("weights cases by their attempt count, as the pooled rate does", () => {
    expect(clusteredPassRate([{ passes: 10, n: 10 }, { passes: 0, n: 5 }]).p).toBeCloseTo(10 / 15, 12);
  });
  it("has zero width when every case has the same rate", () => {
    expect(clusteredPassRate(times(4, { passes: 4, n: 5 }))).toMatchObject({ lo: 0.8, hi: 0.8 });
  });
  it("is reproducible for a seed", () => {
    const clusters = [{ passes: 1, n: 3 }, { passes: 3, n: 3 }, { passes: 2, n: 3 }];
    expect(clusteredPassRate(clusters, { rng: seededRng(5) })).toEqual(clusteredPassRate(clusters, { rng: seededRng(5) }));
  });
  it("rejects no clusters and bad counts", () => {
    expect(() => clusteredPassRate([])).toThrow(RangeError);
    expect(() => clusteredPassRate([{ passes: 1, n: 0 }])).toThrow(RangeError);
    expect(() => clusteredPassRate([{ passes: 4, n: 3 }])).toThrow(RangeError);
    expect(() => clusteredPassRate([{ passes: 1.5, n: 3 }])).toThrow(RangeError);
  });
});

describe("passRateInterval", () => {
  it("is never narrower than the Wilson interval on all attempts", () => {
    // Four cases that all pass every attempt: the case bootstrap is [1, 1]; Wilson on 20 of 20 is [0.839, 1].
    const cases = ["a", "b", "c", "d"].map((id) => caseWith(id, times(5, true)));
    expect(passRateInterval(cases)).toEqual({ lo: wilson(20, 20).lo, hi: 1, method: "case-bootstrap" });
  });
  it("is wider than Wilson when cases differ a lot", () => {
    const cases = [caseWith("a", times(10, true)), caseWith("b", times(10, false)), caseWith("c", times(10, true)), caseWith("d", times(10, true))];
    const pooled = wilson(30, 40);
    const r = passRateInterval(cases);
    expect(r?.lo).toBeLessThan(pooled.lo);
    expect(r?.hi).toBe(1);
  });
  it("is undefined without a scored attempt", () => {
    expect(passRateInterval([caseWith("a", times(3, null))])).toBeUndefined();
    expect(passRateInterval([])).toBeUndefined();
  });
});

describe("attempts where no check ran", () => {
  it("are left out of a case's counts and rates", () => {
    const r = caseReliability([attempt(1, true), attempt(2, null), attempt(3, false)]);
    expect(r).toMatchObject({ n: 2, passes: 1, passRate: 0.5, k: 2, passAtK: 1, passHatK: 0, skippedAttempts: 1 });
    expect(r.wilson).toEqual({ lo: wilson(1, 2).lo, hi: wilson(1, 2).hi });
  });
  it("leave a case with no scored attempt at n = 0", () => {
    expect(caseReliability(times(3, null).map((p, i) => attempt(i + 1, p)))).toMatchObject({ n: 0, passes: 0, passRate: 0, k: 0, passAtK: 0, passHatK: 0, wilson: { lo: 0, hi: 1 }, skippedAttempts: 3 });
  });
  it("leave a judge-only case without a judge out of the suite, so pass^3 is the deterministic case's", () => {
    // repeat 3: the deterministic case passed 3 of 3, the judge-only case had no check run in any attempt.
    const cases = [caseWith("deterministic", times(3, true)), caseWith("judge-only", times(3, null))];
    const s = suiteReliability(cases);
    expect(s).toMatchObject({ k: 3, cases: 1, passAtK: 1, passHatK: 1, passRate: 1, skippedAttempts: 3 });
    expect(scoredSuite(cases)).toEqual({ cases: [{ caseId: "deterministic", n: 3, passes: 3 }], skippedAttempts: 3, casesLeftOut: 1 });
    // Usage still counts all six attempts.
    expect(s?.usage.latencyMs).toBe(60);
    const lines = reliabilityLines(baseRun({ cases, reliability: s }));
    expect(lines[0]).toBe(
      "reliability: 3 attempts per case over 1 case; pass@3 100%, pass^3 100% (over 1 of 2 cases; the others ran once or have no scored attempt); pass rate 100% (95% interval 44% to 100%, resampling cases; rough: fewer than 10 cases); 3 attempts not scored (no check ran) and left out, so 1 case has no scored attempt",
    );
  });
  it("use the smallest scored count as k", () => {
    const s = suiteReliability([caseWith("a", [true, true, null, false]), caseWith("b", times(4, true))]);
    expect(s?.k).toBe(3);
    expect(s?.passHatK).toBeCloseTo((passHatK(3, 2, 3) + passHatK(4, 4, 3)) / 2, 12);
  });
  it("give no suite reliability when nothing was scored", () => {
    expect(suiteReliability([caseWith("a", times(2, null))])).toBeUndefined();
  });
});

describe("reliabilityLines with real cases", () => {
  it("says k is the smallest attempt count when cases ran different numbers of times", () => {
    const cases = [caseWith("a", times(5, true)), caseWith("b", [...times(8, true), false, false])];
    const s = suiteReliability(cases);
    const line = reliabilityLines(baseRun({ cases, reliability: s }))[0];
    expect(line).toContain("reliability: k = 5 (smallest attempt count over 2 cases, which ran 5 to 10 times); pass@5");
    expect(line).toContain("resampling cases; rough: fewer than 10 cases)");
  });
  it("computes the interval from the cases when an older results file does not store it", () => {
    const cases = [caseWith("a", times(5, true)), caseWith("b", [true, false, true, true, false])];
    const s = suiteReliability(cases);
    const stored = reliabilityLines(baseRun({ cases, reliability: s }));
    const older = { ...(s as NonNullable<typeof s>) };
    delete older.passRateInterval;
    expect(reliabilityLines(baseRun({ cases, reliability: older }))).toEqual(stored);
  });
});
