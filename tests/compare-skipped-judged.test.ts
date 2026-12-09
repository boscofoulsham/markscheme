// A skipped judged check is left out of the case score. So when the candidate's judge was unavailable (no key, a rate
// limit), a case whose rubric regressed looked unchanged, and a baseline rubric fail looked "fixed". compare now
// finds every shared case where one run skipped judged checks that the other judged, scores it in both runs on its
// deterministic checks only, and lists it. Under --fail-on-regression significant or any, the candidate's skips fail
// the gate (exit 1) unless --allow-skipped (action input allow-skipped) is given.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { compareRuns, gate } from "../src/compare/analyse.ts";
import { cmdCompare } from "../src/compare/index.ts";
import { loadRun } from "../src/compare/load.ts";
import { renderMarkdown } from "../src/compare/render.ts";
import { deterministicChecks, isJudgedCheck, judgingGap } from "../src/compare/skipped.ts";
import { summarise } from "../src/score.ts";
import type { CaseResult, CheckResult, RunResult } from "../src/types.ts";
import { baseRun, check } from "./report-helpers.ts";

type Rubric = "pass" | "fail" | "skipped";

const contains = (ok = true): Partial<CheckResult> => ({ kind: "contains", status: ok ? "pass" : "fail", score: ok ? 1 : 0, judged: false });
const rubric = (r: Rubric): Partial<CheckResult> => ({ kind: "llm-rubric", status: r, score: r === "pass" ? 1 : 0, judged: true });

function theCase(caseId: string, checks: Array<Partial<CheckResult>>, extra: Partial<CaseResult> = {}): CaseResult {
  return { caseId, output: "", exitCode: 0, durationMs: 1, checks: checks.map((c, i) => check({ id: `case:${caseId}/k#${i}`, ...c })), ...extra };
}

/** A run whose summary is computed from its checks, as the runner writes it. */
function honest(cases: CaseResult[]): RunResult {
  return baseRun({ cases, summary: summarise(cases.flatMap((c) => c.checks)) });
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);

/** The reviewer's repro (/tmp/rev3/cmp): 12 cases, each a passing contains check and an llm-rubric. */
function repro(r: Rubric): RunResult {
  return honest(ids(12).map((id) => theCase(id, [contains(), rubric(r)])));
}

function write(run: RunResult): string {
  const file = join(mkdtempSync(join(tmpdir(), "ms-skipjudged-")), "r.json");
  writeFileSync(file, JSON.stringify(run));
  return file;
}

async function compare(base: RunResult, cand: RunResult, extra: string[] = []): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), env: {}, cwd: "/" };
  const code = await cmdCompare([write(base), write(cand), "--iterations", "500", ...extra], io);
  return { code, out: out.join(""), err: err.join("") };
}

const opts = { alpha: 0.05, iterations: 500, seed: 1 };
const comparison = (base: RunResult, cand: RunResult) => compareRuns(loadRun(write(base), "baseline"), loadRun(write(cand), "candidate"), opts);

const REPRO_REASON =
  'the candidate skipped 12 judged checks in 12 cases that the baseline judged ("c0", "c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9" and 2 more), so a judged regression there would not show; judge the candidate again, or use --allow-skipped to compare those cases on their deterministic checks only';
const REPRO_WARNING = "markscheme: warning: the candidate skipped 12 judged checks in 12 cases that the baseline judged; those cases were compared on their deterministic checks only\n";

