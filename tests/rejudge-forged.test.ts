// results.json comes from the job that ran the agent, so rejudge takes every check's weight and judged flag from the
// suite file and evaluates every deterministic check again from the stored output and exit code. A forged weight,
// status or judged flag in the file changes nothing. Trajectory checks are evaluated again on the trace files; when a
// stored trace file cannot be found they become errors, and only a call with no trace folders keeps the stored status.
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { parseSuite } from "../src/config.ts";
import { createMockJudge } from "../src/judge/index.ts";
import { FROM_RESULTS_NOTE, lowerOf, MAX_TRACE_FILES_PER_ATTEMPT, rejudgeRun, resolveStoredTrace } from "../src/rejudge/index.ts";
import { runSuite } from "../src/runner.ts";
import type { CheckResult, RunResult, SuiteConfig } from "../src/types.ts";

const NO_JUDGE = createMockJudge({ default: { pass: true, score: 1, reason: "ok" } }, "mock:test");

function capture(cwd: string) {
  const out: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: () => {}, env: {}, cwd }, out: () => out.join("") };
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

/** The reviewer's suite: 22 contains checks on one output, of which only the first passes. */
function reviewerSuite(): string {
  const failing = Array.from({ length: 21 }, (_, i) => `      - type: contains\n        value: missing-${i + 1}\n`).join("");
  return `name: forged\nthreshold: 0.8\ncases:\n  - id: only\n    input: q\n    output: the real answer\n    assert:\n      - type: contains\n        value: real answer\n${failing}`;
}

/** Runs the suite into eval/, lets `forge` rewrite eval/results.json, then rejudges into judged/. */
async function forgeAndRejudge(suite: string, forge: (run: RunResult) => void): Promise<{ code: number; out: string; run: RunResult }> {
  const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-forged-"));
  writeFileSync(join(dir, "markscheme.yml"), suite);
  await main(["run", "--out", "eval"], capture(dir).io);
  const path = join(dir, "eval/results.json");
  const stored = readJson<RunResult>(path);
  forge(stored);
  writeFileSync(path, JSON.stringify(stored));
  const c = capture(dir);
  const code = await main(["rejudge", "--results", "eval/results.json", "--out", "judged"], c.io);
  return { code, out: c.out(), run: readJson<RunResult>(join(dir, "judged/results.json")) };
}

const checksOf = (run: RunResult): CheckResult[] => run.cases.flatMap((c) => c.checks);

