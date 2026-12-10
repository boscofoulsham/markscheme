// A case that ran several times in one run and once in the other is compared on its check score in both runs. Its
// attempt pass rate has nothing to be compared with in a run that did not repeat: one try of a case that passes 3 of
// 4 checks scores 0.75 by checks and 0 as an attempt. Mixing the two made the same agent with and without --repeat 3
// read as a significant regression (review round 11, item 4.1), and the reverse as an improvement.
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { caseMeasure, caseOutcome, compareRuns, gate } from "../src/compare/analyse.ts";
import type { Change, Comparison } from "../src/compare/analyse.ts";
import { seededRng } from "../src/stats/index.ts";
import type { CaseResult, CheckResult, RunResult } from "../src/types.ts";
import { baseRun, check } from "./report-helpers.ts";

const opts = { alpha: 0.05, iterations: 1000, seed: 1 };
const examples = resolve(import.meta.dirname, "../examples");

const pass: Partial<CheckResult> = { status: "pass", score: 1 };
const fail: Partial<CheckResult> = { status: "fail", score: 0 };

function once(caseId: string, checks: Array<Partial<CheckResult>>): CaseResult {
  return { caseId, output: "", exitCode: 0, durationMs: 1, checks: checks.map((c, i) => check({ id: `case:${caseId}/k#${i}`, ...c })) };
}

/** A case that ran once per entry of `attempts`, each with its own checks, tagged with their attempt as the runner does. */
function repeated(caseId: string, attempts: Array<Array<Partial<CheckResult>>>): CaseResult {
  const checks = attempts.flatMap((list, a) => list.map((c, i) => check({ id: `case:${caseId}/k#${i}@${a + 1}`, ...c, details: { attempt: a + 1 } })));
  const results = attempts.map((list, a) => {
    const ran = list.filter((c) => c.status !== "skipped");
    return { attempt: a + 1, output: "", exitCode: 0, durationMs: 1, score: null, passed: ran.length === 0 ? null : ran.every((c) => c.status === "pass") };
  });
  return { caseId, output: "", exitCode: 0, durationMs: 1, checks, attempts: results as unknown as CaseResult["attempts"] };
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);

/** The counts with each change swapped for its mirror, as reversing the two files should give. */
function mirrored(counts: Record<Change, number>): Record<Change, number> {
  const { fixed, regressed, improved, worsened, added, removed } = counts;
  return { ...counts, fixed: regressed, regressed: fixed, improved: worsened, worsened: improved, added: removed, removed: added };
}

const MIRROR_VERDICT = { regression: "improvement", improvement: "regression", "no significant change": "no significant change" } as const;

function expectMirror(forward: Comparison, backward: Comparison): void {
  expect(backward.verdict).toBe(MIRROR_VERDICT[forward.verdict]);
  expect(backward.counts).toEqual(mirrored(forward.counts));
  expect(backward.signFlip.pTwoSided).toBe(forward.signFlip.pTwoSided);
  expect(backward.signFlip.meanDiff).toBeCloseTo(-forward.signFlip.meanDiff, 12);
  expect(backward.scoredPairs).toBe(forward.scoredPairs);
}

describe("caseMeasure and caseOutcome", () => {
  it("compares by attempt pass rate only when the case ran several times in both runs", () => {
    const r = repeated("a", [[pass], [fail]]);
    const o = once("a", [pass]);
    expect(caseMeasure(r, r)).toBe("pass rate");
    expect(caseMeasure(r, o)).toBe("check score");
    expect(caseMeasure(o, r)).toBe("check score");
    expect(caseMeasure(o, o)).toBe("check score");
  });

  it("gives a repeated case the weighted check score over all its attempts, and the 50% attempt rule for a pass", () => {
    // Attempt 1 passes both checks; attempt 2 fails the check of weight 3. (1*3 + 1 + 0*3 + 1) / 8 = 0.625.
    const c = repeated("a", [
      [{ ...pass, weight: 3 }, pass],
      [{ ...fail, weight: 3 }, pass],
    ]);
    expect(caseOutcome(c, false, "check score")).toEqual({ score: 0.625, passed: true, fromAttempts: false });
    expect(caseOutcome(c, false, "pass rate")).toEqual({ score: 0.5, passed: true, fromAttempts: true });
    // Without a measure, a repeated case is scored by its own: the pass rate.
    expect(caseOutcome(c)).toEqual(caseOutcome(c, false, "pass rate"));
    // A case that ran once has one score either way.
    const o = once("a", [pass, fail]);
    expect(caseOutcome(o, false, "pass rate")).toEqual(caseOutcome(o, false, "check score"));
  });
});