describe("reviewer repro: the candidate's judge was unavailable", () => {
  it("still fails both gates when the rubrics really failed", async () => {
    for (const policy of ["significant", "any"]) expect((await compare(repro("pass"), repro("fail"), ["--fail-on-regression", policy])).code).toBe(1);
  });

  it.each(["significant", "any"])("fails under %s (exit 1) and says why", async (policy) => {
    const r = await compare(repro("pass"), repro("skipped"), ["--fail-on-regression", policy]);
    expect(r.code).toBe(1);
    expect(r.err).toBe(`markscheme: failing because of --fail-on-regression ${policy}: ${REPRO_REASON}\n`);
  });

  it.each(["significant", "any"])("passes under %s with --allow-skipped, with a warning on stderr", async (policy) => {
    const r = await compare(repro("pass"), repro("skipped"), ["--fail-on-regression", policy, "--allow-skipped"]);
    expect(r.code).toBe(0);
    expect(r.err).toBe(REPRO_WARNING);
  });

  it("without a gate, exits 0 and shows the skipped checks under the verdict and on stderr", async () => {
    const r = await compare(repro("pass"), repro("skipped"));
    expect(r.code).toBe(0);
    expect(r.err).toBe(REPRO_WARNING);
    const verdictAt = r.out.indexOf("**Verdict:");
    const noteAt = r.out.indexOf(
      "**Judged checks not compared.** The candidate skipped 12 judged checks in 12 cases that the baseline judged, for example because no judge was available. A judged regression in those cases would not show. Under `--fail-on-regression significant` or `any` this fails the comparison, unless `--allow-skipped` is given. These cases are compared in both runs on their deterministic checks only.",
    );
    expect(verdictAt).toBeGreaterThan(0);
    expect(noteAt).toBeGreaterThan(verdictAt);
    expect(noteAt).toBeLessThan(r.out.indexOf("Cases:"));
    expect(r.out).toContain("| c0 | pass, 100% (deterministic only) | pass, 100% (deterministic only) | same (0 points); judged checks skipped in the candidate, not compared |");
  });

  it("reports the skips in --json, with allowSkipped", async () => {
    const r = await compare(repro("pass"), repro("skipped"), ["--json", "--allow-skipped", "--fail-on-regression", "any"]);
    const json = JSON.parse(r.out) as Record<string, unknown>;
    expect(json.skippedJudged).toEqual({
      candidate: { cases: ids(12), checks: 12 },
      baseline: { cases: [], checks: 0 },
      leftOut: 0,
      allowSkipped: true,
    });
    expect(json.comparedOverall).toEqual({ baseline: 1, candidate: 1 });
    expect((json.cases as Array<Record<string, unknown>>)[0]).toMatchObject({ caseId: "c0", change: "same", judgingGap: { candidateSkipped: 1, baselineSkipped: 0 } });
    expect(json.gate).toEqual({ policy: "any", allowMissing: false, failed: false, reason: "" });
  });
});

describe("partly skipped cases", () => {
  it("do not turn a baseline rubric fail into a fix", () => {
    const base = honest(ids(6).map((id) => theCase(id, [contains(), rubric("fail")])));
    const cand = honest(ids(6).map((id) => theCase(id, [contains(), rubric("skipped")])));
    const r = comparison(base, cand);
    expect(r.counts).toMatchObject({ fixed: 0, improved: 0, same: 6 });
    expect(r.verdict).toBe("no significant change");
    // Each run's own pass count still uses all its checks.
    expect([r.baselinePassed, r.candidatePassed]).toEqual([0, 6]);
    expect(gate("any", r).failed).toBe(true);
  });

  it("are compared on their deterministic checks, so a deterministic regression still shows", () => {
    const base = honest(ids(6).map((id) => theCase(id, [contains(), rubric("pass"), rubric("pass")])));
    const cand = honest(ids(6).map((id) => theCase(id, [contains(false), rubric("pass"), rubric("skipped")])));
    const r = comparison(base, cand);
    expect(r.counts.regressed).toBe(6);
    expect(r.verdict).toBe("regression");
    expect(r.skippedJudged.candidate).toEqual({ cases: ids(6), checks: 6 });
    expect(gate("significant", r, { allowMissing: false, allowSkipped: true }).reason).toMatch(/^significant regression/);
  });

  it("leave out the judged checks that did run in the candidate too, as compare does not match checks one by one", () => {
    const base = honest([theCase("a", [contains(), rubric("pass"), rubric("pass")])]);
    const cand = honest([theCase("a", [contains(), rubric("fail"), rubric("skipped")])]);
    const r = comparison(base, cand);
    expect(r.cases[0]).toMatchObject({ change: "same", judgingGap: { candidateSkipped: 1, baselineSkipped: 0 } });
    expect(gate("any", r).reason).toBe(
      'the candidate skipped 1 judged check in 1 case that the baseline judged ("a"), so a judged regression there would not show; judge the candidate again, or use --allow-skipped to compare that case on its deterministic checks only',
    );
  });

  it("with no deterministic check are unscored and counted as left out", () => {
    const base = honest([theCase("a", [rubric("pass"), rubric("pass")]), theCase("b", [contains()])]);
    const cand = honest([theCase("a", [rubric("pass"), rubric("skipped")]), theCase("b", [contains()])]);
    const r = comparison(base, cand);
    expect(r.counts).toMatchObject({ unscored: 1, same: 1 });
    expect(r.skippedJudged.leftOut).toBe(1);
    // Both runs scored the case on its own checks, so neither gets the "not scored" warning.
    expect(r.warnings.some((w) => w.includes("not scored"))).toBe(false);
    expect(renderMarkdown(r, 2, 2)).toContain("That case is compared in both runs on its deterministic checks only. 1 of them has none, so it is left out of every test.");
  });
});

