import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { caseOutcome, compareRuns, confidenceLevel, gate, MIN_CHANGED_CASES } from "../src/compare/analyse.ts";
import { cmdCompare } from "../src/compare/index.ts";
import { renderMarkdown } from "../src/compare/render.ts";
import type { CaseResult, CheckResult, RunResult } from "../src/types.ts";
import { baseRun, check } from "./report-helpers.ts";

const opts = { alpha: 0.05, iterations: 1000, seed: 1 };

function theCase(caseId: string, checks: Array<Partial<CheckResult>>, extra: Partial<CaseResult> = {}): CaseResult {
  return { caseId, output: "", exitCode: 0, durationMs: 1, checks: checks.map((c, i) => check({ id: `case:${caseId}/x#${i}`, ...c })), ...extra };
}

const pass = { status: "pass" as const, score: 1 };
const fail = { status: "fail" as const, score: 0 };

/** n cases with one check each: the first `regressed` go from pass to fail, the rest pass in both runs. */
function regressions(regressed: number, n: number): { base: RunResult; cand: RunResult } {
  const ids = Array.from({ length: n }, (_, i) => `c${i}`);
  const base = baseRun({ cases: ids.map((id) => theCase(id, [pass])) });
  const cand = baseRun({ cases: ids.map((id, i) => theCase(id, [i < regressed ? fail : pass])) });
  return { base, cand };
}

/** n cases scored `before` in the baseline; the first `moved` score `after` in the candidate. */
function scoreShift(before: number, after: number, moved: number, n: number): { base: RunResult; cand: RunResult } {
  const one = (score: number) => [{ status: "fail" as const, score }];
  const ids = Array.from({ length: n }, (_, i) => `c${i}`);
  return {
    base: baseRun({ cases: ids.map((id) => theCase(id, one(before))) }),
    cand: baseRun({ cases: ids.map((id, i) => theCase(id, one(i < moved ? after : before))) }),
  };
}

describe("compare verdict rule", () => {
  it("does not call one regressed case among twenty significant", () => {
    const { base, cand } = regressions(1, 20);
    const r = compareRuns(base, cand, opts);
    expect(r.verdict).toBe("no significant change");
    expect(r.verdictReason).toBe("only 1 case changed score, and at least 5 must change before a change can be called significant");
    // The bootstrap interval may still sit below zero; it is shown, not used.
    expect(r.signFlip.pTwoSided).toBe(1);
  });

  it("does not fail four of twenty regressed (exact p 0.125)", () => {
    const { base, cand } = regressions(4, 20);
    const r = compareRuns(base, cand, opts);
    expect(r.signFlip.pTwoSided).toBe(0.125);
    expect(r.mcnemar.pValue).toBe(0.125);
    expect(r.verdict).toBe("no significant change");
    expect(gate("significant", r).failed).toBe(false);
  });

  it("does not fail a run of three cases that each drop by 0.01", () => {
    const { base, cand } = scoreShift(0.5, 0.49, 3, 3);
    const r = compareRuns(base, cand, opts);
    expect(r.counts.worsened).toBe(3);
    expect(r.bootstrap.hi).toBeLessThan(0);
    expect(r.verdict).toBe("no significant change");
    expect(r.verdictReason).toContain("only 3 cases changed score");
  });

  it("applies the minimum of five changed cases even when alpha is large", () => {
    const four = regressions(4, 20);
    expect(compareRuns(four.base, four.cand, { ...opts, alpha: 0.5 }).verdict).toBe("no significant change");
    // Five of five down: exact p = 2 / 32 = 0.0625, significant at 0.1 but not at 0.05.
    const five = regressions(5, 20);
    expect(MIN_CHANGED_CASES).toBe(5);
    expect(compareRuns(five.base, five.cand, { ...opts, alpha: 0.1 }).verdict).toBe("regression");
    expect(compareRuns(five.base, five.cand, opts).verdict).toBe("no significant change");
  });

  it("calls six of six down a regression and six up an improvement (p 0.03125)", () => {
    const down = regressions(6, 20);
    const r = compareRuns(down.base, down.cand, opts);
    expect(r.verdict).toBe("regression");
    expect(r.verdictReason).toBe(
      "the paired sign-flip test on case scores gave p = 0.0313 (two-sided, 6 cases changed score), below alpha 0.05, with mean score difference -0.300",
    );
    const up = compareRuns(down.cand, down.base, opts);
    expect(up.verdict).toBe("improvement");
    expect(up.signFlip.pTwoSided).toBe(0.03125);
  });

  it("says when nothing changed or nothing has a score", () => {
    const same = regressions(0, 12);
    expect(compareRuns(same.base, same.cand, opts).verdictReason).toBe("no shared case changed score");
    const skipped = baseRun({ cases: [theCase("a", [{ status: "skipped", score: 0 }])] });
    const r = compareRuns(skipped, skipped, opts);
    expect(r.verdictReason).toBe("no shared case has a score in both runs, so there is nothing to test");
    expect(r.scoredPairs).toBe(0);
  });

  it("gives a reason with the p-value when the test is not significant", () => {
    // Seven down and one up among ten changed: exact p = 0.0703.
    const ids = Array.from({ length: 12 }, (_, i) => `c${i}`);
    const base = baseRun({ cases: ids.map((id, i) => theCase(id, [i === 7 ? fail : pass])) });
    const cand = baseRun({ cases: ids.map((id, i) => theCase(id, [i < 7 ? fail : pass])) });
    expect(compareRuns(base, cand, opts).verdictReason).toBe(
      "the paired sign-flip test on case scores gave p = 0.0703 (two-sided, 8 cases changed score), not below alpha 0.05",
    );
  });
});

