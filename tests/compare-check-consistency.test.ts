// compare trusts a file's check statuses, kinds and weights, but refuses a check whose score its status rules out
// under the runner's rules, and a weight above MAX_CHECK_WEIGHT. Before this, a candidate that stored its failed
// checks with score 1 read as an improvement, and a weight of 1e308 crashed the statistics.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateAssertion } from "../src/assertions.ts";
import { evaluateRetrieval } from "../src/assertions/retrieval.ts";
import { compareRuns, gate } from "../src/compare/analyse.ts";
import { cmdCompare } from "../src/compare/index.ts";
import { loadRun } from "../src/compare/load.ts";
import { MAX_CHECK_WEIGHT, refuseInconsistentChecks, scoreProblem } from "../src/compare/verify.ts";
import { summarise } from "../src/score.ts";
import type { Assertion, CaseResult, CheckResult, Judge, JudgeResponse, RetrievalSpec, RunResult } from "../src/types.ts";
import { baseRun, check } from "./report-helpers.ts";

function theCase(caseId: string, checks: Array<Partial<CheckResult>>): CaseResult {
  return { caseId, output: "", exitCode: 0, durationMs: 1, checks: checks.map((c, i) => check({ id: `case:${caseId}/x#${i}`, ...c })) };
}

function honest(cases: CaseResult[]): RunResult {
  return baseRun({ cases, summary: summarise(cases.flatMap((c) => c.checks)) });
}

function writeRun(name: string, run: unknown): string {
  const file = join(mkdtempSync(join(tmpdir(), "ms-consistency-")), name);
  writeFileSync(file, typeof run === "string" ? run : JSON.stringify(run));
  return file;
}

async function compare(files: string[], extra: string[] = []): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), env: {}, cwd: "/" };
  try {
    const code = await cmdCompare([...files, "--iterations", "500", ...extra], io);
    return { code, out: out.join(""), err: err.join("") };
  } catch (e) {
    // The CLI maps a UsageError to exit 2; cmdCompare itself throws it.
    return { code: 2, out: out.join(""), err: (e as Error).message };
  }
}

const passing = { status: "pass" as const, score: 1 };
const failing = { status: "fail" as const, score: 0 };

describe("scoreProblem: the runner's score for each status and kind", () => {
  it.each([
    ["a passed contains check scoring 1", { kind: "contains", status: "pass", score: 1 }],
    ["a failed contains check scoring 0", { kind: "contains", status: "fail", score: 0 }],
    ["a passed llm-rubric check scoring 1", { kind: "llm-rubric", status: "pass", score: 1 }],
    ["a failed llm-rubric check scoring 0", { kind: "llm-rubric", status: "fail", score: 0 }],
    ["a passed retrieval check scoring 0.6", { kind: "retrieval", status: "pass", score: 0.6 }],
    ["a passed retrieval check scoring 0 (every minimum 0)", { kind: "retrieval", status: "pass", score: 0 }],
    ["a failed retrieval check scoring 0.99", { kind: "retrieval", status: "fail", score: 0.99 }],
    ["an error scoring 0", { kind: "retrieval", status: "error", score: 0 }],
    ["a skipped check scoring 0, as the runner writes it", { kind: "llm-rubric", status: "skipped", score: 0 }],
    ["a skipped check with a null score", { kind: "llm-rubric", status: "skipped", score: null }],
    ["a skipped check with no score", { kind: "llm-rubric", status: "skipped" }],
    ["a passed check with no kind scoring 1", { status: "pass", score: 1 }],
  ] as const)("accepts %s", (_name, k) => {
    expect(scoreProblem(k)).toBeNull();
  });

  it.each([
    ["a failed contains check scoring 1", { kind: "contains", status: "fail", score: 1 }, "has status fail but the score 1; a check of this kind scores 1 for a pass and 0 for a fail"],
    ["a failed contains check scoring 0.4", { kind: "contains", status: "fail", score: 0.4 }, "has status fail but the score 0.4"],
    ["a passed contains check scoring 0", { kind: "contains", status: "pass", score: 0 }, "has status pass but the score 0"],
    ["a passed llm-rubric check scoring 0.7", { kind: "llm-rubric", status: "pass", score: 0.7 }, "has status pass but the score 0.7"],
    ["a failed llm-rubric check scoring 0.9", { kind: "llm-rubric", status: "fail", score: 0.9 }, "has status fail but the score 0.9"],
    ["a failed retrieval check scoring 1", { kind: "retrieval", status: "fail", score: 1 }, "has status fail but the score 1; a failed retrieval check scores below 1"],
    ["an error scoring 1", { kind: "contains", status: "error", score: 1 }, "is an error but has the score 1; an error scores 0"],
    ["a retrieval error scoring 0.5", { kind: "retrieval", status: "error", score: 0.5 }, "is an error but has the score 0.5"],
    ["a skipped check scoring 1", { kind: "llm-rubric", status: "skipped", score: 1 }, "is skipped but has the score 1; a skipped check has no score"],
    ["a passed check with no score", { kind: "contains", status: "pass" }, "has status pass but no score"],
    ["a failed check with a null score", { kind: "contains", status: "fail", score: null }, "has status fail but no score"],
    ["a failed check with no kind scoring 1", { status: "fail", score: 1 }, "a check with no kind scores 1 for a pass and 0 for a fail"],
  ] as const)("refuses %s", (_name, k, message) => {
    expect(scoreProblem(k)).toContain(message);
  });
});