describe("fully skipped cases", () => {
  it("are unscored, warned about as before, and fail the gate when the baseline judged them", () => {
    const base = honest([...ids(4).map((id) => theCase(`d${id}`, [contains()])), theCase("j", [rubric("pass")])]);
    const cand = honest([...ids(4).map((id) => theCase(`d${id}`, [contains()])), theCase("j", [rubric("skipped")])]);
    const r = comparison(base, cand);
    expect(r.counts).toMatchObject({ unscored: 1, same: 4 });
    expect(r.warnings).toContain("1 case was not scored in the candidate (all checks skipped, for example no judge key); it is left out of every test");
    expect(r.skippedJudged).toEqual({ candidate: { cases: ["j"], checks: 1 }, baseline: { cases: [], checks: 0 }, leftOut: 1 });
    expect(gate("significant", r).failed).toBe(true);
    expect(gate("significant", r, { allowMissing: false, allowSkipped: true }).failed).toBe(false);
  });

  it("do not fail the gate when neither run judged them (no judge in either run)", async () => {
    const run = honest([theCase("a", [contains(), rubric("skipped")]), theCase("b", [rubric("skipped")])]);
    const r = await compare(run, run, ["--fail-on-regression", "any"]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out).not.toContain("Judged checks not compared");
    expect(r.out).toContain("The candidate skipped 2 judged checks.");
  });
});

