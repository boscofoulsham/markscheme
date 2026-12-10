// markscheme rejudge and run --defer-judge: the agent runs with no judge, then a separate step judges the stored
// outputs and recomputes the score, reliability, badge and verdict, without running any agent code.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { attemptFailed, loadResults, parseResults, planCase, rejudgeRun } from "../src/rejudge/index.ts";
import { failureReasonsFor, rescoreCase } from "../src/rejudge/rescore.ts";
import { createMockJudge } from "../src/judge/index.ts";
import { parseSuite } from "../src/config.ts";
import { runSuite } from "../src/runner.ts";
import { summarise } from "../src/score.ts";
import { HARNESS_VERSION } from "../src/version.ts";
import type { CaseResult, CheckResult, RunResult, ShieldsBadge, SuiteCase } from "../src/types.ts";

function capture(cwd: string, env: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env, cwd },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

/** Prints "GOOD" or "BAD" (from the input) and the attempt number, and leaves a marker file each time it runs. */
const AGENT = `
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  require("node:fs").appendFileSync("agent-ran.txt", "x");
  process.stdout.write((input.includes("good") ? "GOOD" : "BAD") + " answer, attempt " + (process.env.MARKSCHEME_ATTEMPT ?? "1"));
});
`;

/** The mock judge passes outputs that contain GOOD and fails those that contain BAD. */
const FIXTURE = {
  bySubstring: { GOOD: { pass: true, score: 1, reason: "meets the rubric" }, BAD: { pass: false, score: 0, reason: "misses the rubric" } },
};

const SUITE = `
name: rejudge-suite
threshold: 0.7
repeat: 3
badge: pass_hat_k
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
        name: quality
`;