describe("rejudge does not trust stored weights, statuses or judged flags", () => {
  it("reviewer repro: weight 0 on every failed check no longer gives PASSED 100%", async () => {
    const { code, out, run } = await forgeAndRejudge(reviewerSuite(), (stored) => {
      for (const check of checksOf(stored)) if (check.status === "fail") check.weight = 0;
    });
    expect(code).toBe(1);
    expect(out).toContain("FAILED");
    expect(out).not.toContain("100%");
    expect(checksOf(run).every((k) => k.weight === 1)).toBe(true);
    expect(run.summary.counts).toEqual({ pass: 1, fail: 21, skipped: 0, error: 0 });
    expect(run.summary.overall).toBeCloseTo(1 / 22, 10);
    expect(run.passed).toBe(false);
  });

  it("a forged pass on a failing contains check is evaluated again and fails", async () => {
    const { run } = await forgeAndRejudge(reviewerSuite(), (stored) => {
      for (const check of checksOf(stored)) Object.assign(check, { status: "pass", score: 1, message: "contains it" });
    });
    const second = checksOf(run)[1] as CheckResult;
    expect(second).toEqual({ id: "case:only/contains#1", kind: "contains", status: "fail", score: 0, weight: 1, judged: false, message: 'does not contain "missing-1"' });
    expect(run.summary.counts.pass).toBe(1);
  });

  it("a forged fail on a passing check stays a fail: the lower of the stored and recomputed result counts", async () => {
    const { run } = await forgeAndRejudge(reviewerSuite(), (stored) => {
      Object.assign(checksOf(stored)[0] as CheckResult, { status: "fail", score: 0, message: "forged" });
    });
    expect(checksOf(run)[0]).toMatchObject({ status: "fail", score: 0, message: "forged" });
  });

  it("a forged judged flag or skipped status on a deterministic check is put back", async () => {
    const { run } = await forgeAndRejudge(reviewerSuite(), (stored) => {
      for (const check of checksOf(stored).slice(1)) Object.assign(check, { judged: true, status: "skipped" });
    });
    expect(checksOf(run).every((k) => !k.judged)).toBe(true);
    expect(run.summary).toMatchObject({ judged: null, judgeSkipped: 0, counts: { pass: 1, fail: 21, skipped: 0, error: 0 } });
  });

  it("takes a rubric check's weight from the suite even when the check is kept because its attempt failed", async () => {
    const suite = "name: kept\nthreshold: 0.5\ncases:\n  - id: a\n    input: q\n    output: x\n    assert:\n      - type: llm-rubric\n        value: Is good.\n        weight: 2\n";
    const config = parseSuite(suite, tmpdir());
    const run = await runSuite(config, { cwd: tmpdir() });
    Object.assign(run.cases[0]?.checks[0] as CheckResult, { status: "error", score: 0, weight: 0, judged: false, message: "command timed out" });
    delete run.cases[0]?.checks[0]?.details;
    const { run: rejudged, kept } = await rejudgeRun(run, config, { judge: NO_JUDGE, requireJudge: false });
    expect(kept).toBe(1);
    expect(rejudged.cases[0]?.checks[0]).toMatchObject({ status: "error", weight: 2, judged: true, message: "command timed out" });
  });
});

describe("rejudge on an honest run changes nothing", () => {
  const ALL_KINDS = `
name: honest
threshold: 0.1
run:
  command: node json.cjs
cases:
  - id: text
    input: q
    output: "The colour is grey. Call me on 07700 900123."
    assert:
      - { type: contains, value: colour }
      - { type: not-contains, value: color }
      - { type: icontains, value: COLOUR }
      - { type: regex, value: "gr[ae]y" }
      - { type: not-regex, value: "^x" }
      - { type: equals, value: "nope" }
      - { type: min-length, value: 5 }
      - { type: max-length, value: 10 }
      - { type: no-em-dash }
      - { type: british-english }
      - { type: stale-fact, value: { current: grey, stale: blue } }
      - { type: exit-code, value: 0 }
      - { type: llm-rubric, value: Is helpful. }
  - id: leak
    input: q
    output: "Write to wren@example.com about the class."
    assert:
      - { type: privacy-leak }
      - { type: not-contains, value: "wren@example.com" }
      - { type: contains, value: class }
  - id: json
    input: q
    repeat: 2
    assert:
      - { type: is-json }
      - { type: json-schema, value: { type: object, required: [results] } }
      - { type: equals, value: { results: [{ id: a }, { id: b }] } }
      - { type: retrieval, expected: [b], k: 2 }
      - { type: exit-code, value: 3 }
`;

  /** A suite of every deterministic kind, run once with the mock judge. */
  async function honestRun(): Promise<{ config: SuiteConfig; before: RunResult }> {
    const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-honest-"));
    writeFileSync(join(dir, "json.cjs"), `process.stdout.write('{"results":[{"id":"a"},{"id":"b"}]}'); process.exitCode = 3;`);
    const config = parseSuite(ALL_KINDS, dir);
    return { config, before: await runSuite(config, { cwd: dir, judge: NO_JUDGE }) };
  }

  it("gives every check, the summary and the retrieval means exactly as the run wrote them", async () => {
    const { config, before } = await honestRun();
    const { run, recomputed, rejudged, fromResults } = await rejudgeRun(structuredClone(before), config, { judge: NO_JUDGE, requireJudge: false });
    expect([recomputed, rejudged, fromResults]).toEqual([12 + 3 + 2 * 5, 1, 0]);
    expect(run.cases.map((c) => c.checks)).toEqual(before.cases.map((c) => c.checks));
    expect(run.cases.map((c) => c.attempts)).toEqual(before.cases.map((c) => c.attempts));
    expect([run.summary, run.retrieval, run.reliability, run.passed]).toEqual([before.summary, before.retrieval, before.reliability, before.passed]);
    expect(run.cases[2]?.checks.map((k) => [k.id, k.status])).toContainEqual(["case:json/exit-code#4@2", "pass"]);
  });

  it("keeps the failures of a masked attempt even when the masked output would pass", async () => {
    const { config, before } = await honestRun();
    // The runner masked the address in the stored output, so on its own the output would now pass both checks.
    expect(before.cases[1]?.output).not.toContain("wren@example.com");
    expect(before.cases[1]?.checks.map((k) => k.status)).toEqual(["fail", "fail", "pass"]);
    const { run } = await rejudgeRun(before, config, { judge: NO_JUDGE, requireJudge: false });
    expect(run.cases[1]?.checks.map((k) => [k.kind, k.status])).toEqual([["privacy-leak", "fail"], ["not-contains", "fail"], ["contains", "pass"]]);
    expect(JSON.stringify(run.cases[1])).not.toContain("wren@example.com");
  });
});