describe("case scores", () => {
  it("weights check scores by check weight, as the run summary does", () => {
    const c = theCase("a", [
      { ...pass, weight: 3 },
      { ...fail, weight: 1 },
      { status: "error", score: 1, weight: 1 },
      { status: "skipped", score: 0, weight: 5 },
    ]);
    // (1 * 3 + 0 * 1 + 0 * 1) / 5 = 0.6; the skipped check is left out and the error scores 0.
    expect(caseOutcome(c).score).toBeCloseTo(0.6, 12);
  });
  it("treats weights of 0 or less as 0 and has no score when every weight is 0", () => {
    expect(caseOutcome(theCase("a", [{ ...pass, weight: 2 }, { ...fail, weight: -1 }])).score).toBe(1);
    expect(caseOutcome(theCase("a", [{ ...pass, weight: 0 }]))).toEqual({ score: null, passed: true, fromAttempts: false });
  });
  it("fails both gates when a case the baseline scored has only weight-0 checks in the candidate", () => {
    const ids = Array.from({ length: 12 }, (_, i) => `c${i}`);
    const base = baseRun({ cases: ids.map((id) => theCase(id, [pass])) });
    const cand = baseRun({ cases: ids.map((id, i) => theCase(id, [i < 6 ? { ...fail, weight: 0 } : pass])) });
    const r = compareRuns(base, cand, opts);
    expect(r.counts).toMatchObject({ unscored: 6, regressed: 0 });
    for (const policy of ["significant", "any"] as const) {
      expect(gate(policy, r).failed).toBe(true);
      expect(gate(policy, r).reason).toMatch(/^6 cases have a score in the baseline and none in the candidate .*; their checks have weight 0\)/);
      expect(gate(policy, r, { allowMissing: true }).failed).toBe(false);
    }
  });
  it("reads files without check weights as weight 1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-weights-"));
    const run = baseRun({ cases: [theCase("a", [pass, fail])] });
    const raw = JSON.parse(JSON.stringify(run)) as { cases: Array<{ checks: Array<Record<string, unknown>> }> };
    for (const k of raw.cases[0]?.checks ?? []) delete k.weight;
    const file = join(dir, "r.json");
    writeFileSync(file, JSON.stringify(raw));
    const out: string[] = [];
    const io = { stdout: (t: string) => out.push(t), stderr: () => undefined, env: {}, cwd: dir };
    expect(await cmdCompare([file, file, "--json"], io)).toBe(0);
    expect(JSON.parse(out.join("")).cases[0].baseline.score).toBe(0.5);
  });
  /** A case that ran `n` times and gave the same checks each time, tagged with their attempt as the runner does. */
  function repeatedSame(caseId: string, checks: Array<Partial<CheckResult>>, n: number): CaseResult {
    const tagged = Array.from({ length: n }, (_, i) => checks.map((c) => ({ ...c, details: { attempt: i + 1 } }))).flat();
    const passed = checks.every((c) => c.status === "pass");
    const attempts = Array.from({ length: n }, (_, i) => ({ attempt: i + 1, output: "", exitCode: 0, durationMs: 1, score: null, passed }));
    return theCase(caseId, tagged, { attempts });
  }
  it("scores a case that ran several times in one run only by check score in both runs", () => {
    const threeOfFour = [pass, pass, pass, fail];
    const base = baseRun({ cases: [theCase("a", threeOfFour), theCase("b", [pass])] });
    const cand = baseRun({ cases: [repeatedSame("a", threeOfFour, 3), theCase("b", [pass])] });
    const r = compareRuns(base, cand, opts);
    // Each attempt fails one check of four, so its pass rate is 0, but both runs have the check score 0.75.
    expect(r.cases[0]).toMatchObject({ change: "same", measure: "check score", repeatedInOneRun: true, baseline: { score: 0.75, passed: false }, candidate: { score: 0.75, passed: false } });
    expect(r.repeatedInOneRun).toEqual(["a"]);
    expect(r.warnings.join("\n")).not.toMatch(/measure/);
  });
  it("names the first ten cases that ran several times in one run only", () => {
    const ids = Array.from({ length: 12 }, (_, i) => `c${i}`);
    const base = baseRun({ cases: ids.map((id) => theCase(id, [pass])) });
    const cand = baseRun({ cases: ids.map((id) => repeatedSame(id, [pass], 2)) });
    const md = renderMarkdown(compareRuns(base, cand, opts), 12, 12);
    expect(md).toContain('12 cases ran several times in one run and once in the other ("c0", "c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9" and 2 more).');
  });
  it("leaves attempts where no check ran out of the attempt pass rate", () => {
    const attempts = [true, null, false, true].map((passed, i) => ({ attempt: i + 1, output: "", exitCode: 0, durationMs: 1, score: passed === null ? null : Number(passed), passed }));
    // AttemptResult.passed is boolean in this tree's types.ts until the lead widens it to boolean | null.
    const asAttempts = (list: typeof attempts) => list as unknown as NonNullable<CaseResult["attempts"]>;
    expect(caseOutcome(theCase("a", [pass], { attempts: asAttempts(attempts) }))).toEqual({ score: 2 / 3, passed: true, fromAttempts: true });
    const none = theCase("a", [pass], { attempts: asAttempts(attempts.slice(1, 2)) });
    expect(caseOutcome(none)).toEqual({ score: null, passed: false, fromAttempts: true });
  });
});

