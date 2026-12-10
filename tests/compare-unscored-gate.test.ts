// A case scored in the baseline and not scored in the candidate is out of every test, as a deleted case is. So under
// --fail-on-regression significant or any it fails the gate, as a missing case does, unless --allow-missing is given.
// Review round 7, finding 2.1: setting weight 0 on a regressed case's checks, or giving it `assert: []`, passed both
// gates. The reverse (unscored in the baseline, scored in the candidate) never fails. Judging gaps keep their own rule.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { compareRuns, gate, noScoreBreakdown, noScoreCause, noScoreClause } from "../src/compare/analyse.ts";
import { loadRun } from "../src/compare/load.ts";
import { renderMarkdown } from "../src/compare/render.ts";
import { summarise } from "../src/score.ts";
import type { CaseResult, CheckResult, RunResult } from "../src/types.ts";
import { baseRun, check } from "./report-helpers.ts";

const contains = (ok: boolean, weight = 1): Partial<CheckResult> => ({ kind: "contains", status: ok ? "pass" : "fail", score: ok ? 1 : 0, weight, judged: false });
const rubric = (status: "pass" | "fail" | "skipped", weight = 1): Partial<CheckResult> => ({ kind: "llm-rubric", status, score: status === "pass" ? 1 : 0, weight, judged: true });

function theCase(caseId: string, checks: Array<Partial<CheckResult>>, extra: Partial<CaseResult> = {}): CaseResult {
  return { caseId, output: "", exitCode: 0, durationMs: 1, checks: checks.map((c, i) => check({ id: `case:${caseId}/k#${i}`, ...c })), ...extra };
}

/** A run whose summary is computed from its checks, as the runner writes it. */
function honest(cases: CaseResult[]): RunResult {
  return baseRun({ cases, summary: summarise(cases.flatMap((c) => c.checks)) });
}

function write(run: RunResult): string {
  const file = join(mkdtempSync(join(tmpdir(), "ms-unscored-gate-")), "r.json");
  writeFileSync(file, JSON.stringify(run));
  return file;
}

const opts = { alpha: 0.05, iterations: 500, seed: 1 };
const comparison = (base: RunResult, cand: RunResult) => compareRuns(loadRun(write(base), "baseline"), loadRun(write(cand), "candidate"), opts);

const ids = (n: number, prefix = "c") => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

/** The reviewer's repro as results: 12 passing cases; in the candidate c1-c6 fail with weight 0, c7-c8 have no checks. */
const baseline = honest(ids(12).map((id) => theCase(id, [contains(true)])));
const emptied = honest(
  ids(12).map((id, i) => {
    if (i < 6) return theCase(id, [contains(false, 0)]);
    if (i < 8) return theCase(id, []);
    return theCase(id, [contains(true)]);
  }),
);

const REPRO_REASON =
  '8 cases have a score in the baseline and none in the candidate ("c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"; 6 because their checks have weight 0, 2 because they have no checks), and a case with no score could hide a regression; use --allow-missing if that was on purpose';

function capture(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: {}, cwd }, out: () => out.join(""), err: () => err.join("") };
}

