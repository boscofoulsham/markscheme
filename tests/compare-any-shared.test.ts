// --fail-on-regression any used to compare the two runs' whole-run overall scores. Cases the candidate added lifted
// its score, so a shared case that scored lower could pass the gate (review round 4, 2.1). Now any fails on every
// shared case that went from pass to fail or scored lower, and its overall-score rule reads only the cases both runs
// score. Cases in one run only never count: added ones cannot hide a drop, and missing ones fail the gate by
// themselves unless --allow-missing is given.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compareRuns, gate } from "../src/compare/analyse.ts";
import { cmdCompare } from "../src/compare/index.ts";
import { loadRun } from "../src/compare/load.ts";
import { main } from "../src/cli.ts";
import { suiteReliability } from "../src/reliability/index.ts";
import { summarise } from "../src/score.ts";
import type { AttemptResult, CaseResult, CheckResult, CliIo, RunResult } from "../src/types.ts";
import { baseRun, check } from "./report-helpers.ts";

const pass: Partial<CheckResult> = { status: "pass", score: 1 };
const fail: Partial<CheckResult> = { status: "fail", score: 0 };
const retrieval = (score: number): Partial<CheckResult> => ({ kind: "retrieval", status: "fail", score });

function theCase(caseId: string, checks: Array<Partial<CheckResult>>): CaseResult {
  return { caseId, output: "", exitCode: 0, durationMs: 1, checks: checks.map((c, i) => check({ id: `case:${caseId}/k#${i}`, ...c })) };
}

/** A repeated case with one check per attempt, tagged with its attempt as the runner does. */
function repeatedCase(caseId: string, outcomes: boolean[]): CaseResult {
  const checks = outcomes.map((ok, i) => check({ id: `case:${caseId}/k#0@${i + 1}`, status: ok ? "pass" : "fail", score: ok ? 1 : 0, details: { attempt: i + 1 } }));
  const attempts: AttemptResult[] = outcomes.map((passed, i) => ({ attempt: i + 1, output: "", exitCode: 0, durationMs: 1, score: passed ? 1 : 0, passed }));
  return { caseId, output: "", exitCode: 0, durationMs: 1, checks, attempts };
}

/** A run whose summary and reliability are what the runner would store for these cases. */
function honest(cases: CaseResult[]): RunResult {
  const reliability = suiteReliability(cases);
  return baseRun({ cases, summary: summarise(cases.flatMap((c) => c.checks)), ...(reliability === undefined ? {} : { reliability }) });
}

/** `n` new cases, each with one check that passes (or fails), named new0, new1 and so on. */
const added = (n: number, ok = true): CaseResult[] => Array.from({ length: n }, (_, i) => theCase(`new${i}`, [ok ? pass : fail]));

function write(run: RunResult): string {
  const file = join(mkdtempSync(join(tmpdir(), "ms-anyshared-")), "r.json");
  writeFileSync(file, JSON.stringify(run));
  return file;
}

const opts = { alpha: 0.05, iterations: 500, seed: 1 };
const comparison = (base: RunResult, cand: RunResult) => compareRuns(loadRun(write(base), "baseline"), loadRun(write(cand), "candidate"), opts);

function capture(cwd: string): { io: Partial<CliIo>; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t), env: {}, cwd }, out, err };
}

describe("the reviewer's repro, run end to end", () => {
  // The baseline has case A (contains x and contains y on output "x", 50%) and B (100%). The candidate has A on
  // output "z" (0%), B, and some new one-check cases that pass.
  function suite(aOutput: string, newCases: number): string {
    const one = (id: string, output: string, values: string[]) =>
      [`  - id: ${id}`, `    output: "${output}"`, "    assert:", ...values.map((v) => `      - { type: contains, value: ${v} }`)].join("\n");
    const extra = Array.from({ length: newCases }, (_, i) => one(`N${i}`, "x", ["x"]));
    return ["name: cmp", "threshold: 0", "cases:", one("A", aOutput, ["x", "y"]), one("B", "x", ["x"]), ...extra, ""].join("\n");
  }

  async function runSuite(dir: string, name: string, yaml: string): Promise<string> {
    writeFileSync(join(dir, `${name}.yml`), yaml);
    expect(await main(["run", "--config", `${name}.yml`, "--out", name], capture(dir).io)).toBe(0);
    return join(name, "results.json");
  }

  it.each([0, 2, 4])("fails under any with %i added passing cases, naming the case that scored lower", async (newCases) => {
    const dir = mkdtempSync(join(tmpdir(), "ms-anyrepro-"));
    const base = await runSuite(dir, "b", suite("x", 0));
    const cand = await runSuite(dir, "c", suite("z", newCases));
    const t = capture(dir);
    expect(await main(["compare", base, cand, "--fail-on-regression", "any"], t.io)).toBe(1);
    expect(t.err.join("")).toBe("markscheme: failing because of --fail-on-regression any: 1 case kept its pass or fail but scored lower\n");
    expect(t.out.join("")).toContain(`Cases: 0 regressed, 0 fixed, 1 worsened, 0 improved, 1 unchanged, 0 unscored, ${newCases} added, 0 removed.`);
  });

  it("keeps each run's own overall score in the header, and reads the shared cases for the gate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-anyrepro-"));
    const base = await runSuite(dir, "b", suite("x", 0));
    const cand = await runSuite(dir, "c", suite("z", 4));
    const t = capture(dir);
    await main(["compare", base, cand, "--json"], t.io);
    const json = JSON.parse(t.out.join("")) as { baseline: { overall: number }; candidate: { overall: number }; comparedOverall: { baseline: number; candidate: number } };
    // Whole runs: 2 of 3 checks and 5 of 7 checks passed. Shared cases A and B: 2 of 3 and 1 of 3.
    expect(json.baseline.overall).toBeCloseTo(2 / 3, 12);
    expect(json.candidate.overall).toBeCloseTo(5 / 7, 12);
    expect(json.comparedOverall.baseline).toBeCloseTo(2 / 3, 12);
    expect(json.comparedOverall.candidate).toBeCloseTo(1 / 3, 12);
  });
});

