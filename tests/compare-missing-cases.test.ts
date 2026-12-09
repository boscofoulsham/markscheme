// Under --fail-on-regression significant or any, baseline cases missing from the candidate fail the gate, so deleting
// the cases that regressed cannot pass it. --allow-missing (action input allow-missing) restores the old behaviour:
// a warning only. Cases new in the candidate are fine.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { compareRuns, gate, MAX_MISSING_LISTED } from "../src/compare/analyse.ts";
import type { FailPolicy } from "../src/compare/analyse.ts";
import { cmdCompare } from "../src/compare/index.ts";
import { loadRun } from "../src/compare/load.ts";
import { summarise } from "../src/score.ts";
import type { CaseResult, RunResult } from "../src/types.ts";
import { baseRun, check } from "./report-helpers.ts";

function theCase(caseId: string, ok: boolean): CaseResult {
  const status = ok ? "pass" : "fail";
  return { caseId, output: "", exitCode: 0, durationMs: 1, checks: [check({ id: `case:${caseId}/contains#0`, status, score: ok ? 1 : 0 })] };
}

function honest(cases: CaseResult[]): RunResult {
  return baseRun({ cases, summary: summarise(cases.flatMap((c) => c.checks)) });
}

const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

// 20 cases pass in the baseline. In the candidate, the 10 "r" cases regressed and were then deleted.
const baseline = honest([...ids("k", 10), ...ids("r", 10)].map((id) => theCase(id, true)));
const regressedThenDeleted = honest(ids("k", 10).map((id) => theCase(id, true)));
const withNewCases = honest([...ids("k", 10), ...ids("r", 10), ...ids("n", 3)].map((id) => theCase(id, true)));
const MISSING = '10 baseline cases are missing from the candidate ("r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9"), and a dropped case could hide a regression; use --allow-missing if they were removed on purpose';
const WARNING = "10 baseline cases are missing from the candidate and not counted in the test: check that no case was dropped to hide a regression";

function write(run: RunResult): string {
  const file = join(mkdtempSync(join(tmpdir(), "ms-missing-")), "r.json");
  writeFileSync(file, JSON.stringify(run));
  return file;
}

async function compare(base: RunResult, cand: RunResult, extra: string[]): Promise<{ code: number; json: Record<string, unknown>; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), env: {}, cwd: "/" };
  const code = await cmdCompare([write(base), write(cand), "--json", "--iterations", "500", ...extra], io);
  return { code, json: JSON.parse(out.join("")) as Record<string, unknown>, err: err.join("") };
}

function comparison(base: RunResult, cand: RunResult) {
  return compareRuns(loadRun(write(base), "baseline"), loadRun(write(cand), "candidate"), { alpha: 0.05, iterations: 500, seed: 1 });
}

describe("deleted regressed cases", () => {
  it.each(["significant", "any"])("fail the gate under %s (exit 1), naming how many and which", async (policy) => {
    const r = await compare(baseline, regressedThenDeleted, ["--fail-on-regression", policy]);
    expect(r.code).toBe(1);
    expect(r.err).toBe(`markscheme: failing because of --fail-on-regression ${policy}: ${MISSING}\n`);
    expect(r.json.gate).toEqual({ policy, allowMissing: false, failed: true, reason: MISSING });
    expect(r.json.warnings).toContain(WARNING);
  });

  it.each(["significant", "any"])("only warn under %s with --allow-missing, as before", async (policy) => {
    const r = await compare(baseline, regressedThenDeleted, ["--fail-on-regression", policy, "--allow-missing"]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.json.gate).toEqual({ policy, allowMissing: true, failed: false, reason: "" });
    expect(r.json.warnings).toContain(WARNING);
  });

  it("only warn under none", async () => {
    const r = await compare(baseline, regressedThenDeleted, ["--fail-on-regression", "none"]);
    expect(r.code).toBe(0);
    expect(r.json.gate).toEqual({ policy: "none", allowMissing: false, failed: false, reason: "" });
    expect(r.json.warnings).toContain(WARNING);
  });
});

describe("new cases in the candidate", () => {
  it.each(["significant", "any"])("do not fail the gate under %s", async (policy) => {
    const r = await compare(baseline, withNewCases, ["--fail-on-regression", policy]);
    expect(r.code).toBe(0);
    expect(r.json.counts).toMatchObject({ added: 3, removed: 0 });
  });
});