function project(suite = SUITE): string {
  const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-"));
  writeFileSync(join(dir, "agent.cjs"), AGENT);
  writeFileSync(join(dir, "markscheme.yml"), suite);
  writeFileSync(join(dir, "judge.json"), JSON.stringify(FIXTURE));
  return dir;
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

/** The mock judge spec for a project. The fixture path is read relative to the process, so it is made absolute. */
const mockSpec = (dir: string) => `mock:${join(dir, "judge.json")}`;

async function deferredRun(dir: string, extra: string[] = [], env: Record<string, string> = {}) {
  const c = capture(dir, env);
  const code = await main(["run", "--defer-judge", "--out", "eval", ...extra], c.io);
  return { code, out: c.out(), err: c.err(), run: readJson<RunResult>(join(dir, "eval/results.json")) };
}

async function rejudge(dir: string, args: string[], env: Record<string, string> = {}) {
  const c = capture(dir, env);
  const code = await main(["rejudge", "--results", "eval/results.json", "--out", "judged", ...args], c.io);
  return { code, out: c.out(), err: c.err() };
}

const statuses = (run: RunResult, kind: string) => run.cases.flatMap((c) => c.checks.filter((k) => k.kind === kind).map((k) => k.status));

describe("run --defer-judge", () => {
  it("builds no judge, skips the rubric checks, marks the run as not finished and exits 0", async () => {
    const dir = project();
    const { code, out, run } = await deferredRun(dir);
    expect(code).toBe(0);
    expect(run.judge).toEqual({ id: null, available: false });
    expect(statuses(run, "llm-rubric")).toEqual(Array(6).fill("skipped"));
    expect(run.passed).toBe(false);
    expect(run.failureReasons).toEqual(["judging deferred: 6 judged checks are not judged yet, so markscheme rejudge decides the verdict"]);
    expect(out).toContain("Run markscheme rejudge on these results, in a job that runs no agent code");
    // With the rubric skipped every attempt passes its one deterministic check, so pass^3 looks perfect for now.
    expect(run.reliability?.passHatK).toBe(1);
  });

  it("ignores a judge in the suite file and in MARKSCHEME_JUDGE, and warns when a judge key is set", async () => {
    const dir = project(SUITE.replace("threshold: 0.7", "threshold: 0.7\njudge: mock\nrequire_judge: true"));
    const { code, err, run } = await deferredRun(dir, [], { MARKSCHEME_JUDGE: "mock", ANTHROPIC_API_KEY: "sk-test-key-0123456789" });
    expect(code).toBe(0);
    expect(run.judge.id).toBeNull();
    expect(run.failureReasons.some((r) => r.startsWith("judge required"))).toBe(false);
    expect(err).toContain("warning: ANTHROPIC_API_KEY is set");
    expect(err).toContain("warning: MARKSCHEME_JUDGE is set");
    expect(err).not.toContain("sk-test-key");
  });

  it("refuses judge flags it would have to ignore", async () => {
    const dir = project();
    for (const flags of [["--judge", "mock"], ["--require-judge"], ["--judge-cache", "cache"], ["--escalate-to", "mock"]]) {
      const c = capture(dir);
      expect(await main(["run", "--defer-judge", ...flags], c.io), flags[0]).toBe(2);
      expect(c.err()).toContain(`--defer-judge builds no judge, so it cannot be used with ${flags[0]}`);
    }
    expect(existsSync(join(dir, "agent-ran.txt"))).toBe(false);
  });

  it("leaves a run with no judged checks as it is", async () => {
    const dir = project(SUITE.replace(/ {6}- type: llm-rubric\n {8}value: The answer is good.\n( {8}name: quality\n)?/g, ""));
    const { code, run } = await deferredRun(dir);
    expect(code).toBe(0);
    expect(run.passed).toBe(true);
    expect(run.failureReasons).toEqual([]);
  });
});

describe("markscheme rejudge", () => {
  it("judges the skipped rubric checks from the stored outputs and recomputes score, reliability and badge", async () => {
    const dir = project();
    await deferredRun(dir);
    rmSync(join(dir, "agent-ran.txt"));
    const { code, out } = await rejudge(dir, ["--judge", mockSpec(dir)]);
    expect(code).toBe(0);
    expect(out).toContain(`judged 6 rubric checks again with ${mockSpec(dir)}\n`);
    const run = readJson<RunResult>(join(dir, "judged/results.json"));
    const [good, bad] = run.cases as [CaseResult, CaseResult];
    expect(good.checks.filter((k) => k.judged).map((k) => [k.id, k.status])).toEqual([
      ["case:good/llm-rubric#1@1", "pass"],
      ["case:good/llm-rubric#1@2", "pass"],
      ["case:good/llm-rubric#1@3", "pass"],
    ]);
    expect(bad.checks.filter((k) => k.judged).map((k) => k.status)).toEqual(["fail", "fail", "fail"]);
    expect(bad.checks[1]?.message).toBe("quality: rubric not met: misses the rubric");
    expect(bad.checks[3]?.details).toMatchObject({ attempt: 2, name: "quality", reason: "misses the rubric" });
    // 9 of 12 checks pass: every deterministic check, and the good case's rubric.
    expect(run.summary).toEqual({ deterministic: 1, judged: 0.5, overall: 0.75, counts: { pass: 9, fail: 3, skipped: 0, error: 0 }, judgeSkipped: 0 });
    expect(run.judge).toEqual({ id: mockSpec(dir), available: true });
    expect(run.passed).toBe(true);
    expect(run.failureReasons).toEqual([]);
    expect(bad.attempts?.map((a) => [a.score, a.passed])).toEqual([[0.5, false], [0.5, false], [0.5, false]]);
    expect(bad.reliability).toMatchObject({ n: 3, passes: 0, passHatK: 0 });
    expect(good.reliability).toMatchObject({ n: 3, passes: 3, passHatK: 1 });
    expect(run.reliability).toMatchObject({ k: 3, passHatK: 0.5, passRate: 0.5 });
    expect(readJson<ShieldsBadge>(join(dir, "judged/score.json"))).toEqual({ schemaVersion: 1, label: "markscheme", message: "pass^3 50% (mock judge)", color: "grey" });
    expect(readFileSync(join(dir, "judged/summary.md"), "utf8")).toContain(`Judge: ${mockSpec(dir)} (available)`);
    // No agent code ran.
    expect(existsSync(join(dir, "agent-ran.txt"))).toBe(false);
  });

  it("gives the same figures as a run that was judged when it ran", async () => {
    const dir = project();
    await deferredRun(dir);
    await rejudge(dir, ["--judge", mockSpec(dir)]);
    const rejudged = readJson<RunResult>(join(dir, "judged/results.json"));
    const c = capture(dir);
    await main(["run", "--judge", mockSpec(dir), "--out", "direct"], c.io);
    const direct = readJson<RunResult>(join(dir, "direct/results.json"));
    const figures = (r: RunResult) => ({
      summary: r.summary,
      passed: r.passed,
      failureReasons: r.failureReasons,
      reliability: { ...r.reliability, usage: undefined, perAttempt: undefined },
      checks: r.cases.map((k) => k.checks),
      attempts: r.cases.map((k) => k.attempts?.map((a) => [a.score, a.passed])),
      caseReliability: r.cases.map((k) => k.reliability),
    });
    expect(figures(rejudged)).toEqual(figures(direct));
    expect(readFileSync(join(dir, "judged/score.json"), "utf8")).toBe(readFileSync(join(dir, "direct/score.json"), "utf8"));
  });

  it("applies the threshold and require_judge, and fails when the judge is missing", async () => {
    const dir = project(SUITE.replace("threshold: 0.7", "threshold: 0.8"));
    await deferredRun(dir);
    const below = await rejudge(dir, ["--judge", mockSpec(dir)]);
    expect(below.code).toBe(1);
    expect(below.out).toContain("score 75% is below the threshold of 80%");
    const noJudge = await rejudge(dir, ["--judge", "none", "--require-judge"]);
    expect(noJudge.code).toBe(1);
    expect(noJudge.out).toContain("judge required but 6 judged checks were skipped (no judge configured)");
    const badge = readJson<ShieldsBadge>(join(dir, "judged/score.json"));
    expect(badge.color).toBe("red");
  });

  it("reads the judge and require_judge from the suite file when no flag is given", async () => {
    const dir = project();
    writeFileSync(join(dir, "markscheme.yml"), SUITE.replace("threshold: 0.7", `threshold: 0.7\njudge: ${JSON.stringify(mockSpec(dir))}\nrequire_judge: true`));
    await deferredRun(dir);
    const ok = await rejudge(dir, []);
    expect(ok.code).toBe(0);
    expect(readJson<RunResult>(join(dir, "judged/results.json")).judge.id).toBe(mockSpec(dir));
    const skipped = await rejudge(dir, [], { MARKSCHEME_JUDGE: "none" });
    expect(skipped.code).toBe(1);
  });

  it("with --judge none reproduces the deferred run's figures without the deferral", async () => {
    const dir = project();
    const { run: deferred } = await deferredRun(dir);
    await rejudge(dir, ["--judge", "none"]);
    const run = readJson<RunResult>(join(dir, "judged/results.json"));
    expect(run.summary).toEqual(deferred.summary);
    expect(run.reliability).toEqual(deferred.reliability);
    expect(run.cases.map((c) => c.attempts)).toEqual(deferred.cases.map((c) => c.attempts));
    expect(run.failureReasons).toEqual([]);
  });

  it("still applies the calibration gate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-gate-"));
    for (const f of ["gated.yml", "calibration.json", "calibration-ungrounded.json", "rubric.md", "rubric-ungrounded.md"]) {
      copyFileSync(new URL(`../examples/calibration/${f}`, import.meta.url), join(dir, f));
    }
    const c = capture(dir);
    expect(await main(["run", "--config", "gated.yml", "--defer-judge", "--out", "eval"], c.io)).toBe(0);
    const { code } = await rejudge(dir, ["--config", "gated.yml"]);
    expect(code).toBe(1);
    const run = readJson<RunResult>(join(dir, "judged/results.json"));
    const judged = run.cases.flatMap((k) => k.checks.filter((x) => x.judged));
    expect(judged.map((k) => k.status)).toEqual(["error", "error"]);
    expect(judged[0]?.message).toMatch(/^rubric: stale: calibrated with judge .+, but this run uses judge mock$/);
    expect(judged[1]?.message).toBe("rubric-ungrounded: no calibration for this rubric");
  });

  it("works on a v1 results file, which stored no input, by taking the input from the suite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-v1-"));
    writeFileSync(
      join(dir, "markscheme.yml"),
      "name: v1-suite\nthreshold: 0.5\ncases:\n  - id: q\n    input: question-xyz\n    output: plain answer\n    assert:\n      - type: llm-rubric\n        value: Answers the question.\n",
    );
    // The judge passes only when it is shown the input, which the v1 file does not hold.
    writeFileSync(join(dir, "judge.json"), JSON.stringify({ bySubstring: { "question-xyz": { pass: true, score: 1, reason: "saw the input" } }, default: { pass: false, score: 0, reason: "no input" } }));
    const v1: RunResult = {
      schema: "markscheme.run/v1",
      suite: "v1-suite",
      startedAt: "2026-11-01T00:00:00.000Z",
      finishedAt: "2026-11-01T00:00:01.000Z",
      harnessVersion: "1.0.0",
      judge: { id: null, available: false },
      threshold: 0.5,
      passed: false,
      failureReasons: ["no checks ran, so there is no score"],
      summary: summarise([]),
      cases: [
        {
          caseId: "q",
          output: "plain answer",
          exitCode: null,
          durationMs: 0,
          checks: [{ id: "case:q/llm-rubric#0", kind: "llm-rubric", status: "skipped", score: 0, weight: 1, judged: true, message: "judge not available; rubric not checked" }],
        },
      ],
    };
    writeFileSync(join(dir, "v1.json"), JSON.stringify(v1));
    const c = capture(dir);
    expect(await main(["rejudge", "--results", "v1.json", "--judge", mockSpec(dir), "--out", "judged"], c.io)).toBe(0);
    const run = readJson<RunResult>(join(dir, "judged/results.json"));
    expect(run.cases[0]?.checks[0]).toMatchObject({ status: "pass", message: "rubric met: saw the input" });
    // This markscheme scored the run, and the input shown is the suite's, the one the judge saw.
    expect(run.harnessVersion).toBe(HARNESS_VERSION);
    expect(run.cases[0]?.input).toBe("question-xyz");
  });

  it("keeps a rubric check whose attempt failed before any check ran", async () => {
    const dir = project(SUITE.replace("command: node agent.cjs", "command: node agent.cjs\n  timeout_ms: 5000"));
    await deferredRun(dir);
    const path = join(dir, "eval/results.json");
    const run = readJson<RunResult>(path);
    // What the runner writes when an attempt times out: an error with no details on every check of the attempt.
    const failed = { status: "error", score: 0, message: "command timed out after 5000 ms and was stopped" } as const;
    const bad = run.cases[1] as CaseResult;
    bad.checks[2] = { ...(bad.checks[2] as CheckResult), ...failed, id: "case:bad/contains#0", details: undefined };
    bad.checks[3] = { ...(bad.checks[3] as CheckResult), ...failed, id: "case:bad/llm-rubric#1", details: undefined };
    writeFileSync(path, JSON.stringify(run));
    const { out } = await rejudge(dir, ["--judge", mockSpec(dir)]);
    expect(out).toContain(`judged 5 rubric checks again with ${mockSpec(dir)}; kept 1 that never reached the judge because the agent's attempt failed`);
    const judged = readJson<RunResult>(join(dir, "judged/results.json"));
    expect(judged.cases[1]?.checks[3]).toMatchObject({ status: "error", message: failed.message });
    expect(judged.cases[1]?.attempts?.[1]).toMatchObject({ score: 0, passed: false });
  });

  it("refuses results that do not match the suite file, before calling the judge", async () => {
    const dir = project();
    await deferredRun(dir);
    writeFileSync(join(dir, "renamed.yml"), SUITE.replace("name: rejudge-suite", "name: other-suite"));
    writeFileSync(join(dir, "reordered.yml"), SUITE.replace("      - type: contains\n        value: answer\n      - type: llm-rubric\n        value: The answer is good.\n  - id: bad", "      - type: llm-rubric\n        value: The answer is good.\n      - type: contains\n        value: answer\n  - id: bad"));
    writeFileSync(join(dir, "fewer.yml"), SUITE.replace("  - id: good\n", "  - id: other\n"));
    const cases: Array<[string, string]> = [
      ["renamed.yml", 'the results are from suite "rejudge-suite" but the suite file is "other-suite"'],
      ["reordered.yml", 'case "good" in the results does not match the suite file (check 1 is "case:good/contains#0@1", the suite expects "case:good/llm-rubric#0")'],
      ["fewer.yml", 'case "good" in the results is not in the suite file'],
    ];
    for (const [config, message] of cases) {
      const { code, err } = await rejudge(dir, ["--config", config, "--judge", mockSpec(dir)]);
      expect(code, config).toBe(2);
      expect(err, config).toContain(message);
    }
    expect(existsSync(join(dir, "judged"))).toBe(false);
  });

  it("refuses a repeated run whose attempt outputs were not stored", async () => {
    const dir = project();
    await deferredRun(dir);
    const path = join(dir, "eval/results.json");
    const run = readJson<RunResult>(path);
    for (const c of run.cases) delete c.attempts;
    writeFileSync(path, JSON.stringify(run));
    const { code, err } = await rejudge(dir, ["--judge", mockSpec(dir)]);
    expect(code).toBe(2);
    expect(err).toContain('case "good" has 3 attempts but results.json does not store the output of each, so it cannot be judged again');
  });

  it("needs --results and a readable results file", async () => {
    const dir = project();
    const c = capture(dir);
    expect(await main(["rejudge"], c.io)).toBe(2);
    expect(c.err()).toContain("rejudge needs --results <results.json>");
    const missing = await rejudge(dir, []);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("cannot read eval/results.json");
  });
});