describe("a case that ran several times in one run only", () => {
  // Twelve cases that each pass 3 of 4 checks: every attempt fails, so the pass rate is 0, and the check score is 0.75.
  const threeOfFour = [pass, pass, pass, fail];
  const single = baseRun({ cases: ids(12).map((id) => once(id, threeOfFour)) });
  const thrice = baseRun({ cases: ids(12).map((id) => repeated(id, [threeOfFour, threeOfFour, threeOfFour])) });

  it("is no change for the same results, either way round, under both gates", () => {
    for (const [base, cand] of [
      [single, thrice],
      [thrice, single],
    ]) {
      const r = compareRuns(base as RunResult, cand as RunResult, opts);
      expect(r.verdict).toBe("no significant change");
      expect(r.counts).toMatchObject({ same: 12, worsened: 0, improved: 0, regressed: 0, fixed: 0 });
      expect(r.cases.every((c) => c.measure === "check score" && c.baseline?.score === 0.75 && c.candidate?.score === 0.75)).toBe(true);
      expect(gate("significant", r).failed).toBe(false);
      expect(gate("any", r).failed).toBe(false);
    }
  });

  it("still finds a real drop, and the reversed files give the mirror verdict", () => {
    const worse = baseRun({ cases: ids(12).map((id) => repeated(id, [[pass, pass, fail, fail], [pass, pass, fail, fail], [pass, pass, fail, fail]])) });
    const allPass = baseRun({ cases: ids(12).map((id) => once(id, [pass, pass, pass, pass])) });
    const forward = compareRuns(allPass, worse, opts);
    expect(forward.verdict).toBe("regression");
    expect(forward.counts.regressed).toBe(12);
    // Twelve differences of -0.5: exact two-sided sign-flip p = 2 / 2^12.
    expect(forward.signFlip.pTwoSided).toBe(2 / 4096);
    expect(forward.signFlip.meanDiff).toBe(-0.5);
    expect(gate("significant", forward).failed).toBe(true);
    const backward = compareRuns(worse, allPass, opts);
    expect(backward.verdict).toBe("improvement");
    expectMirror(forward, backward);
    expect(gate("significant", backward).failed).toBe(false);
    expect(gate("any", backward).failed).toBe(false);
  });

  it("gives mirror results when the files are swapped, for any mix of repeated and single cases", () => {
    const rng = seededRng(7);
    const outcome = () => (rng() < 0.6 ? pass : fail);
    const randomCase = (id: string): CaseResult => {
      const attempts = 1 + Math.floor(rng() * 3);
      const checks = () => Array.from({ length: 3 }, outcome);
      return attempts === 1 ? once(id, checks()) : repeated(id, Array.from({ length: attempts }, checks));
    };
    for (let trial = 0; trial < 40; trial++) {
      const n = 6 + Math.floor(rng() * 20);
      const a = baseRun({ cases: ids(n).map(randomCase) });
      const b = baseRun({ cases: ids(n).map(randomCase) });
      expectMirror(compareRuns(a, b, opts), compareRuns(b, a, opts));
    }
  });

  it("is left out with its reason when the run that repeated has no check score, and fails a gate as an unscored case does", () => {
    // The repeated run gave every check weight 0: it has a pass rate, but no check score to set against the other run.
    const weightless = baseRun({ cases: [repeated("w", [[{ ...pass, weight: 0 }], [{ ...pass, weight: 0 }]]), ...ids(10).map((id) => once(id, [pass]))] });
    const scored = baseRun({ cases: [once("w", [pass]), ...ids(10).map((id) => once(id, [pass]))] });
    const lost = compareRuns(scored, weightless, opts);
    expect(lost.cases[0]).toMatchObject({ change: "unscored", measure: "check score", noScore: { baseline: null, candidate: "weight 0" } });
    expect(lost.warnings).toContain("1 case was not scored in the candidate (its checks have weight 0); it is left out of every test");
    expect(gate("significant", lost).reason).toMatch(/^1 case has a score in the baseline and none in the candidate \("w"; its checks have weight 0\)/);
    expect(gate("significant", lost, { allowMissing: true }).failed).toBe(false);
    // The other way round only the baseline lacks a score, which never fails the gate.
    const gained = compareRuns(weightless, scored, opts);
    expect(gained.cases[0]).toMatchObject({ change: "unscored", noScore: { baseline: "weight 0", candidate: null } });
    expect(gate("any", gained).failed).toBe(false);
    // Repeated in both runs, the case keeps its pass rate.
    expect(compareRuns(weightless, weightless, opts).cases[0]).toMatchObject({ change: "same", measure: "pass rate", baseline: { score: 1 } });
  });

  it("is scored on its deterministic checks when it also has a judging gap", () => {
    const rubric = (status: "pass" | "skipped"): Partial<CheckResult> => ({ kind: "llm-rubric", judged: true, status, score: status === "pass" ? 1 : 0 });
    const contains = (ok: boolean): Partial<CheckResult> => (ok ? pass : fail);
    const base = baseRun({ cases: [once("a", [contains(true), contains(false), rubric("pass")])] });
    const cand = baseRun({ cases: [repeated("a", [[contains(true), contains(false), rubric("skipped")], [contains(true), contains(false), rubric("skipped")]])] });
    const r = compareRuns(base, cand, opts);
    expect(r.cases[0]).toMatchObject({ change: "same", measure: "check score", baseline: { score: 0.5 }, candidate: { score: 0.5 }, judgingGap: { candidateSkipped: 2 } });
  });
});

