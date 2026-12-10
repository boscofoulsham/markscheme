import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { caseOutcome, classify, compareRuns, formatP, gate } from "../src/compare/analyse.ts";
import { cmdCompare } from "../src/compare/index.ts";
import { loadRun } from "../src/compare/load.ts";
import { cell, renderMarkdown } from "../src/compare/render.ts";
import { main } from "../src/cli.ts";
import type { CaseResult, CheckResult, RunResult } from "../src/types.ts";
import { baseRun, check } from "./report-helpers.ts";

const opts = { alpha: 0.05, iterations: 1000, seed: 1 };

function chk(status: CheckResult["status"], n = 0): CheckResult {
  return check({ id: `case:x/contains#${n}`, status, score: status === "pass" ? 1 : 0 });
}

function theCase(caseId: string, statuses: CheckResult["status"][], extra: Partial<CaseResult> = {}): CaseResult {
  return { caseId, output: "", exitCode: 0, durationMs: 1, checks: statuses.map((s, i) => chk(s, i)), ...extra };
}

/** A run with one case per entry: true passes, false fails. */
function runOf(results: Record<string, boolean>, over: Partial<RunResult> = {}): RunResult {
  const cases = Object.entries(results).map(([id, ok]) => theCase(id, [ok ? "pass" : "fail"]));
  const passes = cases.filter((c) => c.checks[0]?.status === "pass").length;
  const overall = cases.length === 0 ? null : passes / cases.length;
  return baseRun({ cases, summary: { ...baseRun().summary, overall }, ...over });
}

/** n cases named c0..: the first `regressed` pass then fail, the next `fixed` fail then pass, the rest pass both times. */
function pair(regressed: number, fixed: number, steady = 10): { base: RunResult; cand: RunResult } {
  const base: Record<string, boolean> = {};
  const cand: Record<string, boolean> = {};
  let i = 0;
  for (let n = 0; n < regressed; n++, i++) [base[`c${i}`], cand[`c${i}`]] = [true, false];
  for (let n = 0; n < fixed; n++, i++) [base[`c${i}`], cand[`c${i}`]] = [false, true];
  for (let n = 0; n < steady; n++, i++) [base[`c${i}`], cand[`c${i}`]] = [true, true];
  return { base: runOf(base), cand: runOf(cand) };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ms-compare-"));
  const write = (name: string, run: unknown): string => {
    const file = join(dir, name);
    writeFileSync(file, typeof run === "string" ? run : JSON.stringify(run));
    return file;
  };
  const out: string[] = [];
  const err: string[] = [];
  const io = (env: Record<string, string | undefined> = {}) => ({ stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), env, cwd: dir });
  return { dir, write, out, err, io };
}

describe("caseOutcome", () => {
  it("averages non-skipped checks and counts errors as zero", () => {
    const o = caseOutcome(theCase("a", ["pass", "fail", "skipped", "error"]));
    expect(o.score).toBeCloseTo(1 / 3);
    expect(o.passed).toBe(false);
  });
  it("passes only when every non-skipped check passed", () => {
    expect(caseOutcome(theCase("a", ["pass", "skipped"])).passed).toBe(true);
  });
  it("has no score and does not pass when nothing ran", () => {
    expect(caseOutcome(theCase("a", ["skipped"]))).toEqual({ score: null, passed: false, fromAttempts: false });
    expect(caseOutcome(theCase("a", []))).toEqual({ score: null, passed: false, fromAttempts: false });
  });
  it("uses the attempt pass rate, passing at 50% or more", () => {
    const attempt = (passed: boolean, n: number) => ({ attempt: n, output: "", exitCode: 0, durationMs: 1, score: passed ? 1 : 0, passed });
    const half = caseOutcome(theCase("a", ["fail"], { attempts: [attempt(true, 1), attempt(false, 2)] }));
    expect(half).toEqual({ score: 0.5, passed: true, fromAttempts: true });
    const third = caseOutcome(theCase("a", ["pass"], { attempts: [attempt(true, 1), attempt(false, 2), attempt(false, 3)] }));
    expect(third.passed).toBe(false);
    expect(third.score).toBeCloseTo(1 / 3);
  });
});