describe("unscored cases", () => {
  // Eight judge-only cases passed with a judge in the baseline and were skipped (no judge key) in the candidate.
  function judgeSkipped(): { base: RunResult; cand: RunResult } {
    const ids = Array.from({ length: 8 }, (_, i) => `judged-${i}`);
    const det = Array.from({ length: 4 }, (_, i) => theCase(`det-${i}`, [pass]));
    const base = baseRun({ cases: [...det, ...ids.map((id) => theCase(id, [{ ...pass, kind: "llm-rubric", judged: true }]))] });
    const cand = baseRun({
      cases: [...det, ...ids.map((id) => theCase(id, [{ kind: "llm-rubric", status: "skipped", score: 0, judged: true }]))],
      summary: { ...baseRun().summary, judgeSkipped: 8 },
    });
    return { base, cand };
  }

  it("are not a regression: they are kept out of McNemar, the sign-flip test and the bootstrap", () => {
    const { base, cand } = judgeSkipped();
    const r = compareRuns(base, cand, opts);
    expect(r.counts).toMatchObject({ unscored: 8, regressed: 0, same: 4 });
    expect(r.mcnemar).toMatchObject({ b: 0, c: 0, pValue: 1 });
    expect(r.scoredPairs).toBe(4);
    expect(r.signFlip.nonZero).toBe(0);
    expect(r.bootstrap.meanDiff).toBe(0);
    expect(r.verdict).toBe("no significant change");
    expect(r.warnings).toContain("8 cases were not scored in the candidate (all their checks were skipped); they are left out of every test");
  });

  // The baseline judged these cases, so a skipped judge in the candidate could hide a regression: the gate fails
  // (exit 1) unless --allow-skipped is given. See tests/compare-skipped-judged.test.ts for the full rule.
  it("are listed separately, and fail --fail-on-regression significant unless --allow-skipped is given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-unscored-"));
    const { base, cand } = judgeSkipped();
    const files = [["b.json", base], ["c.json", cand]].map(([name, run]) => {
      const file = join(dir, name as string);
      writeFileSync(file, JSON.stringify(run));
      return file;
    });
    const out: string[] = [];
    const io = { stdout: (t: string) => out.push(t), stderr: () => undefined, env: {}, cwd: dir };
    expect(await cmdCompare([...files, "--fail-on-regression", "significant"], io)).toBe(1);
    expect(await cmdCompare([...files, "--fail-on-regression", "significant", "--allow-skipped"], io)).toBe(0);
    const md = out.join("");
    expect(md).toContain("0 regressed, 0 fixed, 0 worsened, 0 improved, 4 unchanged, 8 unscored, 0 added, 0 removed.");
    expect(md).toContain("| judged-0 | no deterministic checks | no deterministic checks | unscored; judged checks skipped in the candidate, not compared |");
    expect(md).toContain("McNemar on pass or fail, for information (4 shared cases with a score in both runs)");
  });

  it("are counted on each side that has them", () => {
    const base = baseRun({ cases: [theCase("a", [{ status: "skipped", score: 0 }]), theCase("b", [pass])] });
    const cand = baseRun({ cases: [theCase("a", [{ status: "skipped", score: 0 }]), theCase("b", [{ status: "skipped", score: 0 }])] });
    expect(compareRuns(base, cand, opts).warnings).toEqual(expect.arrayContaining([
      "1 case was not scored in the baseline (all its checks were skipped); it is left out of every test",
      "2 cases were not scored in the candidate (all their checks were skipped); they are left out of every test",
    ]));
  });
});