describe("compare on real runs with and without repeat", () => {
  function capture(cwd: string) {
    const out: string[] = [];
    const err: string[] = [];
    return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: { ...process.env, ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }, cwd }, out: () => out.join(""), err: () => err.join("") };
  }

  /** Runs the suite in `dir` once without repeat and once with `repeat`, and returns the two results files. */
  async function runBoth(dir: string, repeat: string): Promise<{ single: string; repeated: string }> {
    expect(await main(["run", "--out", "single"], capture(dir).io)).toBe(0);
    expect(await main(["run", "--out", "repeated", "--repeat", repeat], capture(dir).io)).toBe(0);
    return { single: join(dir, "single/results.json"), repeated: join(dir, "repeated/results.json") };
  }

  async function compareJson(dir: string, base: string, cand: string, policy: string): Promise<{ code: number; json: Record<string, unknown> }> {
    const c = capture(dir);
    const code = await main(["compare", base, cand, "--fail-on-regression", policy, "--json"], c.io);
    return { code, json: JSON.parse(c.out()) as Record<string, unknown> };
  }

  /** The reviewer's suite: a deterministic agent and twelve cases that each pass 3 of 4 checks. */
  function reviewerSuite(): string {
    const dir = mkdtempSync(join(tmpdir(), "ms-mixed-repeat-"));
    const assert = ["foo", "answer", "with", "bar"].map((value) => `{type: contains, value: ${value}}`).join(", ");
    const cases = ids(12).map((id, i) => `  - id: ${id}\n    input: q${i}\n    assert: [${assert}]`).join("\n");
    writeFileSync(join(dir, "markscheme.yml"), `version: 2\nname: cmp\nthreshold: 0.5\nrun: {command: node agent.mjs}\ncases:\n${cases}\n`);
    writeFileSync(join(dir, "agent.mjs"), 'console.log("answer with foo");\n');
    return dir;
  }

  it("reviewer repro: the same agent with and without --repeat 3 is no change either way, under both gates", async () => {
    const dir = reviewerSuite();
    const { single, repeated: thrice } = await runBoth(dir, "3");
    for (const [base, cand] of [
      [single, thrice],
      [thrice, single],
    ] as const) {
      for (const policy of ["significant", "any"]) {
        const { code, json } = await compareJson(dir, base, cand, policy);
        expect(code, `${policy} ${base} -> ${cand}`).toBe(0);
        expect(json.verdict).toBe("no significant change");
        expect(json.counts).toMatchObject({ same: 12, worsened: 0, improved: 0 });
        expect(json.repeatedInOneRun).toHaveLength(12);
        const cases = json.cases as Array<{ measure: string; baseline: { score: number }; candidate: { score: number } }>;
        expect(cases.every((c) => c.measure === "check score" && c.baseline.score === 0.75 && c.candidate.score === 0.75)).toBe(true);
      }
    }
  });

  it("moving from the v1 template (no repeat) to the v2 template (its repeat) with the same agent is no regression", async () => {
    const v1 = readFileSync(join(examples, "workflows/agent-repo.yml"), "utf8");
    const v2 = readFileSync(join(examples, "workflows/agent-repo-v2.yml"), "utf8");
    expect(v1).not.toMatch(/^\s*repeat:/m);
    const repeat = /^\s*repeat: "(\d+)"/m.exec(v2)?.[1];
    expect(repeat).toBe("3");
    const suites = [reviewerSuite(), ...["agent-suite", "retrieval"].map((name) => {
      const dir = mkdtempSync(join(tmpdir(), `ms-mixed-${name}-`));
      cpSync(join(examples, name), dir, { recursive: true });
      return dir;
    })];
    for (const dir of suites) {
      const { single, repeated: v2run } = await runBoth(dir, repeat as string);
      // The v2 template gates on a significant regression; any is stricter.
      for (const policy of ["significant", "any"]) {
        const { code, json } = await compareJson(dir, single, v2run, policy);
        expect(code, `${dir} ${policy}`).toBe(0);
        expect(json.verdict).toBe("no significant change");
        expect(json.counts).toMatchObject({ regressed: 0, fixed: 0, worsened: 0, improved: 0, unscored: 0 });
      }
    }
  });
});