describe("classify", () => {
  const o = (score: number | null, passed: boolean) => ({ score, passed, fromAttempts: false });
  it("labels every kind of change", () => {
    expect(classify(o(0, false), o(1, true))).toBe("fixed");
    expect(classify(o(1, true), o(0.5, false))).toBe("regressed");
    expect(classify(o(0.2, false), o(0.5, false))).toBe("improved");
    expect(classify(o(0.5, false), o(0.2, false))).toBe("worsened");
    expect(classify(o(1, true), o(1, true))).toBe("same");
    expect(classify(null, o(1, true))).toBe("added");
    expect(classify(o(1, true), null)).toBe("removed");
  });
  it("ignores score changes below 1e-9 and marks cases with no score as unscored", () => {
    expect(classify(o(0.5, false), o(0.5 + 1e-12, false))).toBe("same");
    expect(classify(o(null, false), o(null, false))).toBe("unscored");
  });
});

describe("compareRuns", () => {
  it("gives exact p of 0.03125 for six regressions and no fixes", () => {
    const { base, cand } = pair(6, 0);
    const r = compareRuns(base, cand, opts);
    expect(r.mcnemar).toMatchObject({ b: 6, c: 0, method: "exact" });
    expect(r.mcnemar.pValue).toBeCloseTo(0.03125, 10);
    expect(r.verdict).toBe("regression");
    expect(r.verdictReason).toContain("sign-flip test on case scores gave p = 0.0313");
  });
  it("gives exact p of about 0.0703 for seven regressions and one fix", () => {
    const base = runOf(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`c${i}`, i !== 20])));
    const cand = runOf(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`c${i}`, i >= 7])));
    const r = compareRuns(base, cand, opts);
    expect(r.counts.regressed).toBe(7);
    expect(r.counts.fixed).toBe(1);
    expect(r.mcnemar.pValue).toBeCloseTo(18 / 256, 10);
  });
  it("counts cases that exist in one run only and leaves them out of the tests", () => {
    const base = runOf({ a: true, b: true });
    const cand = runOf({ b: true, c: false });
    const r = compareRuns(base, cand, opts);
    expect(r.counts).toMatchObject({ added: 1, removed: 1, same: 1 });
    expect(r.shared).toBe(1);
    expect(r.mcnemar).toMatchObject({ b: 0, c: 0, pValue: 1 });
    expect(r.warnings).toContain("1 baseline case is missing from the candidate and not counted in the test: check that no case was dropped to hide a regression");
  });
  it("reports an improvement when the candidate is better and significant", () => {
    const { base, cand } = pair(0, 7);
    const r = compareRuns(base, cand, opts);
    expect(r.verdict).toBe("improvement");
    expect(r.bootstrap.meanDiff).toBeGreaterThan(0);
  });
  it("can find a regression in scores when pass status does not change", () => {
    const scored = (score: number): CaseResult => ({ ...theCase("x", ["pass"]), checks: [{ ...chk("fail"), score }] });
    const mk = (score: number) => baseRun({ cases: Array.from({ length: 12 }, (_, i) => ({ ...scored(score), caseId: `c${i}` })) });
    const r = compareRuns(mk(0.6), mk(0.3), opts);
    expect(r.mcnemar.b + r.mcnemar.c).toBe(0);
    expect(r.counts.worsened).toBe(12);
    expect(r.verdict).toBe("regression");
    // Twelve differences of -0.3: exact two-sided sign-flip p = 2 / 2^12.
    expect(r.signFlip.pTwoSided).toBe(2 / 4096);
  });
  it("says no significant change when nothing differs", () => {
    const { base, cand } = pair(0, 0, 12);
    const r = compareRuns(base, cand, opts);
    expect(r.verdict).toBe("no significant change");
    expect(r.counts.same).toBe(12);
  });
  it("is reproducible for a seed", () => {
    const { base, cand } = pair(3, 1);
    expect(compareRuns(base, cand, opts).bootstrap).toEqual(compareRuns(base, cand, opts).bootstrap);
  });
  it("notes attempt scoring when a case has attempts", () => {
    const attempts = [{ attempt: 1, output: "", exitCode: 0, durationMs: 1, score: 1, passed: true }];
    const run = baseRun({ cases: [theCase("a", ["pass"], { attempts })] });
    expect(compareRuns(run, run, opts).usesAttempts).toBe(true);
  });
  it("warns about few cases, different suites and judges, and skipped judges", () => {
    const base = runOf({ a: true }, { suite: "one", judge: { id: "mock", available: true } });
    const cand = runOf({ a: true }, { suite: "two", judge: { id: null, available: false }, summary: { ...baseRun().summary, judgeSkipped: 2 } });
    const text = compareRuns(base, cand, opts).warnings.join("\n");
    expect(text).toContain("too few cases for the tests to detect much");
    expect(text).toContain('different suites ("one" and "two")');
    expect(text).toContain("different judges (mock and none)");
    expect(text).toContain("candidate skipped 2 judged checks");
  });
  it("does not warn about case count at ten shared cases", () => {
    const { base, cand } = pair(0, 0, 10);
    expect(compareRuns(base, cand, opts).warnings).toEqual([]);
  });
});