describe("scoreProblem accepts every check the runner writes", () => {
  const spec = (over: Partial<RetrievalSpec>): RetrievalSpec => ({ expected: ["a", "b"], k: 3, metrics: ["recall_at_k", "mrr"], min: { recall_at_k: 0.5, mrr: 0.5, ndcg_at_k: 0.5 }, ...over });
  const ids = (...list: string[]) => JSON.stringify({ results: list.map((id) => ({ id })) });

  it.each([
    ["a retrieval pass with a partial score", spec({}), ids("a", "x", "y")],
    ["a retrieval fail with a partial score", spec({ min: { recall_at_k: 1, mrr: 0.5, ndcg_at_k: 0.5 } }), ids("a", "x", "y")],
    ["a retrieval pass scoring 0, when every minimum is 0", spec({ min: { recall_at_k: 0, mrr: 0, ndcg_at_k: 0 } }), ids("x", "y")],
    ["a retrieval fail on output it cannot read", spec({}), "not json"],
    ["a retrieval error with no metrics", spec({ metrics: [] }), ids("a")],
  ])("%s", (_name, s, output) => {
    const v = evaluateRetrieval(s, output);
    expect(scoreProblem({ kind: "retrieval", status: v.status, score: v.score })).toBeNull();
  });

  it("covers the partial scores the test cases above rely on", () => {
    expect(evaluateRetrieval(spec({}), ids("a", "x", "y"))).toMatchObject({ status: "pass", score: 0.75 });
    expect(evaluateRetrieval(spec({ min: { recall_at_k: 1, mrr: 0.5, ndcg_at_k: 0.5 } }), ids("a", "x", "y"))).toMatchObject({ status: "fail", score: 0.75 });
    expect(evaluateRetrieval(spec({ min: { recall_at_k: 0, mrr: 0, ndcg_at_k: 0 } }), ids("x", "y"))).toMatchObject({ status: "pass", score: 0 });
  });

  const judgeAnswering = (output: unknown): Judge => ({
    id: "mock:test",
    available: () => true,
    async judge<T>(): Promise<JudgeResponse<T>> {
      return { status: "ok", output: output as T, model: "m", cached: false };
    },
  });
  const ctx = { caseId: "c", index: 0, output: "hello world", exitCode: 0 };

  it.each([
    ["contains, passing", { type: "contains", value: "world" }, ctx],
    ["contains, failing", { type: "contains", value: "absent" }, ctx],
    ["exit-code with no exit code (an error)", { type: "exit-code", value: 0 }, { ...ctx, exitCode: null }],
    ["llm-rubric with no judge (skipped)", { type: "llm-rubric", value: "Is polite." }, ctx],
    ["llm-rubric passed with a judge score of 0.3", { type: "llm-rubric", value: "Is polite." }, { ...ctx, judge: judgeAnswering({ pass: true, score: 0.3, reason: "" }) }],
    ["llm-rubric failed with a judge score of 0.9", { type: "llm-rubric", value: "Is polite." }, { ...ctx, judge: judgeAnswering({ pass: false, score: 0.9, reason: "" }) }],
  ] as const)("%s", async (_name, a, context) => {
    const result = await evaluateAssertion(a as Assertion, context);
    expect(scoreProblem(result)).toBeNull();
  });
});