describe("cases the candidate no longer scores, end to end (review 7, finding 2.1)", () => {
  // The reviewer's suites from /tmp/rev7/cmp, run with the real CLI.
  const line = (id: string, output: string, assert: string) => `  - { id: ${id}, input: x, output: ${output}, assert: ${assert} }\n`;
  const good = "[ { type: contains, value: good } ]";
  const head = "version: 2\nname: s\nthreshold: 0.5\ncases:\n";
  const baseSuite = head + ids(12).map((id) => line(id, "good", good)).join("");
  const candSuite =
    head +
    ids(12)
      .map((id, i) => {
        if (i < 6) return line(id, "bad", "[ { type: contains, value: good, weight: 0 } ]");
        if (i < 8) return line(id, "bad", "[]");
        return line(id, "good", good);
      })
      .join("");

  async function runBoth(): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "ms-unscored-e2e-"));
    writeFileSync(join(dir, "base.yml"), baseSuite);
    writeFileSync(join(dir, "cand.yml"), candSuite);
    expect(await main(["run", "--config", "base.yml", "--out", "b"], capture(dir).io)).toBe(0);
    const cand = capture(dir);
    // The candidate run passes its own threshold: the emptied cases do not count.
    expect(await main(["run", "--config", "cand.yml", "--out", "c"], cand.io)).toBe(0);
    expect(cand.out()).toContain("s: 100% (threshold 50%) PASSED");
    return dir;
  }

  it.each(["significant", "any"])("fails --fail-on-regression %s (exit 1), and passes with --allow-missing", async (policy) => {
    const dir = await runBoth();
    const failed = capture(dir);
    expect(await main(["compare", "b/results.json", "c/results.json", "--fail-on-regression", policy], failed.io)).toBe(1);
    expect(failed.err()).toBe(`markscheme: failing because of --fail-on-regression ${policy}: ${REPRO_REASON}\n`);
    expect(failed.out()).toContain("| c1 | pass, 100% | fail, checks have weight 0 | unscored |");
    expect(failed.out()).toContain("| c7 | pass, 100% | no checks | unscored |");
    expect(failed.out()).toContain("- 8 cases were not scored in the candidate (6 because their checks have weight 0, 2 because they have no checks); they are left out of every test.");
    expect(failed.out()).not.toContain("no checks ran");
    expect(failed.out()).not.toContain("skipped");
    const allowed = capture(dir);
    expect(await main(["compare", "b/results.json", "c/results.json", "--fail-on-regression", policy, "--allow-missing"], allowed.io)).toBe(0);
    expect(allowed.err()).toBe("");
  });

  it("never fails the other way round: unscored in the baseline, scored in the candidate", async () => {
    const dir = await runBoth();
    for (const policy of ["significant", "any"]) {
      const c = capture(dir);
      expect(await main(["compare", "c/results.json", "b/results.json", "--fail-on-regression", policy], c.io)).toBe(0);
      expect(c.err()).toBe("");
      expect(c.out()).toContain("- 8 cases were not scored in the baseline (6 because their checks have weight 0, 2 because they have no checks); they are left out of every test.");
    }
  });

  it("does not fail under --fail-on-regression none", async () => {
    const dir = await runBoth();
    expect(await main(["compare", "b/results.json", "c/results.json"], capture(dir).io)).toBe(0);
  });

  it("puts the reason in the JSON gate", async () => {
    const dir = await runBoth();
    const c = capture(dir);
    expect(await main(["compare", "b/results.json", "c/results.json", "--fail-on-regression", "any", "--json"], c.io)).toBe(1);
    expect(JSON.parse(c.out()).gate).toEqual({ policy: "any", allowMissing: false, failed: true, reason: REPRO_REASON });
  });
});