describe("gate", () => {
  const regress = () => { const { base, cand } = pair(6, 0); return compareRuns(base, cand, opts); };
  it("none never fails", () => expect(gate("none", regress()).failed).toBe(false));
  it("significant fails on a regression verdict", () => expect(gate("significant", regress()).failed).toBe(true));
  it("significant passes a regression that is not significant", () => {
    const { base, cand } = pair(1, 0, 12);
    expect(gate("significant", compareRuns(base, cand, opts)).failed).toBe(false);
  });
  it("any fails on a single regressed case", () => {
    const { base, cand } = pair(1, 0, 12);
    expect(gate("any", compareRuns(base, cand, opts))).toEqual({ failed: true, reason: "1 case went from pass to fail" });
  });
  it("any fails when the overall score over the shared cases dropped without a case scoring lower", () => {
    // Case a scores 50% in both runs, but its checks weigh twice as much in the candidate: 2 of 3 becomes 3 of 5.
    const weighted = (weight: number) => theCase("a", ["pass", "fail"]).checks.map((k) => ({ ...k, weight }));
    const base = runOf({ a: false, b: true });
    const cand = runOf({ a: false, b: true });
    (base.cases[0] as CaseResult).checks = weighted(1);
    (cand.cases[0] as CaseResult).checks = weighted(2);
    const r = compareRuns(base, cand, opts);
    expect(r.counts).toMatchObject({ regressed: 0, worsened: 0, same: 2 });
    expect(gate("any", r).reason).toBe("the overall score over the 2 cases scored in both runs dropped from 66.7% to 60.0%");
  });
  it("any passes when nothing got worse", () => {
    const { base, cand } = pair(0, 2);
    expect(gate("any", compareRuns(base, cand, opts)).failed).toBe(false);
  });
});

describe("formatP", () => {
  it("trims trailing zeros and floors tiny values", () => {
    expect(formatP(0.0703125)).toBe("0.0703");
    expect(formatP(1)).toBe("1");
    expect(formatP(0.5)).toBe("0.5");
    expect(formatP(0.00001)).toBe("<0.0001");
  });
});

