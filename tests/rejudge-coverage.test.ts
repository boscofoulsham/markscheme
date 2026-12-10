// rejudge refuses a results.json that does not cover the suite exactly: a deleted case, check or attempt, or an extra
// case, would change which checks are judged and so the verdict. Each refusal is a UsageError (exit 2), made before
// any judge call, and writes no results.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { createMockJudge } from "../src/judge/index.ts";
import { expectedAttempts, planCase, planRun, rejudgeRun, suiteAttempts } from "../src/rejudge/index.ts";
import type { CaseResult, CheckResult, RunResult, SuiteCase, SuiteConfig } from "../src/types.ts";

function capture(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: {}, cwd },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

/** Prints "GOOD" or "BAD" (from the input) and the attempt number. */
const AGENT = `
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => process.stdout.write((input.includes("good") ? "GOOD" : "BAD") + " answer, attempt " + (process.env.MARKSCHEME_ATTEMPT ?? "1")));
`;

const FIXTURE = { bySubstring: { GOOD: { pass: true, score: 1, reason: "meets it" }, BAD: { pass: false, score: 0, reason: "misses it" } } };

/** Two cases, each with a deterministic check and a rubric, run three times. */
const REPEATED = `
name: coverage
threshold: 0.5
repeat: 3
run:
  command: node agent.cjs
cases:
  - id: good
    input: a good question
    assert:
      - type: contains
        value: answer
      - type: llm-rubric
        value: The answer is good.
  - id: bad
    input: a bad question
    assert:
      - type: contains
        value: answer
      - type: llm-rubric
        value: The answer is good.
`;

/** The reviewer's suite: one case with only a deterministic check, and the only judged check in another case. */
const ONE_JUDGED = `
name: one-judged
threshold: 0.8
cases:
  - id: plain
    input: anything
    output: an answer
    assert:
      - type: contains
        value: answer
  - id: judged
    input: a bad question
    output: BAD answer
    assert:
      - type: llm-rubric
        value: The answer is good.
`;

function project(suite: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-cover-"));
  writeFileSync(join(dir, "agent.cjs"), AGENT);
  writeFileSync(join(dir, "markscheme.yml"), suite);
  writeFileSync(join(dir, "judge.json"), JSON.stringify(FIXTURE));
  return dir;
}

const RESULTS = "eval/results.json";
const readRun = (dir: string, path = RESULTS) => JSON.parse(readFileSync(join(dir, path), "utf8")) as RunResult;

async function deferredRun(dir: string, extra: string[] = []): Promise<void> {
  expect(await main(["run", "--defer-judge", "--out", "eval", ...extra], capture(dir).io)).toBe(0);
}

/** Rewrites the stored results, as a reviewer with write access to the artifact could. */
function tamper(dir: string, edit: (run: RunResult) => void): void {
  const run = readRun(dir);
  edit(run);
  writeFileSync(join(dir, RESULTS), JSON.stringify(run));
}

async function rejudge(dir: string, args: string[] = []) {
  const c = capture(dir);
  const code = await main(["rejudge", "--results", RESULTS, "--out", "judged", "--judge", `mock:${join(dir, "judge.json")}`, ...args], c.io);
  return { code, out: c.out(), err: c.err() };
}

const caseOf = (run: RunResult, id: string) => run.cases.find((c) => c.caseId === id) as CaseResult;