describe("the reverse: the baseline skipped judged checks that the candidate judged", () => {
  // The default branch ran without a judge; the pull request's judge worked and failed some rubrics.
  const base = honest(ids(6).map((id) => theCase(id, [contains(), rubric("skipped")])));
  const cand = honest(ids(6).map((id) => theCase(id, [contains(), rubric("fail")])));

  it("compares the cases on their deterministic checks and does not fail either gate", async () => {
    const r = comparison(base, cand);
    expect(r.counts).toMatchObject({ regressed: 0, same: 6 });
    expect(r.skippedJudged.baseline).toEqual({ cases: ids(6), checks: 6 });
    expect(r.skippedJudged.candidate.cases).toEqual([]);
    // The runs' own overall scores differ (1 and 0.5), but over the checks compared nothing dropped.
    expect([r.baselineOverall, r.candidateOverall]).toEqual([1, 0.5]);
    expect(r.comparedOverall).toEqual({ baseline: 1, candidate: 1 });
    for (const policy of ["significant", "any"] as const) expect(gate(policy, r)).toEqual({ failed: false, reason: "" });
  });

  it("says so under the verdict and on stderr", async () => {
    const r = await compare(base, cand, ["--fail-on-regression", "any"]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("markscheme: warning: the baseline skipped 6 judged checks in 6 cases that the candidate judged; those cases were compared on their deterministic checks only\n");
    expect(r.out).toContain(
      "**Judged checks not compared.** The baseline skipped 6 judged checks in 6 cases that the candidate judged, so the candidate's judged results there have nothing to be compared with. This does not fail the comparison. These cases are compared in both runs on their deterministic checks only.",
    );
    expect(r.out).toContain("judged checks skipped in the baseline, not compared |");
  });

  it("names both runs in a case where each skipped what the other judged", () => {
    const r = comparison(honest([theCase("a", [contains(), rubric("pass"), rubric("skipped")])]), honest([theCase("a", [contains(), rubric("skipped"), rubric("pass")])]));
    expect(r.cases[0]?.judgingGap).toEqual({ candidateSkipped: 1, baselineSkipped: 1 });
    expect(renderMarkdown(r, 1, 1)).toContain("judged checks skipped in both runs, not compared");
    expect(gate("any", r).failed).toBe(true);
  });
});

describe("repeated cases", () => {
  function repeated(caseId: string, attempts: Array<{ det: boolean; rubric: Rubric }>): CaseResult {
    const checks = attempts.flatMap((a, i) => [
      check({ id: `case:${caseId}/contains#0@${i + 1}`, ...contains(a.det), details: { attempt: i + 1 } }),
      check({ id: `case:${caseId}/llm-rubric#1@${i + 1}`, ...rubric(a.rubric), details: { attempt: i + 1 } }),
    ]);
    const results = attempts.map((a, i) => ({ attempt: i + 1, output: "", exitCode: 0, durationMs: 1, score: null, passed: a.det && a.rubric !== "fail" }));
    return { caseId, output: "", exitCode: 0, durationMs: 1, checks, attempts: results };
  }

  it("recompute each attempt from its deterministic checks when one attempt's judge was skipped", () => {
    const base = honest([repeated("a", [{ det: true, rubric: "pass" }, { det: true, rubric: "pass" }, { det: true, rubric: "pass" }])]);
    const cand = honest([repeated("a", [{ det: true, rubric: "fail" }, { det: false, rubric: "fail" }, { det: true, rubric: "skipped" }])]);
    const r = comparison(base, cand);
    // Judged results left out: the baseline passes 3 of 3 attempts, the candidate 2 of 3.
    expect(r.cases[0]).toMatchObject({ baseline: { score: 1, passed: true }, change: "worsened", judgingGap: { candidateSkipped: 1, baselineSkipped: 0 } });
    expect(r.cases[0]?.candidate?.score).toBeCloseTo(2 / 3, 12);
    expect(gate("any", r).failed).toBe(true);
  });
});

describe("judgingGap and isJudgedCheck", () => {
  it("counts a rubric as judged by its kind even when the file leaves judged out", () => {
    expect(isJudgedCheck({ kind: "llm-rubric" })).toBe(true);
    expect(isJudgedCheck({ kind: "tone", judged: false })).toBe(true);
    expect(isJudgedCheck({ kind: "contains", judged: true })).toBe(true);
    expect(isJudgedCheck({ kind: "contains" })).toBe(false);
    expect(isJudgedCheck({})).toBe(false);
    expect(deterministicChecks([{ kind: "contains" }, { kind: "claim" }, { kind: "regex", judged: false }])).toEqual([{ kind: "contains" }, { kind: "regex", judged: false }]);
  });

  const k = (kind: string, status: "pass" | "fail" | "skipped") => ({ kind, status, weight: 1 });

  it("finds no gap when nothing was skipped, or when neither run judged anything", () => {
    expect(judgingGap([k("contains", "pass"), k("llm-rubric", "fail")], [k("contains", "fail"), k("llm-rubric", "pass")])).toBeNull();
    expect(judgingGap([k("llm-rubric", "skipped")], [k("llm-rubric", "skipped")])).toBeNull();
    expect(judgingGap([k("contains", "pass")], [k("llm-rubric", "skipped")])).toBeNull();
  });

  it("counts every skip on a side when the other side judged at least one check", () => {
    expect(judgingGap([k("llm-rubric", "pass")], [k("llm-rubric", "skipped"), k("tone", "skipped")])).toEqual({ candidateSkipped: 2, baselineSkipped: 0 });
    expect(judgingGap([k("tone", "skipped")], [k("llm-rubric", "fail")])).toEqual({ candidateSkipped: 0, baselineSkipped: 1 });
    // The same rubric skipped in both runs while another rubric ran in both still counts: checks are not matched one
    // by one, so the rule errs towards a gap.
    expect(judgingGap([k("llm-rubric", "pass"), k("llm-rubric", "skipped")], [k("llm-rubric", "pass"), k("llm-rubric", "skipped")])).toEqual({ candidateSkipped: 1, baselineSkipped: 1 });
  });
});

describe("gate reasons with skipped judged checks", () => {
  it("lists a regression, the skips and missing cases in that order, and each option turns off its own reason", () => {
    const base = honest([theCase("a", [contains()]), theCase("b", [contains(), rubric("pass")]), theCase("m", [contains()])]);
    const cand = honest([theCase("a", [contains(false)]), theCase("b", [contains(), rubric("skipped")])]);
    const r = comparison(base, cand);
    const skipped = 'the candidate skipped 1 judged check in 1 case that the baseline judged ("b"), so a judged regression there would not show; judge the candidate again, or use --allow-skipped to compare that case on its deterministic checks only';
    const missing = '1 baseline case is missing from the candidate ("m"), and a dropped case could hide a regression; use --allow-missing if it was removed on purpose';
    expect(gate("any", r).reason).toBe(`1 case went from pass to fail; ${skipped}; ${missing}`);
    expect(gate("any", r, { allowMissing: true }).reason).toBe(`1 case went from pass to fail; ${skipped}`);
    expect(gate("any", r, { allowMissing: false, allowSkipped: true }).reason).toBe(`1 case went from pass to fail; ${missing}`);
    expect(gate("none", r)).toEqual({ failed: false, reason: "" });
  });
});

interface Step {
  id?: string;
  run?: string;
  env?: Record<string, string>;
}
const action = parse(readFileSync(new URL("../action.yml", import.meta.url), "utf8")) as { inputs: Record<string, { default?: string }>; runs: { steps: Step[] } };
const compareStep = action.runs.steps.find((s) => s.id === "compare") as Step;
const ROOT = new URL("..", import.meta.url).pathname;

/** Runs the action's compare step on the repro, with a fake node that records its arguments or with the real CLI. */
function runCompareStep(allowSkipped: string | undefined, fakeNode: boolean): { args: string[]; output: string } {
  const dir = mkdtempSync(join(tmpdir(), "ms-action-skipped-"));
  mkdirSync(join(dir, ".markscheme"));
  writeFileSync(join(dir, "base.json"), JSON.stringify(repro("pass")));
  writeFileSync(join(dir, ".markscheme", "results.json"), JSON.stringify(repro("skipped")));
  writeFileSync(join(dir, "out"), "");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  if (fakeNode) {
    writeFileSync(join(bin, "node"), `#!/usr/bin/env bash\nshift\nprintf '%s\\n' "$@" > "${join(dir, "args")}"\n`);
    chmodSync(join(bin, "node"), 0o755);
  }
  const env: Record<string, string> = {
    PATH: fakeNode ? `${bin}:${process.env.PATH}` : (process.env.PATH as string),
    GITHUB_OUTPUT: join(dir, "out"),
    MS_COMPARE_TO: "base.json",
    MS_FAIL_POLICY: "significant",
    MS_ALLOW_MISSING: "false",
    MS_BADGE_BRANCH: "badges",
    MS_TOKEN: "",
    MS_ACTION_PATH: fakeNode ? "/action" : ROOT,
  };
  if (allowSkipped !== undefined) env.MS_ALLOW_SKIPPED = allowSkipped;
  execFileSync("bash", ["-c", compareStep.run as string], { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const args = fakeNode ? readFileSync(join(dir, "args"), "utf8").trim().split("\n") : [];
  return { args, output: readFileSync(join(dir, "out"), "utf8") };
}

describe("action.yml allow-skipped", () => {
  it('defaults to "false" and reaches the compare step only through env', () => {
    expect(action.inputs["allow-skipped"]?.default).toBe("false");
    expect(compareStep.env?.MS_ALLOW_SKIPPED).toBe("${{ inputs.allow-skipped }}");
  });

  it.each([
    ["true", true],
    ["false", false],
    ["", false],
    ["yes", false],
    [undefined, false],
  ])('passes --allow-skipped only for "%s" = true', (value, expected) => {
    expect(runCompareStep(value, true).args.includes("--allow-skipped")).toBe(expected);
  });

  it("fails the comparison on the repro by default and passes it with allow-skipped, with the real CLI", () => {
    expect(runCompareStep("false", false).output).toContain("compare-exit-code=1\n");
    expect(runCompareStep("true", false).output).toContain("compare-exit-code=0\n");
  });
});
