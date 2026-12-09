// rejudge works out usage (tokens, estimated cost, latency) again from the trace files it reads again, as the runner
// does, and never keeps the usage or a case reliability that results.json gives. Where the trace files cannot be
// read again, the usage is left out and the console says so.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { rescoreCase } from "../src/rejudge/rescore.ts";
import type { CaseReliability, CaseResult, CheckResult, RunResult, Usage } from "../src/types.ts";

function capture(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: {}, cwd },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

/** Writes one LLM call (1000 input and 200 output tokens on claude-haiku-5-5) to MARKSCHEME_TRACES_DIR, then answers. */
const AGENT = `
const { writeFileSync } = require("node:fs");
const span = JSON.stringify({ name: "chat claude-haiku-5-5", trace_id: "0123456789abcdef0123456789abcdef", span_id: "0000000000000001",
  start_time_unix_nano: 1796810400000000000, end_time_unix_nano: 1796810402000000000,
  attributes: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "claude-haiku-5-5", "gen_ai.usage.input_tokens": 1000, "gen_ai.usage.output_tokens": 200 } });
if (process.env.MARKSCHEME_TRACES_DIR) writeFileSync(require("node:path").join(process.env.MARKSCHEME_TRACES_DIR, "trace.jsonl"), span + "\\n");
process.stdout.write("booked");
`;

/** A traced case (one attempt), a repeated case (two attempts, a trace folder each) and a plain case. */
const SUITE = `name: usage
threshold: 1
run:
  command: node agent.cjs
cases:
  - id: traced
    input: book
    assert:
      - { type: contains, value: booked }
      - { type: tool-not-called, value: "cancel_*" }
  - id: repeated
    input: book
    repeat: 2
    assert:
      - { type: contains, value: booked }
  - id: plain
    input: book
    assert:
      - { type: contains, value: booked }
`;

const ONE_CALL: Usage = { llmCalls: 1, toolCalls: 0, inputTokens: 1000, outputTokens: 200, costUsd: 0.002, costIsEstimate: true, latencyMs: 2000 };
const FORGED: Usage = { llmCalls: 0, toolCalls: 0, inputTokens: 1, outputTokens: 1, costUsd: 0.000001, costIsEstimate: true, latencyMs: 1 };

const readRun = (path: string): RunResult => JSON.parse(readFileSync(path, "utf8")) as RunResult;
const caseOf = (run: RunResult, id: string) => run.cases.find((c) => c.caseId === id) as CaseResult;

/** Runs SUITE with --defer-judge into eval/, lets `change` edit the folder or the stored results, then rejudges. */
async function deferThenRejudge(change: (dir: string, run: RunResult) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-usage-"));
  writeFileSync(join(dir, "agent.cjs"), AGENT);
  writeFileSync(join(dir, "markscheme.yml"), SUITE);
  expect(await main(["run", "--defer-judge", "--out", "eval"], capture(dir).io)).toBe(0);
  const stored = readRun(join(dir, "eval", "results.json"));
  const copy = structuredClone(stored);
  change(dir, copy);
  writeFileSync(join(dir, "eval", "results.json"), JSON.stringify(copy));
  const c = capture(dir);
  const code = await main(["rejudge", "--results", "eval/results.json", "--out", "judged", "--judge", "none"], c.io);
  return { code, out: c.out(), stored, run: readRun(join(dir, "judged", "results.json")) };
}