describe("loading results for rejudge", () => {
  it("refuses text that is not a results file, with the place it went wrong", () => {
    expect(() => parseResults("{", "r.json")).toThrow("r.json is not valid JSON");
    expect(() => parseResults(JSON.stringify({ schema: "other" }), "r.json")).toThrow("r.json is not a markscheme results file (at schema");
    const run = { schema: "markscheme.run/v1", suite: "s", startedAt: "", finishedAt: "", harnessVersion: "2", threshold: 0.5, passed: true, failureReasons: [] };
    const c = { caseId: "a", output: "", exitCode: 0, durationMs: 1, checks: [] };
    expect(() => parseResults(JSON.stringify({ ...run, cases: [c, c] }), "r.json")).toThrow('r.json has the case id "a" more than once');
    expect(() => parseResults(JSON.stringify({ ...run, cases: [{ ...c, checks: [{ id: "x" }] }] }), "r.json")).toThrow("(at cases.0.checks.0.kind");
    expect(parseResults(JSON.stringify({ ...run, extra: { kept: true }, cases: [c] }), "r.json")).toMatchObject({ extra: { kept: true } });
  });

  it("refuses a file over 50 MB without reading it", () => {
    const path = join(mkdtempSync(join(tmpdir(), "ms-rejudge-big-")), "results.json");
    writeFileSync(path, "");
    truncateSync(path, 50 * 1024 * 1024 + 1);
    expect(() => loadResults(path, "results.json")).toThrow("results.json is larger than 50 MB");
  });
});