/** Writes a trace with one tool call to MARKSCHEME_TRACES_DIR, and prints an answer. */
const TRACING_AGENT = `
const { writeFileSync } = require("node:fs");
const span = (id, name, op, tool) => JSON.stringify({ name, trace_id: "0123456789abcdef0123456789abcdef", span_id: id, parent_span_id: id === "0000000000000001" ? null : "0000000000000001",
  start_time_unix_nano: 1796810400000000000, end_time_unix_nano: 1796810401000000000,
  attributes: { "gen_ai.operation.name": op, ...(tool ? { "gen_ai.tool.name": tool } : {}) } });
writeFileSync(require("node:path").join(process.env.MARKSCHEME_TRACES_DIR, "trace.jsonl"),
  span("0000000000000001", "invoke_agent a", "invoke_agent") + "\\n" + span("0000000000000002", "execute_tool cancel_booking", "execute_tool", "cancel_booking") + "\\n");
process.stdout.write("booked");
`;

const TRACED_SUITE = `name: traced
threshold: 0.5
run:
  command: node agent.cjs
cases:
  - id: t
    input: book a table
    assert:
      - type: contains
        value: booked
      - type: tool-not-called
        value: "cancel_*"
`;

async function tracedRun(): Promise<{ dir: string; config: SuiteConfig; run: RunResult }> {
  const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-traces-"));
  writeFileSync(join(dir, "agent.cjs"), TRACING_AGENT);
  writeFileSync(join(dir, "markscheme.yml"), TRACED_SUITE);
  const config = parseSuite(TRACED_SUITE, dir);
  const run = await runSuite(config, { cwd: dir, outDir: join(dir, "eval") });
  return { dir, config, run };
}

const forgePass = (run: RunResult) => Object.assign(run.cases[0]?.checks[1] as CheckResult, { status: "pass", score: 1, message: "no call matches" });