describe("the unscored rule of the gate", () => {
  it.each(["significant", "any"] as const)("fails %s for the repro results and passes it with allowMissing", (policy) => {
    const r = comparison(baseline, emptied);
    expect(r.counts).toMatchObject({ unscored: 8, same: 4, regressed: 0 });
    expect(r.verdict).toBe("no significant change");
    expect(gate(policy, r)).toEqual({ failed: true, reason: REPRO_REASON });
    expect(gate(policy, r, { allowMissing: true })).toEqual({ failed: false, reason: "" });
    expect(gate("none", r)).toEqual({ failed: false, reason: "" });
  });

  it("fails on one case whose checks all have weight 0, naming it in the singular", () => {
    const r = comparison(honest([theCase("a", [contains(true)])]), honest([theCase("a", [contains(true, 0)])]));
    expect(gate("any", r).reason).toBe(
      '1 case has a score in the baseline and none in the candidate ("a"; its checks have weight 0), and a case with no score could hide a regression; use --allow-missing if that was on purpose',
    );
  });

  it("fails when the checks that ran have weight 0 and the rest were skipped", () => {
    const r = comparison(honest([theCase("a", [contains(true)])]), honest([theCase("a", [contains(true, 0), rubric("skipped")])]));
    expect(r.cases[0]?.judgingGap).toBeNull();
    expect(gate("significant", r).reason).toContain('("a"; its checks that ran have weight 0 and the rest were skipped)');
  });

  it("fails when the candidate swapped its checks for judged ones that were all skipped", () => {
    const r = comparison(honest([theCase("a", [contains(true)])]), honest([theCase("a", [rubric("skipped")])]));
    expect(r.skippedJudged.candidate.cases).toEqual([]);
    expect(gate("any", r).reason).toContain('("a"; all its checks were skipped)');
  });

  it("joins the missing and unscored reasons, and --allow-missing lifts both", () => {
    const base = honest([theCase("gone", [contains(true)]), theCase("w", [contains(true)])]);
    const cand = honest([theCase("w", [contains(false, 0)])]);
    const r = comparison(base, cand);
    expect(gate("any", r).reason).toBe(
      '1 baseline case is missing from the candidate ("gone"), and a dropped case could hide a regression; use --allow-missing if it was removed on purpose; 1 case has a score in the baseline and none in the candidate ("w"; its checks have weight 0), and a case with no score could hide a regression; use --allow-missing if that was on purpose',
    );
    expect(gate("any", r, { allowMissing: true })).toEqual({ failed: false, reason: "" });
  });

  it("lists the first 10 cases and counts the rest", () => {
    const many = ids(13);
    const r = comparison(honest(many.map((id) => theCase(id, [contains(true)]))), honest(many.map((id) => theCase(id, []))));
    expect(gate("any", r).reason).toBe(
      '13 cases have a score in the baseline and none in the candidate ("c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10" and 3 more; they have no checks), and a case with no score could hide a regression; use --allow-missing if that was on purpose',
    );
  });

  it("does not count a case unscored in both runs", () => {
    const run = honest([theCase("a", [contains(true, 0)]), theCase("b", [])]);
    const r = comparison(run, run);
    expect(r.counts.unscored).toBe(2);
    expect(gate("any", r)).toEqual({ failed: false, reason: "" });
  });

  it("does not count a case unscored in the baseline and scored in the candidate", () => {
    const r = comparison(honest([theCase("a", [contains(false, 0)]), theCase("b", [])]), honest([theCase("a", [contains(true)]), theCase("b", [contains(true)])]));
    expect(r.counts.unscored).toBe(2);
    expect(gate("significant", r)).toEqual({ failed: false, reason: "" });
    expect(gate("any", r)).toEqual({ failed: false, reason: "" });
  });

  it("leaves a judging gap with no deterministic check in either run to the skipped rule", () => {
    const r = comparison(honest([theCase("j", [rubric("pass")])]), honest([theCase("j", [rubric("skipped")])]));
    expect(r.cases[0]?.noScore).toEqual({ baseline: "no checks", candidate: "no checks" });
    expect(gate("any", r).reason).not.toContain("a score in the baseline and none in the candidate");
    expect(gate("any", r, { allowMissing: false, allowSkipped: true })).toEqual({ failed: false, reason: "" });
  });

  it("still fails a judging gap whose deterministic checks lost their weight, even with allowSkipped", () => {
    const r = comparison(honest([theCase("j", [contains(true), rubric("pass")])]), honest([theCase("j", [contains(false, 0), rubric("skipped")])]));
    expect(r.cases[0]?.judgingGap).toEqual({ candidateSkipped: 1, baselineSkipped: 0 });
    expect(gate("any", r, { allowMissing: false, allowSkipped: true }).reason).toBe(
      '1 case has a score in the baseline and none in the candidate ("j"; its deterministic checks have weight 0), and a case with no score could hide a regression; use --allow-missing if that was on purpose',
    );
    expect(gate("any", r, { allowMissing: true, allowSkipped: true })).toEqual({ failed: false, reason: "" });
  });

  it("fails on a repeated case whose attempts have no checks in the candidate", () => {
    const attempts = [1, 2].map((attempt) => ({ attempt, output: "", exitCode: 0, durationMs: 1, score: 1, passed: true }));
    const base = honest([theCase("a", [1, 2].map((attempt) => ({ ...contains(true), details: { attempt } })), { attempts })]);
    const cand = honest([theCase("a", [], { attempts: attempts.map((a) => ({ ...a, score: null, passed: null })) })]);
    expect(gate("significant", comparison(base, cand)).reason).toContain('("a"; it has no checks)');
  });
});