describe("rejudge refuses results that do not cover the suite", () => {
  it("reviewer repro: the only case with a judged check deleted from results.json", async () => {
    const dir = project(ONE_JUDGED);
    await deferredRun(dir);
    tamper(dir, (run) => void (run.cases = run.cases.filter((c) => c.caseId !== "judged")));
    const { code, out, err } = await rejudge(dir, ["--require-judge"]);
    expect(code).toBe(2);
    expect(err).toContain('case "judged" of the suite file is missing from the results, so its checks would never be judged.');
    expect(err).toContain("Use the suite file the run used, and the results.json that run wrote.");
    expect(out).not.toContain("PASSED");
    expect(existsSync(join(dir, "judged"))).toBe(false);
  });

  it("names every missing case at once", async () => {
    const dir = project(ONE_JUDGED);
    await deferredRun(dir);
    tamper(dir, (run) => void (run.cases = []));
    const { code, err } = await rejudge(dir);
    expect(code).toBe(2);
    expect(err).toContain('cases "plain", "judged" of the suite file are missing from the results, so their checks would never be judged.');
  });

  it("a deleted check", async () => {
    const dir = project(REPEATED);
    await deferredRun(dir);
    tamper(dir, (run) => void caseOf(run, "bad").checks.splice(3, 1));
    const { code, err } = await rejudge(dir);
    expect(code).toBe(2);
    expect(err).toContain('case "bad" in the results does not match the suite file (5 checks for 2 assertions).');
    expect(existsSync(join(dir, "judged"))).toBe(false);
  });

  it("the rubric check of every attempt deleted and replaced by the deterministic one", async () => {
    const dir = project(REPEATED);
    await deferredRun(dir);
    tamper(dir, (run) => {
      const bad = caseOf(run, "bad");
      bad.checks = bad.checks.map((k, j) => (j % 2 === 1 ? { ...(bad.checks[j - 1] as CheckResult) } : k));
    });
    const { code, err } = await rejudge(dir);
    expect(code).toBe(2);
    expect(err).toContain('(check 2 is "case:bad/contains#0@1", the suite expects "case:bad/llm-rubric#1")');
  });

  it("fewer attempts in one case: the last attempt and its checks deleted", async () => {
    const dir = project(REPEATED);
    await deferredRun(dir);
    tamper(dir, (run) => {
      const bad = caseOf(run, "bad");
      bad.checks = bad.checks.slice(0, 4);
      bad.attempts = bad.attempts?.slice(0, 2);
    });
    const { code, err } = await rejudge(dir);
    expect(code).toBe(2);
    expect(err).toContain(
      'case "bad" has 2 attempts in the results, but the suite file runs it 3 times.',
    );
    expect(existsSync(join(dir, "judged"))).toBe(false);
  });

  it("an extra case", async () => {
    const dir = project(REPEATED);
    await deferredRun(dir);
    tamper(dir, (run) => void run.cases.push({ ...caseOf(run, "good"), caseId: "extra" }));
    const { code, err } = await rejudge(dir);
    expect(code).toBe(2);
    expect(err).toContain('case "extra" in the results is not in the suite file.');
  });

  it("checks of two attempts swapped", async () => {
    const dir = project(REPEATED);
    await deferredRun(dir);
    tamper(dir, (run) => {
      const good = caseOf(run, "good");
      good.checks = [...good.checks.slice(2, 4), ...good.checks.slice(0, 2), ...good.checks.slice(4)];
    });
    const { code, err } = await rejudge(dir);
    expect(code).toBe(2);
    expect(err).toContain('(check 1 is "case:good/contains#0@2", but it is in the place of attempt 1)');
  });
});

describe("rejudge accepts results that cover the suite", () => {
  it("happy path: judges every rubric check of every case and attempt", async () => {
    const dir = project(REPEATED);
    await deferredRun(dir);
    const { code, out } = await rejudge(dir);
    expect(code).toBe(0);
    expect(out).toContain("judged 6 rubric checks again");
    expect(readRun(dir, "judged/results.json").summary.counts).toEqual({ pass: 9, fail: 3, skipped: 0, error: 0 });
  });

  it("the reviewer's suite, with nothing deleted, is judged and fails on the bad answer", async () => {
    const dir = project(ONE_JUDGED);
    await deferredRun(dir);
    const { code, out } = await rejudge(dir, ["--require-judge"]);
    expect(code).toBe(1);
    expect(out).toContain("judged 1 rubric check again");
  });

  it("a run with --repeat records it, and rejudge checks the counts against it", async () => {
    const dir = project(REPEATED);
    await deferredRun(dir, ["--repeat", "2"]);
    expect(readRun(dir).repeatOverride).toBe(2);
    const { code, out } = await rejudge(dir, ["--repeat", "2"]);
    expect(code).toBe(0);
    expect(out).toContain("judged 4 rubric checks again");
    expect(readRun(dir, "judged/results.json").cases.map((c) => c.attempts?.length)).toEqual([2, 2]);
    expect(readRun(dir, "judged/results.json").repeatOverride).toBe(2);
  });

  it("the same number of attempts deleted from every case is refused", async () => {
    const dir = project(REPEATED);
    await deferredRun(dir);
    tamper(dir, (run) => {
      for (const c of run.cases) {
        c.checks = c.checks.filter((check) => !check.id.endsWith("@3"));
        c.attempts = c.attempts?.slice(0, 2);
      }
    });
    const { code, err } = await rejudge(dir);
    expect(code).toBe(2);
    expect(err).toContain("has 2 attempts in the results, but the suite file runs it 3 times");
  });

  it("a forged repeatOverride that does not match rejudge's --repeat is refused", async () => {
    const dir = project(REPEATED);
    await deferredRun(dir, ["--repeat", "2"]);
    tamper(dir, (run) => {
      run.repeatOverride = 7;
    });
    const { code, err } = await rejudge(dir, ["--repeat", "2"]);
    expect(code).toBe(2);
    expect(err).toContain("results.json says the run used --repeat 7, but rejudge was given --repeat 2");
  });

  it("a run with --repeat 1 on a repeated suite", async () => {
    const dir = project(REPEATED);
    await deferredRun(dir, ["--repeat", "1"]);
    const { code, out } = await rejudge(dir, ["--repeat", "1"]);
    expect(code).toBe(0);
    expect(out).toContain("judged 2 rubric checks again");
  });
});