describe("markdown", () => {
  it("escapes table cells", () => {
    expect(cell("a|b\nc\\d")).toBe("a\\|b c\\\\d");
  });
  it("lists only changed cases and states the tests", () => {
    const { base, cand } = pair(2, 1, 12);
    const md = renderMarkdown(compareRuns(base, cand, opts), 15, 15);
    expect(md).toContain("## markscheme comparison: baseline");
    expect(md).toContain("| Case | Baseline | Candidate | Change |");
    expect(md).toContain("| c0 | pass, 100% | fail, 0% | regressed (-100 points) |");
    expect(md).not.toContain("| c5 |");
    expect(md).toContain("b = 2");
    expect(md).toContain("c = 1");
    expect(md).toContain("method exact binomial");
    expect(md).toContain("mean difference");
    expect(md).toContain("95% bootstrap interval for the mean score difference");
    expect(md).toContain("It is not the test.");
    expect(md).not.toContain("\u2014");
  });
  it("escapes pipes in case ids and says when nothing changed", () => {
    const base = runOf({ "a|b": true });
    const cand = runOf({ "a|b": false });
    expect(renderMarkdown(compareRuns(base, cand, opts), 1, 1)).toContain("| a\\|b |");
    const same = runOf({ x: true });
    expect(renderMarkdown(compareRuns(same, same, opts), 1, 1)).toContain("No case changed.");
  });
  it("explains attempt scoring and shows warnings", () => {
    const attempts = [{ attempt: 1, output: "", exitCode: 0, durationMs: 1, score: 1, passed: true }];
    const run = baseRun({ cases: [theCase("a", ["pass"], { attempts })] });
    const md = renderMarkdown(compareRuns(run, run, opts), 1, 1);
    expect(md).toContain("scored by their attempt pass rate and count as passed at 50% or more");
    expect(md).toContain("### Warnings");
  });
  it("switches to chi-square wording for 25 or more discordant pairs", () => {
    const { base, cand } = pair(25, 0);
    expect(renderMarkdown(compareRuns(base, cand, opts), 35, 35)).toContain("chi-square with continuity correction, statistic");
  });
});

