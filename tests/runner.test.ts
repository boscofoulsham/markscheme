import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Judge, JudgeResponse, SuiteConfig } from "../src/types.ts";

vi.mock("../src/copy/checks.ts", () => ({ findEmDashes: () => [], findAmericanSpellings: () => [] }));

const { runSuite, runCommand, envVarName } = await import("../src/runner.ts");
const { loadSuite } = await import("../src/config.ts");

const FIXTURES = resolve(import.meta.dirname, "fixtures/engine");
const fixedNow = () => new Date("2026-12-05T10:00:00.000Z");

const judgeThat = (available: boolean, pass = true): Judge => ({
  id: "mock:runner",
  available: () => available,
  async judge<T>(): Promise<JudgeResponse<T>> {
    return { status: "ok", output: { pass, score: pass ? 1 : 0, reason: "ok" } as T, model: "mock", cached: false };
  },
});

const suite = (over: Partial<SuiteConfig>): SuiteConfig => ({ version: 1, name: "t", threshold: 0.8, cases: [], ...over });

describe("runCommand", () => {
  it("captures stdout and the exit code", async () => {
    const r = await runCommand(`node -e "process.stdout.write('hi'); process.exit(4)"`, { cwd: FIXTURES, input: "", env: process.env, timeoutMs: 10_000 });
    expect(r).toMatchObject({ stdout: "hi", exitCode: 4, timedOut: false });
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("kills a command that runs past the timeout", async () => {
    const started = Date.now();
    const r = await runCommand(`node -e "setTimeout(() => {}, 30000)"`, { cwd: FIXTURES, input: "", env: process.env, timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("does not fail when the command ignores stdin", async () => {
    const r = await runCommand(`node -e "process.stdout.write('x')"`, { cwd: FIXTURES, input: "a".repeat(200_000), env: process.env, timeoutMs: 10_000 });
    expect(r.stdout).toBe("x");
  });
});

describe("envVarName", () => {
  it("upper-cases and replaces unsafe characters", () => {
    expect(envVarName("user-name.first")).toBe("MARKSCHEME_VAR_USER_NAME_FIRST");
  });
});

describe("runSuite", () => {
  it("passes input on stdin and env, and vars as MARKSCHEME_VAR_*", async () => {
    const config = suite({
      run: { command: "node echo-agent.mjs" },
      cases: [{ id: "c-1", input: "line one\nline two", vars: { tone: "calm", "user-name": "Sam" }, assert: [{ type: "is-json" }, { type: "exit-code" }] }],
    });
    const r = await runSuite(config, { cwd: FIXTURES, now: fixedNow });
    const c = r.cases[0]!;
    expect(JSON.parse(c.output)).toEqual({ stdin: "line one\nline two", envInput: "line one\nline two", caseId: "c-1", tone: "calm", userName: "Sam" });
    expect(c.exitCode).toBe(0);
    expect(r).toMatchObject({ schema: "markscheme.run/v1", suite: "t", passed: true, startedAt: "2026-12-05T10:00:00.000Z", failureReasons: [] });
    expect(r.summary.overall).toBe(1);
  });

  it("resolves run.cwd against the given cwd", async () => {
    const config = suite({ run: { command: "node echo-agent.mjs", cwd: "engine" }, cases: [{ id: "a", input: "x", assert: [{ type: "is-json" }] }] });
    const r = await runSuite(config, { cwd: resolve(FIXTURES, "..") });
    expect(r.cases[0]!.checks[0]!.status).toBe("pass");
  });

  it("records a non-zero exit code for exit-code checks", async () => {
    const config = suite({ run: { command: "node echo-agent.mjs" }, cases: [{ id: "a", input: "fail-exit", assert: [{ type: "exit-code" }, { type: "exit-code", value: 3 }] }] });
    const r = await runSuite(config, { cwd: FIXTURES });
    expect(r.cases[0]!.exitCode).toBe(3);
    expect(r.cases[0]!.checks.map((c) => c.status)).toEqual(["fail", "pass"]);
  });

  it("marks every check of a timed-out case as an error", async () => {
    const config = suite({
      run: { command: `node -e "setTimeout(() => {}, 30000)"`, timeoutMs: 300 },
      cases: [{ id: "slow", input: "", assert: [{ type: "contains", value: "x" }, { type: "llm-rubric", value: "r" }] }],
    });
    const r = await runSuite(config, { cwd: FIXTURES });
    expect(r.cases[0]!.checks.map((c) => [c.status, c.judged])).toEqual([["error", false], ["error", true]]);
    expect(r.cases[0]!.checks[0]!.message).toMatch(/timed out after 300 ms/);
    expect(r.passed).toBe(false);
    expect(r.summary.overall).toBe(0);
  });

  it("uses fixed outputs without running anything and keeps case order under concurrency", async () => {
    const cases = Array.from({ length: 9 }, (_, i) => ({ id: `k${i}`, input: "", output: `out ${i}`, assert: [{ type: "contains" as const, value: `out ${i}` }] }));
    const r = await runSuite(suite({ cases }), { cwd: FIXTURES, concurrency: 3 });
    expect(r.cases.map((c) => c.caseId)).toEqual(cases.map((c) => c.id));
    expect(r.cases.every((c) => c.exitCode === null && c.durationMs === 0)).toBe(true);
    expect(r.passed).toBe(true);
  });

  it("fails below the threshold with a reason", async () => {
    const r = await runSuite(
      suite({ threshold: 0.75, cases: [{ id: "a", input: "", output: "yes", assert: [{ type: "contains", value: "yes" }, { type: "contains", value: "no" }] }] }),
      { cwd: FIXTURES },
    );
    expect(r.passed).toBe(false);
    expect(r.failureReasons).toEqual(["score 50% is below the threshold of 75%"]);
  });

  it("never counts a skipped judge as a pass, and fails when the judge is required", async () => {
    const cases = [{ id: "a", input: "", output: "fine", assert: [{ type: "contains" as const, value: "fine" }, { type: "llm-rubric" as const, value: "Is fine." }] }];
    const relaxed = await runSuite(suite({ cases }), { cwd: FIXTURES, judge: judgeThat(false) });
    expect(relaxed.summary).toMatchObject({ overall: 1, judged: null, judgeSkipped: 1, counts: { pass: 1, skipped: 1, fail: 0, error: 0 } });
    expect(relaxed.passed).toBe(true);
    expect(relaxed.judge).toEqual({ id: "mock:runner", available: false });

    const strict = await runSuite(suite({ cases, requireJudge: true }), { cwd: FIXTURES, judge: judgeThat(false) });
    expect(strict.passed).toBe(false);
    expect(strict.failureReasons).toEqual(["judge required but 1 judged check was skipped (judge mock:runner unavailable)"]);

    const noJudge = await runSuite(suite({ cases, requireJudge: true }), { cwd: FIXTURES });
    expect(noJudge.failureReasons[0]).toMatch(/no judge configured/);
    expect(noJudge.judge).toEqual({ id: null, available: false });

    const judged = await runSuite(suite({ cases, requireJudge: true }), { cwd: FIXTURES, judge: judgeThat(true, false) });
    expect(judged.summary).toMatchObject({ overall: 0.5, judged: 0, deterministic: 1 });
    expect(judged.passed).toBe(false);
  });

  it("fails when nothing ran", async () => {
    const r = await runSuite(suite({ cases: [{ id: "a", input: "", output: "x", assert: [{ type: "llm-rubric", value: "r" }] }] }), { cwd: FIXTURES });
    expect(r.summary.overall).toBeNull();
    expect(r.passed).toBe(false);
    expect(r.failureReasons).toEqual(["no checks ran, so there is no score"]);
  });

  it("runs the sample fixture suite end to end", async () => {
    const config = await loadSuite(resolve(FIXTURES, "suite.yml"));
    const r = await runSuite(config, { cwd: FIXTURES });
    expect(r.cases.map((c) => [c.caseId, c.checks.map((k) => k.status)])).toEqual([
      ["greets", ["pass", "pass"]],
      ["fixed", ["pass", "pass"]],
      ["from-file", ["pass"]],
      ["from-file-2", ["pass"]],
    ]);
    expect(r.passed).toBe(true);
  });
});