describe("rejudge building blocks", () => {
  const check = (over: Partial<CheckResult>): CheckResult => ({ id: "case:c/llm-rubric#0", kind: "llm-rubric", status: "skipped", score: 0, weight: 1, judged: true, message: "", ...over });

  it("attemptFailed is true only for an error with no details beyond the attempt", () => {
    expect(attemptFailed(check({ status: "error" }))).toBe(true);
    expect(attemptFailed(check({ status: "error", details: { attempt: 2 } }))).toBe(true);
    expect(attemptFailed(check({ status: "error", details: { judge: "mock" } }))).toBe(false);
    expect(attemptFailed(check({ status: "skipped" }))).toBe(false);
    expect(attemptFailed(check({ status: "fail", details: {} }))).toBe(false);
  });

  it("planCase groups checks by attempt and accepts ids without the attempt suffix", () => {
    const suiteCase: SuiteCase = { id: "c", input: "", assert: [{ type: "contains", value: "x" }, { type: "llm-rubric", value: "r" }] };
    const attempts = [1, 2].map((attempt) => ({ attempt, output: `o${attempt}`, exitCode: 0, durationMs: 0, score: null, passed: null }));
    const c: CaseResult = {
      caseId: "c",
      output: "o1",
      exitCode: 0,
      durationMs: 0,
      attempts,
      checks: [check({ id: "case:c/contains#0@1", kind: "contains" }), check({ id: "case:c/llm-rubric#1@1" }), check({ id: "case:c/contains#0", kind: "contains" }), check({ id: "case:c/llm-rubric#1" })],
    };
    expect(planCase(c, suiteCase).map((g) => g.map((s) => [s.attempt, s.index]))).toEqual([[[1, 0], [1, 1]], [[2, 0], [2, 1]]]);
    expect(() => planCase({ ...c, checks: c.checks.slice(0, 3) }, suiteCase)).toThrow("3 checks for 2 assertions");
    expect(() => planCase({ ...c, attempts: [attempts[1], attempts[0]] as typeof attempts }, suiteCase)).toThrow("not numbered 1, 2, 3");
    expect(() => planCase({ ...c, attempts: attempts.slice(0, 1) }, suiteCase)).toThrow("checks for 2 attempts but 1 stored attempts");
  });

  it("failureReasonsFor words its reasons as the runner does", async () => {
    const config = parseSuite("name: t\nthreshold: 0.9\nrequire_judge: true\ncases:\n  - id: a\n    output: x\n    assert:\n      - type: contains\n        value: y\n      - type: llm-rubric\n        value: r\n", tmpdir());
    const run = await runSuite(config, { cwd: tmpdir() });
    expect(failureReasonsFor(run.summary, { threshold: 0.9, requireJudge: true }, undefined)).toEqual(run.failureReasons);
    expect(failureReasonsFor(summarise([]), { threshold: 0.5, requireJudge: false }, undefined)).toEqual(["no checks ran, so there is no score"]);
  });

  it("rescoreCase leaves a single-attempt case's other fields alone", () => {
    const c: CaseResult = { caseId: "c", output: "o", exitCode: 0, durationMs: 3, checks: [], input: "i" };
    const passed = check({ status: "pass", score: 1 });
    expect(rescoreCase(c, [[passed]])).toEqual({ ...c, checks: [passed] });
  });

  it("rejudgeRun judges with the judge it is given and leaves deterministic checks alone", async () => {
    const config = parseSuite("name: t\nthreshold: 0.5\ncases:\n  - id: a\n    input: q\n    output: hello\n    assert:\n      - type: contains\n        value: nope\n      - type: llm-rubric\n        value: r\n", tmpdir());
    const before = await runSuite(config, { cwd: tmpdir() });
    const judge = createMockJudge({ default: { pass: true, score: 1, reason: "ok" } }, "mock:test");
    const { run, rejudged, kept } = await rejudgeRun(before, config, { judge, requireJudge: false });
    expect([rejudged, kept]).toEqual([1, 0]);
    expect(run.cases[0]?.checks[0]).toEqual(before.cases[0]?.checks[0]);
    expect(run.cases[0]?.checks[1]).toMatchObject({ status: "pass", details: { reason: "ok", rubric: "r" } });
    expect(run.summary.overall).toBe(0.5);
    expect(run.passed).toBe(true);
  });
});