describe("rejudge works out usage again", () => {
  it("gives the run's own usage when results.json is honest", async () => {
    const { code, out, stored, run } = await deferThenRejudge();
    expect(code).toBe(0);
    expect(caseOf(stored, "traced").usage).toEqual(ONE_CALL);
    expect(caseOf(run, "traced").usage).toEqual(ONE_CALL);
    expect(caseOf(run, "repeated").attempts?.map((a) => a.usage)).toEqual([ONE_CALL, ONE_CALL]);
    expect(caseOf(run, "repeated").usage).toEqual(caseOf(stored, "repeated").usage);
    expect(caseOf(run, "plain").usage).toBeUndefined();
    expect(run.reliability?.usage).toEqual(stored.reliability?.usage);
    expect(out).not.toContain("left out the usage");
  });

  it("replaces usage forged in results.json, on cases and on attempts", async () => {
    const { run } = await deferThenRejudge((_dir, r) => {
      caseOf(r, "traced").usage = FORGED;
      caseOf(r, "plain").usage = FORGED;
      const repeated = caseOf(r, "repeated");
      repeated.usage = FORGED;
      for (const a of repeated.attempts ?? []) a.usage = FORGED;
    });
    expect(caseOf(run, "traced").usage).toEqual(ONE_CALL);
    expect(caseOf(run, "plain").usage).toBeUndefined();
    expect(caseOf(run, "repeated").attempts?.map((a) => a.usage)).toEqual([ONE_CALL, ONE_CALL]);
    expect(caseOf(run, "repeated").usage).toMatchObject({ llmCalls: 2, inputTokens: 2000, outputTokens: 400 });
    expect(run.reliability?.usage).toMatchObject({ llmCalls: 2, inputTokens: 2000, outputTokens: 400 });
  });

  it("drops a reliability that results.json gives a case that ran once", async () => {
    const forged = { n: 9, passes: 9, passRate: 1 } as unknown as CaseReliability;
    const { run } = await deferThenRejudge((_dir, r) => {
      caseOf(r, "traced").reliability = forged;
      caseOf(r, "plain").reliability = forged;
    });
    expect(caseOf(run, "traced").reliability).toBeUndefined();
    expect(caseOf(run, "plain").reliability).toBeUndefined();
    expect(caseOf(run, "repeated").reliability).toMatchObject({ n: 2, passes: 2 });
  });

  it("leaves out the usage of an attempt whose trace file cannot be read again, and says so", async () => {
    const { code, out, run } = await deferThenRejudge((dir, r) => {
      const second = caseOf(r, "repeated").attempts?.[1]?.traceFiles?.[0] as string;
      rmSync(join(dir, second));
    });
    expect(code).toBe(0);
    const repeated = caseOf(run, "repeated");
    expect(repeated.attempts?.map((a) => a.usage)).toEqual([ONE_CALL, undefined]);
    expect(repeated.usage).toBeUndefined();
    expect(out).toContain("markscheme: left out the usage of 1 attempt: its trace files could not be read again\n");
  });
});

describe("rescoreCase and usage", () => {
  const passed: CheckResult = { id: "case:c/contains#0", kind: "contains", status: "pass", score: 1, weight: 1, judged: false, message: "" };
  const stored: CaseResult = {
    caseId: "c",
    output: "o",
    exitCode: 0,
    durationMs: 3,
    checks: [passed],
    usage: FORGED,
    reliability: { n: 9 } as unknown as CaseReliability,
  };

  it("drops the stored usage and reliability when it is given no usage", () => {
    expect(rescoreCase(stored, [[passed]])).toEqual({ caseId: "c", output: "o", exitCode: 0, durationMs: 3, checks: [passed] });
  });

  it("puts in the usage it is given", () => {
    expect(rescoreCase(stored, [[passed]], [ONE_CALL]).usage).toEqual(ONE_CALL);
  });

  it("sums the attempts' usage, and leaves the case's out when one attempt has none", () => {
    const attempt = (n: number) => ({ attempt: n, output: "o", exitCode: 0, durationMs: 3, score: 1, passed: true, usage: FORGED });
    const repeated: CaseResult = { ...stored, attempts: [attempt(1), attempt(2)] };
    const both = rescoreCase(repeated, [[passed], [passed]], [ONE_CALL, ONE_CALL]);
    expect(both.usage).toMatchObject({ llmCalls: 2, inputTokens: 2000, outputTokens: 400, latencyMs: 4000 });
    expect(both.usage?.costUsd).toBeCloseTo(0.004, 12);
    const one = rescoreCase(repeated, [[passed], [passed]], [ONE_CALL, null]);
    expect(one.usage).toBeUndefined();
    expect(one.attempts?.map((a) => a.usage)).toEqual([ONE_CALL, undefined]);
    expect(one.reliability).toMatchObject({ n: 2, passes: 2 });
  });
});