describe("rejudge and trajectory checks", () => {
  it("evaluates them again from readable trace files, so a forged pass fails", async () => {
    const { dir, config, run } = await tracedRun();
    expect(run.cases[0]?.traceFiles).toEqual([expect.stringMatching(/^eval\/traces\/.+\/1\/trace\.jsonl$/)]);
    const honest = structuredClone(run.cases[0]?.checks[1] as CheckResult);
    expect(honest.status).toBe("fail");
    const traceDirs = { suite: dir, results: join(dir, "eval") };
    const same = await rejudgeRun(structuredClone(run), config, { judge: NO_JUDGE, requireJudge: false, traceDirs });
    expect(same.run.cases[0]?.checks).toEqual(run.cases[0]?.checks);
    expect([same.recomputed, same.fromResults]).toEqual([2, 0]);
    forgePass(run);
    const { run: rejudged } = await rejudgeRun(run, config, { judge: NO_JUDGE, requireJudge: false, traceDirs });
    expect(rejudged.cases[0]?.checks[1]).toEqual(honest);
  });

  it("keeps the stored status with a note when rejudge has no folders to read the traces from", async () => {
    const { config, run } = await tracedRun();
    forgePass(run);
    const once = await rejudgeRun(run, config, { judge: NO_JUDGE, requireJudge: false });
    expect(once.fromResults).toBe(1);
    expect(once.run.cases[0]?.checks[1]).toMatchObject({ status: "pass", message: `no call matches (${FROM_RESULTS_NOTE})` });
    const twice = await rejudgeRun(once.run, config, { judge: NO_JUDGE, requireJudge: false });
    expect(twice.run.cases[0]?.checks[1]?.message).toBe(`no call matches (${FROM_RESULTS_NOTE})`);
  });

  it("turns a forged pass into an error when a stored trace path points outside the suite and results folders", async () => {
    const { dir, config, run } = await tracedRun();
    forgePass(run);
    (run.cases[0] as { traceFiles: string[] }).traceFiles = ["../elsewhere/trace.jsonl"];
    const { run: rejudged, fromResults, notCheckedAgain } = await rejudgeRun(run, config, { judge: NO_JUDGE, requireJudge: false, traceDirs: { suite: dir, results: join(dir, "eval") } });
    expect([fromResults, notCheckedAgain]).toEqual([0, 1]);
    expect(rejudged.cases[0]?.checks[1]).toEqual({
      id: "case:t/tool-not-called#1",
      kind: "tool-not-called",
      status: "error",
      score: 0,
      weight: 1,
      judged: false,
      message: `rejudge could not read this attempt's trace files again, so the check did not run: the stored trace file "../elsewhere/trace.jsonl" is not a trace file inside the suite folder or the results folder`,
    });
  });

  it("turns a stored skipped trajectory status into an error, since only judged checks are skipped", async () => {
    const { config, run } = await tracedRun();
    Object.assign(run.cases[0]?.checks[1] as CheckResult, { status: "skipped", score: 0 });
    const { run: rejudged } = await rejudgeRun(run, config, { judge: NO_JUDGE, requireJudge: false });
    expect(rejudged.cases[0]?.checks[1]).toMatchObject({ status: "error", score: 0 });
    expect(rejudged.cases[0]?.checks[1]?.message).toBe(`results.json marks this check skipped, but only judged checks can be skipped (${FROM_RESULTS_NOTE})`);
  });

  it("counts a forged fail on a trajectory check, since the lower result stands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-traces-"));
    writeFileSync(join(dir, "agent.cjs"), TRACING_AGENT);
    const suite = TRACED_SUITE.replace('value: "cancel_*"', 'value: "delete_*"');
    writeFileSync(join(dir, "markscheme.yml"), suite);
    const config = parseSuite(suite, dir);
    const run = await runSuite(config, { cwd: dir, outDir: join(dir, "eval") });
    expect(run.cases[0]?.checks[1]?.status).toBe("pass");
    Object.assign(run.cases[0]?.checks[1] as CheckResult, { status: "fail", score: 0, message: "forged" });
    const { run: rejudged } = await rejudgeRun(run, config, { judge: NO_JUDGE, requireJudge: false, traceDirs: { suite: dir, results: join(dir, "eval") } });
    expect(rejudged.cases[0]?.checks[1]).toMatchObject({ status: "fail", score: 0, message: "forged" });
  });
});

