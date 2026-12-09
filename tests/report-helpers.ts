import type { CheckResult, RunResult } from "../src/types.ts";

export function check(over: Partial<CheckResult> = {}): CheckResult {
  return { id: "case:a/contains#0", kind: "contains", status: "pass", score: 1, weight: 1, judged: false, message: "found hello", ...over };
}

export function baseRun(over: Partial<RunResult> = {}): RunResult {
  return {
    schema: "markscheme.run/v1",
    suite: "demo suite",
    startedAt: "2026-12-09T10:00:00.000Z",
    finishedAt: "2026-12-09T10:00:05.000Z",
    harnessVersion: "0.1.0",
    judge: { id: null, available: false },
    threshold: 0.8,
    passed: true,
    failureReasons: [],
    summary: { deterministic: 1, judged: null, overall: 1, counts: { pass: 1, fail: 0, skipped: 0, error: 0 }, judgeSkipped: 0 },
    cases: [{ caseId: "a", output: "hello", exitCode: 0, durationMs: 12, checks: [check()] }],
    ...over,
  };
}