describe("added cases", () => {
  const shared = [theCase("a", [pass, fail]), theCase("b", [pass])];

  it("do not fail any when no shared case got worse", () => {
    const r = comparison(honest(shared), honest([...shared, ...added(4)]));
    expect(r.comparedOverall).toEqual({ baseline: 2 / 3, candidate: 2 / 3 });
    expect(gate("any", r)).toEqual({ failed: false, reason: "" });
  });

  it("do not fail any when they fail, as the baseline has nothing to compare them with", () => {
    const r = comparison(honest(shared), honest([...shared, ...added(3, false)]));
    expect(r.candidateOverall).toBeCloseTo(2 / 6, 12);
    expect(gate("any", r)).toEqual({ failed: false, reason: "" });
  });

  it("cannot hide a shared case that scored lower", () => {
    const r = comparison(honest(shared), honest([theCase("a", [fail, fail]), theCase("b", [pass]), ...added(10)]));
    expect(r.candidateOverall as number).toBeGreaterThan(r.baselineOverall as number);
    expect(r.counts).toMatchObject({ worsened: 1, added: 10 });
    expect(gate("any", r)).toEqual({ failed: true, reason: "1 case kept its pass or fail but scored lower" });
  });

  it("are left out of the significant test too", () => {
    // Six shared cases go from pass to fail; twenty added cases pass. The test reads only the six changed pairs.
    const steady = Array.from({ length: 6 }, (_, i) => theCase(`s${i}`, [pass]));
    const before = Array.from({ length: 6 }, (_, i) => theCase(`r${i}`, [pass]));
    const after = Array.from({ length: 6 }, (_, i) => theCase(`r${i}`, [fail]));
    const r = comparison(honest([...steady, ...before]), honest([...steady, ...after, ...added(20)]));
    expect(r.scoredPairs).toBe(12);
    expect(r.signFlip.nonZero).toBe(6);
    expect(r.verdict).toBe("regression");
    expect(gate("significant", r).failed).toBe(true);
  });
});

describe("removed cases", () => {
  const shared = [theCase("a", [pass, fail]), theCase("b", [pass])];

  it("fail any by themselves, and with --allow-missing do not change the shared score", () => {
    const r = comparison(honest([...shared, theCase("gone", [pass])]), honest(shared));
    expect(r.comparedOverall).toEqual({ baseline: 2 / 3, candidate: 2 / 3 });
    expect(gate("any", r).reason).toBe('1 baseline case is missing from the candidate ("gone"), and a dropped case could hide a regression; use --allow-missing if it was removed on purpose');
    // The candidate's whole-run score is lower (2 of 3 against 3 of 4), but that is the removed case, not a drop.
    expect(gate("any", r, { allowMissing: true })).toEqual({ failed: false, reason: "" });
  });

  it("cannot hide a shared case that scored lower by taking a failing case away", () => {
    const r = comparison(honest([...shared, theCase("gone", [fail, fail, fail, fail])]), honest([theCase("a", [fail, fail]), theCase("b", [pass])]));
    expect(r.candidateOverall as number).toBeGreaterThan(r.baselineOverall as number);
    expect(gate("any", r, { allowMissing: true })).toEqual({ failed: true, reason: "1 case kept its pass or fail but scored lower" });
  });
});