describe("loadRun", () => {
  it("reads a valid file", () => {
    const t = setup();
    expect(loadRun(t.write("a.json", baseRun()), "baseline").cases).toHaveLength(1);
  });
  it("rejects missing, malformed, wrong-schema and duplicate-case files", () => {
    const t = setup();
    expect(() => loadRun(join(t.dir, "nope.json"), "baseline")).toThrow(/cannot read baseline file/);
    expect(() => loadRun(t.write("bad.json", "{not json"), "candidate")).toThrow(/not valid JSON/);
    expect(() => loadRun(t.write("other.json", { schema: "something" }), "baseline")).toThrow(/not a markscheme results file \(at schema/);
    const dup = baseRun({ cases: [theCase("a", ["pass"]), theCase("a", ["pass"])] });
    expect(() => loadRun(t.write("dup.json", dup), "baseline")).toThrow(/"a" more than once/);
  });
});

describe("cmdCompare", () => {
  it("writes markdown to --markdown and the step summary, and prints it", async () => {
    const t = setup();
    const { base, cand } = pair(2, 0);
    const summary = join(t.dir, "summary.md");
    const code = await cmdCompare([t.write("b.json", base), t.write("c.json", cand), "--markdown", "out/pr.md"], t.io({ GITHUB_STEP_SUMMARY: summary }));
    expect(code).toBe(0);
    const md = readFileSync(join(t.dir, "out/pr.md"), "utf8");
    expect(md).toContain("**Verdict:");
    expect(readFileSync(summary, "utf8")).toContain(md);
    expect(t.out.join("")).toBe(md);
  });
  it("prints structured JSON with --json", async () => {
    const t = setup();
    const { base, cand } = pair(6, 0);
    const code = await cmdCompare([t.write("b.json", base), t.write("c.json", cand), "--json", "--seed", "7", "--iterations", "500"], t.io());
    expect(code).toBe(0);
    const json = JSON.parse(t.out.join(""));
    expect(json.schema).toBe("markscheme.compare/v1");
    expect(json.verdict).toBe("regression");
    expect(json.mcnemar).toMatchObject({ b: 6, c: 0 });
    expect(json.options).toEqual({ alpha: 0.05, iterations: 500, seed: 7 });
    expect(json.counts.regressed).toBe(6);
    expect(json.cases[0]).toMatchObject({ caseId: "c0", change: "regressed", baseline: { passed: true }, candidate: { passed: false } });
    expect(json.gate).toEqual({ policy: "none", allowMissing: false, failed: false, reason: "" });
    expect(json.baseline).toMatchObject({ cases: 16, casesPassed: 16 });
  });
  it.each([
    ["none", 0],
    ["significant", 1],
    ["any", 1],
  ])("exit code for --fail-on-regression %s on a significant regression is %i", async (policy, expected) => {
    const t = setup();
    const { base, cand } = pair(6, 0);
    const code = await cmdCompare([t.write("b.json", base), t.write("c.json", cand), "--fail-on-regression", policy], t.io());
    expect(code).toBe(expected);
    if (expected === 1) expect(t.err.join("")).toContain(`--fail-on-regression ${policy}`);
  });
  it("any fails on one regression where significant does not", async () => {
    const t = setup();
    const { base, cand } = pair(1, 0, 12);
    const files = [t.write("b.json", base), t.write("c.json", cand)];
    expect(await cmdCompare([...files, "--fail-on-regression", "significant"], t.io())).toBe(0);
    expect(await cmdCompare([...files, "--fail-on-regression", "any"], t.io())).toBe(1);
  });
  it("rejects bad usage", async () => {
    const t = setup();
    const f = t.write("b.json", baseRun());
    await expect(cmdCompare([f], t.io())).rejects.toThrow(/needs two files/);
    await expect(cmdCompare([f, f, "--fail-on-regression", "sometimes"], t.io())).rejects.toThrow(/none, significant or any/);
    await expect(cmdCompare([f, f, "--alpha", "2"], t.io())).rejects.toThrow(/--alpha/);
    await expect(cmdCompare([f, f, "--iterations", "5"], t.io())).rejects.toThrow(/--iterations/);
    await expect(cmdCompare([f, f, "--seed", "1.5"], t.io())).rejects.toThrow(/--seed/);
    await expect(cmdCompare([f, f, "--seed", ""], t.io())).rejects.toThrow(/--seed/);
  });
  it("maps usage and file errors to exit code 2 through the CLI", async () => {
    const t = setup();
    const stderr: string[] = [];
    const io = { stderr: (s: string) => stderr.push(s), stdout: () => undefined, cwd: t.dir };
    expect(await main(["compare", "missing.json", "also-missing.json"], io)).toBe(2);
    expect(stderr.join("")).toContain("cannot read baseline file");
    expect(await main(["compare", t.write("x.json", "[]"), t.write("y.json", "[]")], io)).toBe(2);
    expect(await main(["compare", "--bogus"], io)).toBe(2);
  });
});

describe("example files", () => {
  const ex = (n: string) => new URL(`../examples/compare/${n}.json`, import.meta.url).pathname;
  it("candidate.json looks worse but is not significant (exact p about 0.07)", async () => {
    const t = setup();
    expect(await cmdCompare([ex("baseline"), ex("candidate"), "--json", "--fail-on-regression", "significant"], t.io())).toBe(0);
    const json = JSON.parse(t.out.join(""));
    expect(json.counts).toMatchObject({ regressed: 7, fixed: 1 });
    expect(json.mcnemar.pValue).toBeCloseTo(0.0703125, 6);
    expect(json.verdict).toBe("no significant change");
  });
  it("candidate-bad.json is a significant regression", async () => {
    const t = setup();
    expect(await cmdCompare([ex("baseline"), ex("candidate-bad"), "--fail-on-regression", "significant"], t.io())).toBe(1);
    expect(t.out.join("")).toContain("b = 10");
  });
});