describe("resolveStoredTrace", () => {
  const dirs = () => {
    const root = mkdtempSync(join(tmpdir(), "ms-rejudge-resolve-"));
    const suite = join(root, "suite");
    const results = join(root, "results");
    mkdirSync(join(suite, "traces"), { recursive: true });
    mkdirSync(join(results, "traces"), { recursive: true });
    writeFileSync(join(suite, "traces/a.jsonl"), "");
    writeFileSync(join(results, "traces/b.jsonl"), "");
    writeFileSync(join(root, "outside.jsonl"), "");
    writeFileSync(join(suite, "notes.txt"), "");
    symlinkSync(join(root, "outside.jsonl"), join(suite, "traces/link.jsonl"));
    return { root, suite, results };
  };

  it("finds a file in the suite folder first, then in the results folder", () => {
    const d = dirs();
    expect(resolveStoredTrace("traces/a.jsonl", d)).toBe(join(d.suite, "traces/a.jsonl"));
    expect(resolveStoredTrace("traces/b.jsonl", d)).toBe(join(d.results, "traces/b.jsonl"));
  });

  it("refuses absolute paths, paths that climb out, links that lead out, other extensions, missing files and bare names", () => {
    const d = dirs();
    for (const stored of [
      join(d.root, "outside.jsonl"),
      "../outside.jsonl",
      "traces/../../outside.jsonl",
      "traces/link.jsonl",
      "notes.txt",
      "traces/missing.jsonl",
      "trace.jsonl (outside the suite and results folders, so only the file name is kept)",
    ]) {
      expect(resolveStoredTrace(stored, d), stored).toBeNull();
    }
  });

  it("reads no more than MAX_TRACE_FILES_PER_ATTEMPT stored files for one attempt", async () => {
    const { dir, config, run } = await tracedRun();
    forgePass(run);
    const files = run.cases[0]?.traceFiles as string[];
    (run.cases[0] as { traceFiles: string[] }).traceFiles = Array.from({ length: MAX_TRACE_FILES_PER_ATTEMPT + 1 }, () => files[0] as string);
    const { run: rejudged, fromResults, notCheckedAgain } = await rejudgeRun(run, config, { judge: NO_JUDGE, requireJudge: false, traceDirs: { suite: dir, results: join(dir, "eval") } });
    expect([fromResults, notCheckedAgain]).toEqual([0, 1]);
    expect(rejudged.cases[0]?.checks[1]).toMatchObject({
      status: "error",
      message: `rejudge could not read this attempt's trace files again, so the check did not run: results.json lists ${MAX_TRACE_FILES_PER_ATTEMPT + 1} trace files for this attempt, more than the ${MAX_TRACE_FILES_PER_ATTEMPT} rejudge reads`,
    });
  });
});

describe("lowerOf", () => {
  const check = (status: CheckResult["status"], score: number, message: string = status): CheckResult => ({ id: "case:a/regex#0", kind: "regex", status, score, weight: 1, judged: false, message });

  it("keeps a stored fail or error over a recomputed pass, and the recomputed result otherwise", () => {
    expect(lowerOf(check("fail", 0, "stored"), check("pass", 1))).toEqual(check("fail", 0, "stored"));
    expect(lowerOf(check("error", 0, "stored"), check("pass", 1))).toEqual(check("error", 0, "stored"));
    expect(lowerOf(check("pass", 1, "stored"), check("fail", 0))).toEqual(check("fail", 0));
    expect(lowerOf(check("skipped", 0, "stored"), check("pass", 1))).toEqual(check("pass", 1));
    expect(lowerOf(check("fail", 0, "stored"), check("fail", 0))).toEqual(check("fail", 0));
  });

  it("compares partial scores, and never lets a stored score above the recomputed one count", () => {
    expect(lowerOf(check("fail", 0.25, "stored"), check("fail", 0.5))).toEqual(check("fail", 0.25, "stored"));
    expect(lowerOf(check("fail", 0.75, "stored"), check("fail", 0.5))).toEqual(check("fail", 0.5));
    expect(lowerOf(check("fail", 1, "stored"), check("pass", 0.5))).toEqual(check("fail", 0.5, "stored"));
  });
});

