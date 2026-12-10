// Review R11 2.1: an `attempts` array added to a case the suite runs once made that case count towards the suite's
// pass^k, which dropped k to 1, set the pass-hat-k output and turned the badge into "pass^1". The runner stores
// attempts only for a case that runs more than once, so rejudge refuses stored attempts on a case that runs once.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { planRun, rescoreCase } from "../src/rejudge/index.ts";
import type { AttemptResult, CaseResult, CheckResult, RunResult, SuiteCase, SuiteConfig } from "../src/types.ts";

/** Prints "good" for a steady case, and for a flaky case only on its first attempt. */
const AGENT = `
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  const flaky = input.startsWith("flaky");
  process.stdout.write(!flaky || (process.env.MARKSCHEME_ATTEMPT ?? "1") === "1" ? "good" : "bad");
});
`;

/** The reviewer's suite: two cases the suite runs three times, and one case that runs once. */
const SUITE = `version: 2
name: forge1
threshold: 0.5
repeat: 3
badge: pass_hat_k
run:
  command: node agent.cjs
cases:
  - {id: a, input: flaky a, assert: [{type: contains, value: good}]}
  - {id: b, input: flaky b, assert: [{type: contains, value: good}]}
  - {id: c, input: steady, repeat: 1, assert: [{type: contains, value: good}]}
`;

function capture(dir: string, env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env, cwd: dir }, out: () => out.join(""), err: () => err.join("") };
}

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "ms-r12-forge-"));
  writeFileSync(join(dir, "agent.cjs"), AGENT);
  writeFileSync(join(dir, "markscheme.yml"), SUITE);
  return dir;
}

const RESULTS = "out/results.json";

function readRun(dir: string, path = RESULTS): RunResult {
  return JSON.parse(readFileSync(join(dir, path), "utf8")) as RunResult;
}

/** Adds one stored attempt to case "c", copied from the case as the reviewer's forgery did. */
function forgeSingleAttempt(dir: string): void {
  const run = readRun(dir);
  const c = run.cases.find((x) => x.caseId === "c") as CaseResult;
  c.attempts = [{ attempt: 1, output: c.output, exitCode: c.exitCode, durationMs: c.durationMs, score: 1, passed: true }];
  writeFileSync(join(dir, RESULTS), JSON.stringify(run));
}

async function rejudge(dir: string, args: string[] = []) {
  const outputs = join(dir, "gho");
  writeFileSync(outputs, "");
  const c = capture(dir, { GITHUB_OUTPUT: outputs });
  const code = await main(["rejudge", "--results", RESULTS, "--config", "markscheme.yml", "--out", "judged", ...args], c.io);
  return { code, out: c.out(), err: c.err(), outputs: readFileSync(outputs, "utf8") };
}

describe("rejudge refuses stored attempts on a case that runs once (R11 2.1)", () => {
  it("honest run: pass-hat-k stays empty because case c runs once", async () => {
    const dir = project();
    // Nothing is deferred (the suite has no judged check), so the run exits by its threshold: 43% is under 50%.
    expect(await main(["run", "--defer-judge", "--out", "out"], capture(dir).io)).toBe(1);
    expect(readRun(dir).cases.find((c) => c.caseId === "c")?.attempts).toBeUndefined();
    const { code, out, outputs } = await rejudge(dir);
    // 4 of the 7 checks fail (the flaky cases' later attempts): 43%, below the threshold of 50%.
    expect(code).toBe(1);
    expect(out).toContain("43%");
    expect(outputs).toMatch(/^pass-hat-k=$/m);
  });

  it("reviewer repro: one forged attempt on case c is refused with exit 2 and writes no pass-hat-k", async () => {
    const dir = project();
    // Nothing is deferred (the suite has no judged check), so the run exits by its threshold: 43% is under 50%.
    expect(await main(["run", "--defer-judge", "--out", "out"], capture(dir).io)).toBe(1);
    forgeSingleAttempt(dir);
    const { code, out, err, outputs } = await rejudge(dir);
    expect(code).toBe(2);
    expect(err).toContain('case "c" has stored attempts in the results, but the suite file runs it once');
    expect(out).not.toContain("pass^1");
    expect(outputs).not.toMatch(/^pass-hat-k=0/m);
  });

  it("refuses a forged attempt when the run's --repeat 1 makes every case run once", async () => {
    const dir = project();
    expect(await main(["run", "--defer-judge", "--repeat", "1", "--out", "out"], capture(dir).io)).toBe(0);
    expect(readRun(dir).cases.every((c) => c.attempts === undefined)).toBe(true);
    expect((await rejudge(dir, ["--repeat", "1"])).code).toBe(0);
    forgeSingleAttempt(dir);
    const { code, err } = await rejudge(dir, ["--repeat", "1"]);
    expect(code).toBe(2);
    expect(err).toContain('case "c" has stored attempts in the results, but --repeat 1 runs it once');
  });
});

describe("planRun and rescoreCase on a case that runs once", () => {
  const sc = (id: string, over: Partial<SuiteCase> = {}): SuiteCase => ({ id, input: "", assert: [{ type: "contains", value: "x" }], ...over });
  const config = (cases: SuiteCase[]): SuiteConfig => ({ version: 1, name: "s", threshold: 0.5, cases });
  const check: CheckResult = { id: "case:a/contains#0", kind: "contains", status: "pass", score: 1, weight: 1, judged: false, message: "" };
  const one: AttemptResult = { attempt: 1, output: "x", exitCode: 0, durationMs: 0, score: 1, passed: true };
  const run = (cases: CaseResult[]): RunResult =>
    ({ schema: "markscheme.run/v1", suite: "s", startedAt: "", finishedAt: "", harnessVersion: "2", judge: { id: null, available: false }, threshold: 0.5, passed: true, failureReasons: [], cases }) as unknown as RunResult;
  const single: CaseResult = { caseId: "a", output: "x", exitCode: 0, durationMs: 0, checks: [check] };

  it("planRun accepts a single-run case with no stored attempts", () => {
    expect(planRun(run([single]), config([sc("a")])).map((p) => p.groups.length)).toEqual([1]);
  });

  it("planRun refuses one stored attempt on a case that runs once, with or without assertions", () => {
    expect(() => planRun(run([{ ...single, attempts: [one] }]), config([sc("a")]))).toThrow('case "a" has stored attempts in the results, but the suite file runs it once');
    expect(() => planRun(run([{ ...single, checks: [], attempts: [one] }]), config([sc("a", { assert: [] })]))).toThrow(
      'case "a" has stored attempts in the results, but the suite file runs it once',
    );
  });

  it("rescoreCase gives a case that ran once no attempts and no reliability, whatever was stored", () => {
    const stored: CaseResult = { ...single, attempts: [one], reliability: { n: 1, passes: 1 } as unknown as CaseResult["reliability"] };
    const result = rescoreCase(stored, [[check]]);
    expect(result.attempts).toBeUndefined();
    expect(result.reliability).toBeUndefined();
    expect(result.checks).toEqual([check]);
  });
});