describe("why a case has no score", () => {
  it("names the cause over the checks compared", () => {
    expect(noScoreCause(theCase("a", [contains(true)]))).toBeNull();
    expect(noScoreCause(theCase("a", []))).toBe("no checks");
    expect(noScoreCause(theCase("a", [rubric("skipped"), rubric("skipped")]))).toBe("all skipped");
    expect(noScoreCause(theCase("a", [contains(false, 0), contains(true, 0)]))).toBe("weight 0");
    expect(noScoreCause(theCase("a", [contains(false, 0), rubric("skipped", 3)]))).toBe("ran with weight 0");
    // Only the checks that are not judged count with judgedLeftOut.
    expect(noScoreCause(theCase("a", [rubric("pass")]), true)).toBe("no checks");
    expect(noScoreCause(theCase("a", [contains(true, 0), rubric("pass")]), true)).toBe("weight 0");
    expect(noScoreCause(theCase("a", [contains(true), rubric("skipped")]), true)).toBeNull();
  });

  it("says it as a clause about one case or several", () => {
    expect(noScoreClause("no checks", false)).toBe("it has no checks");
    expect(noScoreClause("no checks", true, true)).toBe("they have no deterministic checks");
    expect(noScoreClause("all skipped", true)).toBe("all their checks were skipped");
    expect(noScoreClause("weight 0", false)).toBe("its checks have weight 0");
    expect(noScoreClause("ran with weight 0", true)).toBe("their checks that ran have weight 0 and the rest were skipped");
  });

  it("gives one clause for a shared cause and a count for each of several", () => {
    const weight0 = { cause: "weight 0" as const, deterministicOnly: false };
    const none = { cause: "no checks" as const, deterministicOnly: false };
    expect(noScoreBreakdown([weight0])).toBe("its checks have weight 0");
    expect(noScoreBreakdown([weight0, weight0])).toBe("their checks have weight 0");
    expect(noScoreBreakdown([none, weight0, weight0])).toBe("1 because it has no checks, 2 because their checks have weight 0");
    expect(noScoreBreakdown([none, { ...none, deterministicOnly: true }])).toBe("1 because it has no checks, 1 because it has no deterministic checks");
  });

  it("shows what happened in the table, never 'no checks ran' for checks that ran", () => {
    const base = honest([theCase("w", [contains(true)]), theCase("p", [contains(true)]), theCase("e", [contains(true)]), theCase("s", [contains(true)])]);
    const cand = honest([
      theCase("w", [contains(false, 0)]),
      theCase("p", [contains(true, 0), rubric("skipped")]),
      theCase("e", []),
      theCase("s", [rubric("skipped")]),
    ]);
    const md = renderMarkdown(comparison(base, cand), 4, 4);
    expect(md).toContain("| w | pass, 100% | fail, checks have weight 0 | unscored |");
    expect(md).toContain("| p | pass, 100% | pass, checks that ran have weight 0, the rest skipped | unscored |");
    expect(md).toContain("| e | pass, 100% | no checks | unscored |");
    expect(md).toContain("| s | pass, 100% | all checks skipped | unscored |");
    expect(md).toContain(
      "- 4 cases were not scored in the candidate (1 because its checks have weight 0, 1 because its checks that ran have weight 0 and the rest were skipped, 1 because it has no checks, 1 because all its checks were skipped); they are left out of every test.",
    );
  });

  it("shows a judging gap's deterministic checks with weight 0 in the table", () => {
    const r = comparison(honest([theCase("j", [contains(true), rubric("pass")])]), honest([theCase("j", [contains(false, 0), rubric("skipped")])]));
    expect(renderMarkdown(r, 1, 1)).toContain("| j | pass, 100% (deterministic only) | fail, deterministic checks have weight 0 | unscored; judged checks skipped in the candidate, not compared |");
  });
});