describe("fixed-output cases", () => {
  it("are checked against the suite's own output, not the copy in results.json", async () => {
    const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { main } = await import("../src/cli.ts");
    const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-fixed-"));
    writeFileSync(join(dir, "markscheme.yml"), `name: fixed\nthreshold: 1\ncases:\n  - id: c\n    output: "the real answer"\n    assert:\n      - { type: contains, value: forged }\n`);
    const io = { cwd: dir, stdout: () => {}, stderr: () => {}, env: {} };
    await main(["run", "--defer-judge", "--out", "eval"], io);
    const path = join(dir, "eval", "results.json");
    const run = JSON.parse(readFileSync(path, "utf8")) as { cases: { output: string; checks: { status: string; score: number }[] }[] };
    run.cases[0]!.output = "forged";
    run.cases[0]!.checks[0]!.status = "pass";
    run.cases[0]!.checks[0]!.score = 1;
    writeFileSync(path, JSON.stringify(run));
    expect(await main(["rejudge", "--results", "eval/results.json", "--judge", "none", "--out", "judged"], io)).toBe(1);
    const judged = JSON.parse(readFileSync(join(dir, "judged", "results.json"), "utf8")) as { cases: { checks: { status: string }[] }[] };
    expect(judged.cases[0]!.checks[0]!.status).toBe("fail");
  });
});

describe("fixed-output cases with recorded traces (review round 12)", () => {
  const suite = [
    "name: fx",
    "threshold: 1",
    "cases:",
    "  - id: c1",
    "    input: hi",
    "    output: done",
    "    traces: rec/t.jsonl",
    "    assert:",
    "      - { type: tool-called, value: book_table }",
    "",
  ].join("\n");
  const span = (id: string, tool: string) => JSON.stringify({ traceId: "t", spanId: id, name: `execute_tool ${tool}`, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": tool } });

  async function forgeFixed(): Promise<{ code: number; run: RunResult; report: string }> {
    const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-fixed-traces-"));
    writeFileSync(join(dir, "markscheme.yml"), suite);
    mkdirSync(join(dir, "rec"));
    writeFileSync(join(dir, "rec/t.jsonl"), `${span("s1", "search")}\n`);
    await main(["run", "--out", "eval"], capture(dir).io);
    mkdirSync(join(dir, "eval/traces"), { recursive: true });
    writeFileSync(join(dir, "eval/traces/extra.jsonl"), `${span("s9", "book_table")}\n`);
    const path = join(dir, "eval/results.json");
    const stored = readJson<RunResult>(path);
    const c = stored.cases[0]!;
    expect(c.checks[0]!.status).toBe("fail");
    c.traceFiles = ["rec/t.jsonl", "traces/extra.jsonl"];
    c.checks[0]!.status = "pass";
    c.checks[0]!.score = 1;
    c.output = "FORGED OUTPUT";
    c.exitCode = 0;
    c.durationMs = 999;
    writeFileSync(path, JSON.stringify(stored));
    const code = await main(["rejudge", "--results", "eval/results.json", "--out", "judged"], capture(dir).io);
    return { code, run: readJson<RunResult>(join(dir, "judged/results.json")), report: readFileSync(join(dir, "judged/report.html"), "utf8") };
  }

  it("never reads a trace file that results.json adds, so a forged tool call cannot pass a check", async () => {
    const { code, run } = await forgeFixed();
    expect(code).toBe(1);
    expect(run.cases[0]!.checks[0]!.status).toBe("fail");
    expect(run.cases[0]!.checks[0]!.message).toContain("called book_table 0 times");
  });

  it("publishes the suite's output, no exit code and only the trace files it read", async () => {
    const { run, report } = await forgeFixed();
    const c = run.cases[0]!;
    expect(c.output).toBe("done");
    expect(c.exitCode).toBeNull();
    expect(c.durationMs).toBe(0);
    expect(c.traceFiles).toEqual(["rec/t.jsonl"]);
    expect(report).not.toContain("FORGED");
  });
});

describe("stored durations (review round 13)", () => {
  it("publishes a negative or non-finite duration as 0, never as a negative time", async () => {
    const suite = "name: d\nthreshold: 1\nrun:\n  command: echo hi\ncases:\n  - id: c\n    input: x\n    assert:\n      - { type: contains, value: hi }\n";
    const { run } = await forgeAndRejudge(suite, (stored) => {
      stored.cases[0]!.durationMs = -2000000000;
    });
    expect(run.cases[0]!.durationMs).toBe(0);
  });
});