describe("matching building blocks", () => {
  const sc = (id: string, over: Partial<SuiteCase> = {}): SuiteCase => ({ id, input: "", assert: [{ type: "contains", value: "x" }], ...over });
  const config = (cases: SuiteCase[], repeat?: number): SuiteConfig => ({ version: 1, name: "s", threshold: 0.5, cases, ...(repeat === undefined ? {} : { repeat }) });
  const check = (id: string): CheckResult => ({ id, kind: "contains", status: "pass", score: 1, weight: 1, judged: false, message: "" });
  const stored = (n: number) => Array.from({ length: n }, (_, i) => ({ attempt: i + 1, output: "x", exitCode: 0, durationMs: 0, score: 1, passed: true }));
  const result = (id: string, attempts: number): CaseResult => ({
    caseId: id,
    output: "x",
    exitCode: 0,
    durationMs: 0,
    checks: Array.from({ length: attempts }, (_, i) => check(attempts > 1 ? `case:${id}/contains#0@${i + 1}` : `case:${id}/contains#0`)),
    ...(attempts > 1 ? { attempts: stored(attempts) } : {}),
  });
  const run = (cases: CaseResult[]): RunResult =>
    ({ schema: "markscheme.run/v1", suite: "s", startedAt: "", finishedAt: "", harnessVersion: "2", judge: { id: null, available: false }, threshold: 0.5, passed: true, failureReasons: [], cases }) as unknown as RunResult;

  it("suiteAttempts: the case's repeat, else the suite's, else 1", () => {
    expect(suiteAttempts(sc("a", { repeat: 4 }), config([], 2))).toBe(4);
    expect(suiteAttempts(sc("a"), config([], 2))).toBe(2);
    expect(suiteAttempts(sc("a"), config([]))).toBe(1);
  });

  it("expectedAttempts uses the run's --repeat for every case it applies to, and keeps a fixed-output case's own repeat", () => {
    const fixed = sc("f", { output: "x", repeat: 1 });
    expect(expectedAttempts(sc("a", { repeat: 5 }), config([], 3), 2)).toBe(2);
    expect(expectedAttempts(fixed, config([], 3), 2)).toBe(1);
    // A fixed output with no repeat of its own takes the flag's k like any other case.
    expect(expectedAttempts(sc("g", { output: "x" }), config([], 3), 2)).toBe(2);
    expect(expectedAttempts(sc("a", { repeat: 5 }), config([], 3), undefined)).toBe(5);
  });

  it("planRun refuses a repeatOverride that is not a whole number from 1 to 100", () => {
    expect(() => planRun({ ...run([result("a", 1)]), repeatOverride: 0 }, config([sc("a")]))).toThrow("repeatOverride in the results must be a whole number");
    expect(() => planRun({ ...run([result("a", 1)]), repeatOverride: 1.5 }, config([sc("a")]))).toThrow("repeatOverride in the results must be a whole number");
  });

  it("planRun accepts the suite's own counts, including a case-level repeat, and keeps the results' order", () => {
    const planned = planRun(run([result("b", 3), result("a", 2)]), config([sc("a"), sc("b", { repeat: 3 })], 2));
    expect(planned.map((p) => [p.c.caseId, p.groups.length])).toEqual([["b", 3], ["a", 2]]);
  });

  it("planRun refuses counts that differ from the suite's when no --repeat was recorded", () => {
    expect(() => planRun(run([result("a", 2), result("b", 1)]), config([sc("a"), sc("b", { repeat: 3 })], 2))).toThrow(
      'case "b" has 1 attempt in the results, but the suite file runs it 3 times',
    );
  });

  it("planCase gives a case with no assertions one empty group per stored attempt", () => {
    const empty = sc("e", { assert: [] });
    expect(planCase({ ...result("e", 1), checks: [] }, empty)).toEqual([[]]);
    expect(planCase({ ...result("e", 1), checks: [], attempts: stored(3) }, empty)).toEqual([[], [], []]);
    const suite = config([sc("e", { assert: [], repeat: 3 }), sc("a")], 2);
    expect(planRun(run([{ ...result("e", 1), checks: [], attempts: stored(3) }, result("a", 2)]), suite).map((p) => p.groups.length)).toEqual([3, 2]);
    expect(() => planRun(run([{ ...result("e", 1), checks: [] }, result("a", 2)]), suite)).toThrow('case "e" has 1 attempt in the results, but the suite file runs it 3 times');
  });

  it("planCase accepts an attempt suffix only for the attempt it is in", () => {
    const one = sc("a");
    expect(planCase(result("a", 1), one)).toHaveLength(1);
    expect(planCase({ ...result("a", 1), checks: [check("case:a/contains#0@1")] }, one)).toHaveLength(1);
    expect(() => planCase({ ...result("a", 1), checks: [check("case:a/contains#0@2")] }, one)).toThrow("it is in the place of attempt 1");
  });

  it("rejudgeRun refuses before calling the judge", async () => {
    let calls = 0;
    const judge = { ...createMockJudge(), judge: async () => void calls++ as never };
    await expect(rejudgeRun(run([result("a", 1)]), config([sc("a"), sc("b")]), { judge, requireJudge: true })).rejects.toThrow('case "b" of the suite file is missing');
    expect(calls).toBe(0);
  });
});