describe("a fail that scores lower", () => {
  it("fails any for a retrieval check, with or without added cases", () => {
    const base = honest([theCase("q", [retrieval(0.8)]), theCase("b", [pass])]);
    for (const extra of [0, 5]) {
      const r = comparison(base, honest([theCase("q", [retrieval(0.4)]), theCase("b", [pass]), ...added(extra)]));
      expect(r.cases[0]).toMatchObject({ caseId: "q", change: "worsened" });
      expect(gate("any", r)).toEqual({ failed: true, reason: "1 case kept its pass or fail but scored lower" });
    }
  });

  it("names both kinds of drop when cases also went from pass to fail", () => {
    const base = honest([theCase("q", [retrieval(0.8)]), theCase("q2", [retrieval(0.9)]), theCase("p", [pass])]);
    const cand = honest([theCase("q", [retrieval(0.4)]), theCase("q2", [retrieval(0.1)]), theCase("p", [fail]), ...added(5)]);
    expect(gate("any", comparison(base, cand)).reason).toBe("1 case went from pass to fail; 2 cases kept their pass or fail but scored lower");
  });
});

describe("repeated cases", () => {
  it("fail any when the pass rate drops but stays at or above half, even with added cases", () => {
    const base = honest([repeatedCase("r", [true, true, true]), theCase("b", [pass])]);
    const cand = honest([repeatedCase("r", [true, true, false]), theCase("b", [pass]), ...added(6)]);
    const r = comparison(base, cand);
    expect(r.cases[0]).toMatchObject({ caseId: "r", change: "worsened", candidate: { passed: true } });
    expect(gate("any", r)).toEqual({ failed: true, reason: "1 case kept its pass or fail but scored lower" });
  });

  it("fail any when a failing case's pass rate drops further", () => {
    const base = honest([repeatedCase("r", [true, false, false]), theCase("b", [pass])]);
    const cand = honest([repeatedCase("r", [false, false, false]), theCase("b", [pass]), ...added(6)]);
    const r = comparison(base, cand);
    expect(r.cases[0]).toMatchObject({ caseId: "r", change: "worsened", baseline: { passed: false }, candidate: { passed: false } });
    expect(r.comparedOverall).toEqual({ baseline: 2 / 4, candidate: 1 / 4 });
    expect(gate("any", r).failed).toBe(true);
  });

  it("pass any when every attempt still passes and cases were added", () => {
    const base = honest([repeatedCase("r", [true, true, true]), theCase("b", [pass])]);
    const cand = honest([repeatedCase("r", [true, true, true]), theCase("b", [pass]), ...added(3, false)]);
    expect(gate("any", comparison(base, cand))).toEqual({ failed: false, reason: "" });
  });
});

describe("the overall-score rule", () => {
  it("leaves out shared cases that are not scored in both runs", () => {
    // Case u has only a rubric: judged in the baseline, skipped in the candidate, so it is unscored and left out.
    const rubric = (status: "pass" | "skipped"): Partial<CheckResult> => ({ kind: "llm-rubric", judged: true, status, score: status === "pass" ? 1 : 0 });
    const r = comparison(honest([theCase("u", [rubric("pass")]), theCase("b", [pass, fail])]), honest([theCase("u", [rubric("skipped")]), theCase("b", [pass, fail])]));
    expect(r.counts).toMatchObject({ unscored: 1, same: 1 });
    expect(r.comparedOverall).toEqual({ baseline: 0.5, candidate: 0.5 });
  });

  it("is null when no shared case is scored in both runs, and then does not fail", () => {
    const r = comparison(honest([theCase("a", [pass])]), honest([theCase("b", [fail])]));
    expect(r.comparedOverall).toEqual({ baseline: null, candidate: null });
    expect(gate("any", r, { allowMissing: true })).toEqual({ failed: false, reason: "" });
  });

  it("fails when a weight change lowers it with no case scoring lower, even with added cases", () => {
    // Case a scores 50% in both runs, but its checks weigh twice as much in the candidate: 2 of 3 becomes 3 of 5.
    const base = honest([theCase("a", [pass, fail]), theCase("b", [pass])]);
    const cand = honest([theCase("a", [{ ...pass, weight: 2 }, { ...fail, weight: 2 }]), theCase("b", [pass]), ...added(10)]);
    const r = comparison(base, cand);
    expect(r.counts).toMatchObject({ regressed: 0, worsened: 0, same: 2, added: 10 });
    expect(gate("any", r).reason).toBe("the overall score over the 2 cases scored in both runs dropped from 66.7% to 60.0%");
  });
});

describe("the CLI", () => {
  it("exits 1 under any and 0 under significant when one shared case regressed and a case was added", async () => {
    const base = write(honest([theCase("a", [pass, pass]), theCase("b", [pass])]));
    const cand = write(honest([theCase("a", [pass, fail]), theCase("b", [pass]), ...added(1)]));
    const t = capture("/");
    expect(await cmdCompare([base, cand, "--fail-on-regression", "any"], t.io as CliIo)).toBe(1);
    expect(t.err.join("")).toContain("1 case went from pass to fail");
    expect(await cmdCompare([base, cand, "--fail-on-regression", "significant"], capture("/").io as CliIo)).toBe(0);
  });
});