describe("compare output", () => {
  it("formats the confidence level with up to one decimal", () => {
    expect(confidenceLevel(0.05)).toBe("95%");
    expect(confidenceLevel(0.025)).toBe("97.5%");
    expect(confidenceLevel(0.1)).toBe("90%");
    expect(confidenceLevel(0.5)).toBe("50%");
    expect(confidenceLevel(0.0001)).toBe("100%");
  });
  it("names the verdict test, labels the interval as a size and keeps McNemar for information", () => {
    const { base, cand } = regressions(6, 20);
    const md = renderMarkdown(compareRuns(base, cand, { ...opts, alpha: 0.025 }), 20, 20);
    expect(md).toContain(
      "- Verdict test, paired sign-flip test on case scores (20 cases with a score in both runs, 6 changed): mean difference -0.300 (candidate minus baseline), p = 0.0313 two-sided (one-sided 0.0156, in the direction of the change), exact over all 64 sign patterns.",
    );
    expect(md).toContain("- Size of the change: 97.5% bootstrap interval for the mean score difference");
    expect(md).toContain("- McNemar on pass or fail, for information (20 shared cases with a score in both runs): b = 6");
  });
  it("says Monte Carlo above 16 changed cases", () => {
    const { base, cand } = regressions(17, 20);
    expect(renderMarkdown(compareRuns(base, cand, opts), 20, 20)).toContain("Monte Carlo over 1000 random sign patterns");
  });
  it("says when there are no paired scores for the bootstrap", () => {
    const skipped = baseRun({ cases: [theCase("a", [{ status: "skipped", score: 0 }])] });
    const md = renderMarkdown(compareRuns(skipped, skipped, opts), 1, 1);
    expect(md).toContain("- Size of the change: no interval, because there are no paired scores for the bootstrap.");
    expect(md).toContain("not run, because no shared case has a score in both runs");
  });
  it("adds the sign-flip result to the JSON and accepts alpha up to 0.5 only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-verdict-"));
    const { base, cand } = regressions(6, 20);
    const files = ["b.json", "c.json"].map((name, i) => {
      const file = join(dir, name);
      writeFileSync(file, JSON.stringify(i === 0 ? base : cand));
      return file;
    });
    const out: string[] = [];
    const io = { stdout: (t: string) => out.push(t), stderr: () => undefined, env: {}, cwd: dir };
    expect(await cmdCompare([...files, "--json", "--alpha", "0.5"], io)).toBe(0);
    const json = JSON.parse(out.join(""));
    expect(json.schema).toBe("markscheme.compare/v1");
    expect(json.verdictTest).toBe("sign-flip");
    expect(json.signFlip).toMatchObject({ nonZero: 6, pTwoSided: 0.03125, pOneSided: 0.015625, method: "exact", patterns: 64, pairs: 20 });
    expect(json.bootstrap).toMatchObject({ pairs: 20, iterations: 5000 });
    await expect(cmdCompare([...files, "--alpha", "0.6"], io)).rejects.toThrow("--alpha must be a number above 0 and at most 0.5");
    await expect(cmdCompare([...files, "--alpha", "0"], io)).rejects.toThrow(/--alpha/);
  });
});