describe("gate with missing cases", () => {
  const missingResult = comparison(baseline, regressedThenDeleted);

  it("fails under significant and any by default, and never under none", () => {
    const policies: FailPolicy[] = ["significant", "any"];
    for (const policy of policies) expect(gate(policy, missingResult)).toEqual({ failed: true, reason: MISSING });
    expect(gate("none", missingResult)).toEqual({ failed: false, reason: "" });
  });

  it("does not fail with allowMissing", () => {
    expect(gate("any", missingResult, { allowMissing: true })).toEqual({ failed: false, reason: "" });
  });

  it(`names the first ${MAX_MISSING_LISTED} missing cases and counts the rest`, () => {
    const many = comparison(honest(ids("m", 13).map((id) => theCase(id, true))), honest([theCase("other", true)]));
    const listed = ids("m", MAX_MISSING_LISTED).map((id) => `"${id}"`).join(", ");
    expect(gate("significant", many).reason).toBe(`13 baseline cases are missing from the candidate (${listed} and 3 more), and a dropped case could hide a regression; use --allow-missing if they were removed on purpose`);
  });

  it("uses the singular for one missing case", () => {
    const one = comparison(honest([theCase("a", true), theCase("b", true)]), honest([theCase("a", true)]));
    expect(gate("any", one).reason).toBe('1 baseline case is missing from the candidate ("b"), and a dropped case could hide a regression; use --allow-missing if it was removed on purpose');
  });

  it("gives both reasons when a shared case regressed and a case is missing", () => {
    const both = comparison(honest([theCase("a", true), theCase("b", true)]), honest([theCase("a", false)]));
    expect(gate("any", both).reason).toBe('1 case went from pass to fail; 1 baseline case is missing from the candidate ("b"), and a dropped case could hide a regression; use --allow-missing if it was removed on purpose');
    expect(gate("any", both, { allowMissing: true })).toEqual({ failed: true, reason: "1 case went from pass to fail" });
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

/**
 * Runs the action's compare step script in a temporary folder, with the baseline at base.json and the candidate at
 * .markscheme/results.json. With a fake node, it records the arguments compare got; otherwise it runs the real CLI.
 */
function runCompareStep(allowMissing: string, fakeNode: boolean): { args: string[]; output: string } {
  const dir = mkdtempSync(join(tmpdir(), "ms-action-compare-"));
  mkdirSync(join(dir, ".markscheme"));
  writeFileSync(join(dir, "base.json"), JSON.stringify(baseline));
  writeFileSync(join(dir, ".markscheme", "results.json"), JSON.stringify(regressedThenDeleted));
  writeFileSync(join(dir, "out"), "");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  if (fakeNode) {
    writeFileSync(join(bin, "node"), `#!/usr/bin/env bash\nshift\nprintf '%s\\n' "$@" > "${join(dir, "args")}"\n`);
    chmodSync(join(bin, "node"), 0o755);
  }
  execFileSync("bash", ["-c", compareStep.run as string], {
    cwd: dir,
    env: {
      PATH: fakeNode ? `${bin}:${process.env.PATH}` : (process.env.PATH as string),
      GITHUB_OUTPUT: join(dir, "out"),
      MS_COMPARE_TO: "base.json",
      MS_FAIL_POLICY: "significant",
      MS_ALLOW_MISSING: allowMissing,
      MS_BADGE_BRANCH: "badges",
      MS_TOKEN: "",
      MS_ACTION_PATH: fakeNode ? "/action" : ROOT,
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const args = fakeNode ? readFileSync(join(dir, "args"), "utf8").trim().split("\n") : [];
  return { args, output: readFileSync(join(dir, "out"), "utf8") };
}

describe("action.yml allow-missing", () => {
  it('defaults to "false" and reaches the compare step only through env', () => {
    expect(action.inputs["allow-missing"]?.default).toBe("false");
    expect(compareStep.env?.MS_ALLOW_MISSING).toBe("${{ inputs.allow-missing }}");
    expect(compareStep.run).not.toMatch(/\$\{\{/);
  });

  it.each([
    ["true", true],
    ["false", false],
    ["", false],
    ["yes", false],
  ])('passes --allow-missing only for "%s" = true', (value, expected) => {
    const { args } = runCompareStep(value, true);
    expect(args.slice(0, 4)).toEqual(["compare", "base.json", ".markscheme/results.json", "--fail-on-regression"]);
    expect(args.includes("--allow-missing")).toBe(expected);
  });

  it("fails the comparison on deleted cases by default and passes it with allow-missing, with the real CLI", () => {
    expect(runCompareStep("false", false).output).toContain("compare-exit-code=1\n");
    const allowed = runCompareStep("true", false).output;
    expect(allowed).toContain("compare-exit-code=0\n");
    expect(allowed).toContain("verdict=no significant change\n");
  });
});