describe("loadRun refuses a check whose score contradicts its status", () => {
  it("names the file, the case and the check", () => {
    const run = honest([theCase("a", [passing]), theCase("b", [passing, { kind: "contains", status: "fail", score: 1 }])]);
    const file = writeRun("c.json", run);
    expect(() => loadRun(file, "candidate")).toThrow(
      `candidate file ${file} cannot be compared: check 2 (kind "contains") of case "b" has status fail but the score 1; a check of this kind scores 1 for a pass and 0 for a fail`,
    );
  });

  it("escapes and shortens a case id or kind from the file in the message", () => {
    const long = `x\n::error::${"y".repeat(200)}`;
    const run = honest([theCase(long, [{ kind: long, status: "error", score: 1 }])]);
    let message = "";
    try {
      loadRun(writeRun("c.json", run), "candidate");
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('(kind "x\\n::error::');
    expect(message).not.toContain("\n");
    expect(message).toContain(`${"y".repeat(10)}..." is an error but has the score 1; an error scores 0`);
    expect(message.length).toBeLessThan(400);
  });

  it("loads a skipped check that stores no score, and leaves it out of the score", () => {
    const run = honest([theCase("a", [passing, failing])]);
    const raw = JSON.parse(JSON.stringify(run)) as { cases: Array<{ checks: Array<Record<string, unknown>> }> };
    (raw.cases[0] as { checks: Array<Record<string, unknown>> }).checks.push({ kind: "llm-rubric", status: "skipped", weight: 1, judged: true });
    const loaded = loadRun(writeRun("s.json", { ...raw, summary: { ...run.summary, judgeSkipped: 1 } }), "baseline");
    expect(loaded.summary).toEqual({ overall: 0.5, judgeSkipped: 1 });
    expect(loaded.storedMismatches).toEqual([]);
  });

  it("refuses the first bad check it finds, before any figure is recomputed", () => {
    const run = honest([theCase("a", [{ kind: "contains", status: "pass", score: 0.5 }, { kind: "contains", status: "fail", score: 1 }])]);
    expect(() => refuseInconsistentChecks(run, "f")).toThrow('f cannot be compared: check 1 (kind "contains") of case "a" has status pass but the score 0.5');
  });

  it("stops ten failures stored with score 1 from reading as an improvement", async () => {
    // 20 cases. In the baseline 10 pass and 10 score 0.5 (one check passes, one fails). In the forged candidate the
    // 10 that passed fail every check, and each failed check claims a score of 1.
    const half = (id: string) => theCase(id, [passing, failing]);
    const base = honest([...Array.from({ length: 10 }, (_, i) => theCase(`p${i}`, [passing, passing])), ...Array.from({ length: 10 }, (_, i) => half(`h${i}`))]);
    const forgedFail = { kind: "contains", status: "fail" as const, score: 1 };
    const cand = honest([...Array.from({ length: 10 }, (_, i) => theCase(`p${i}`, [forgedFail, forgedFail])), ...Array.from({ length: 10 }, (_, i) => theCase(`h${i}`, [passing, passing]))]);
    const result = await compare([writeRun("b.json", base), writeRun("c.json", cand)], ["--fail-on-regression", "significant"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('check 1 (kind "contains") of case "p0" has status fail but the score 1');
    expect(result.out).toBe("");
  });
});

describe("check weights", () => {
  const weighted = (weight: number) => honest([theCase("a", [{ ...passing, weight }])]);

  it(`accept ${MAX_CHECK_WEIGHT}, the largest weight`, () => {
    expect(loadRun(writeRun("w.json", weighted(MAX_CHECK_WEIGHT)), "baseline").summary.overall).toBe(1);
  });

  it("refuse a weight above the largest, naming the file, case and check", () => {
    const file = writeRun("w.json", weighted(MAX_CHECK_WEIGHT + 1));
    expect(() => loadRun(file, "baseline")).toThrow(`baseline file ${file} cannot be compared: check 1 (kind "contains") of case "a" has the weight 1000001; compare accepts weights from 0 to 1000000`);
  });

  it("refuse a weight of 1e308 with a clear message (exit 2), where it used to crash the statistics", async () => {
    const base = honest(Array.from({ length: 12 }, (_, i) => theCase(`c${i}`, [passing, failing])));
    const cand = honest(Array.from({ length: 12 }, (_, i) => theCase(`c${i}`, [{ ...passing, weight: 1e308 }, { ...failing, weight: 1e308 }])));
    const result = await compare([writeRun("b.json", base), writeRun("c.json", cand)]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('check 1 (kind "contains") of case "c0" has the weight 1e+308; compare accepts weights from 0 to 1000000');
    expect(result.err).not.toContain("finite");
  });

  it("refuse a weight that JSON reads as Infinity", () => {
    const text = JSON.stringify(weighted(1)).replace('"weight":1', '"weight":1e400');
    expect(() => loadRun(writeRun("w.json", text), "baseline")).toThrow(/not a markscheme results file \(at cases\.0\.checks\.0\.weight/);
  });
});

describe("a failed check with weight 0", () => {
  // Twelve cases pass in both runs. In the candidate, case z gains a failed check with weight 0: it goes from pass to
  // fail, but its score stays 1, so the score test cannot see it.
  const steady = Array.from({ length: 12 }, (_, i) => theCase(`c${i}`, [passing]));
  const base = honest([...steady, theCase("z", [passing])]);
  const cand = honest([...steady, theCase("z", [passing, { ...failing, weight: 0 }])]);

  it("is trusted, and the case still counts as regressed", () => {
    const result = compareRuns(loadRun(writeRun("b.json", base), "baseline"), loadRun(writeRun("c.json", cand), "candidate"), { alpha: 0.05, iterations: 500, seed: 1 });
    expect(result.counts.regressed).toBe(1);
    expect(result.cases.find((c) => c.caseId === "z")?.candidate).toEqual({ score: 1, passed: false, fromAttempts: false });
    expect(result.warnings).toContain('1 case went from pass to fail without a lower score ("z"), for example because the failed check has weight 0, so the verdict test does not see it; --fail-on-regression any fails on it');
    expect(gate("significant", result).failed).toBe(false);
    expect(gate("any", result)).toEqual({ failed: true, reason: "1 case went from pass to fail" });
  });

  it("gets no such warning when the score of a regressed case dropped", () => {
    const dropped = honest([...steady, theCase("z", [passing, failing])]);
    const result = compareRuns(loadRun(writeRun("b.json", base), "baseline"), loadRun(writeRun("c.json", dropped), "candidate"), { alpha: 0.05, iterations: 500, seed: 1 });
    expect(result.counts.regressed).toBe(1);
    expect(result.warnings.join("\n")).not.toContain("without a lower score");
  });
});
