// Fixes from the third review of traces and trajectory checks:
// 1. unreadable trace lines never let a check that needs something absent or bounded pass;
// 2. latency-budget measures only spans with a start and an end;
// 3. token counts are safe whole numbers, and their sums stay finite, so results.json stays valid;
// 4. deeply nested tool arguments give a plain error, never a stack overflow;
// 5. the suite pass-rate interval is marked rough with fewer than 10 cases.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AssertionContext } from "../src/assertions.ts";
import { evaluateTrajectory, MAX_DETAIL_TRACE_ERRORS } from "../src/assertions/trajectory.ts";
import { main } from "../src/cli.ts";
import { addUsage, FEW_CASES, spanTiming, usageFromTraces } from "../src/reliability/index.ts";
import { renderReliability } from "../src/report/sections.ts";
import { cmdReport } from "../src/report/cli.ts";
import { runSuite } from "../src/runner.ts";
import { reliabilityLines } from "../src/score.ts";
import { loadTraces, MAX_TRACE_LINE_BYTES, parseTraceText } from "../src/traces/index.ts";
import { addTokens, canonicalJson, count, MAX_JSON_DEPTH, MAX_TOKEN_COUNT, nestedTooDeep, tokenCount, TOO_DEEP_MARKER } from "../src/traces/json.ts";
import { anyValue } from "../src/traces/otel.ts";
import type { AssertionType, CaseResult, CliIo, RunResult, SuiteConfig, Trace, TraceSpan, Usage } from "../src/types.ts";
import { baseRun } from "./report-helpers.ts";

// --- builders ----------------------------------------------------------------

let nextId = 0;
const id = () => `s${++nextId}`;

function llm(start: number | null, tokens: { in?: number; out?: number } = { in: 100, out: 10 }, extra: Partial<TraceSpan> = {}): TraceSpan {
  const s: TraceSpan = { id: id(), kind: "llm", name: "chat", startMs: start, endMs: start === null ? null : start + 50, model: "claude-haiku-5-5", ...extra };
  if (tokens.in !== undefined) s.inputTokens = tokens.in;
  if (tokens.out !== undefined) s.outputTokens = tokens.out;
  return s;
}

function tool(name: string, start: number | null, args?: unknown, extra: Partial<TraceSpan> = {}): TraceSpan {
  return { id: id(), kind: "tool", name: `execute_tool ${name}`, startMs: start, endMs: start === null ? null : start + 20, tool: { name, ...(args === undefined ? {} : { args }) }, ...extra };
}

const trace = (spans: TraceSpan[]): Trace => ({ id: "t1", format: "otel-genai", spans });
const ctx = (traces: Trace[], extra: Partial<AssertionContext> = {}): AssertionContext => ({ caseId: "c", index: 0, output: "", exitCode: null, traces, ...extra });
const run = (type: AssertionType, value: unknown, traces: Trace[], extra: Partial<AssertionContext> = {}) =>
  evaluateTrajectory(value === undefined ? { type } : { type, value }, ctx(traces, extra));

const OVERSIZED = "t.jsonl:2: line is over 5 MB, so it was skipped";
const TRACE_ERRORS = [OVERSIZED, "t.jsonl:3: not valid JSON (Unexpected token)"];
const UNTRUSTED = `some trace lines could not be read, so this check cannot be trusted: ${OVERSIZED} (+1 more)`;
const WARNING = `(warning: some trace lines could not be read: ${OVERSIZED} (+1 more))`;
const withErrors = { traceErrors: TRACE_ERRORS };

/** llm -> search(q=a) -> llm -> book(size=2) -> llm */
const booking = () => trace([llm(0), tool("search", 100, { q: "a" }), llm(200), tool("book", 300, { size: 2 }), llm(400)]);

function capture(cwd: string): { io: CliIo; err: () => string } {
  const err: string[] = [];
  return { io: { stdout: () => {}, stderr: (t) => void err.push(t), env: {}, cwd }, err: () => err.join("") };
}

// --- 1. trace errors ---------------------------------------------------------

describe("1. unreadable trace lines never let a hard-rule check pass", () => {
  it("reviewer repro: cancel_order on an oversized line makes tool-not-called an error, not a pass", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-r3-repro-"));
    const ok = JSON.stringify({ trace_id: "t", span_id: "a", name: "chat", attributes: { "gen_ai.operation.name": "chat" } });
    const hidden = JSON.stringify({
      trace_id: "t",
      span_id: "b",
      name: "execute_tool cancel_order",
      attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "cancel_order", padding: "x".repeat(MAX_TRACE_LINE_BYTES) },
    });
    writeFileSync(join(dir, "t.jsonl"), `${ok}\n${hidden}\n`);

    const loaded = await loadTraces(["t.jsonl"], dir);
    expect(loaded.traces[0]?.spans).toHaveLength(1);
    expect(loaded.errors).toEqual([OVERSIZED]);

    const config: SuiteConfig = { version: 1, name: "r", threshold: 1, cases: [{ id: "c", input: "", output: "x", traces: ["t.jsonl"], assert: [{ type: "tool-not-called", value: "cancel_*" }] }] };
    const result = await runSuite(config, { cwd: dir });
    const check = result.cases[0]?.checks[0];
    expect(check?.status).toBe("error");
    expect(check?.message).toBe(`some trace lines could not be read, so this check cannot be trusted: ${OVERSIZED}`);
    expect(check?.details).toMatchObject({ traceErrors: [OVERSIZED], readSpansGave: { status: "pass" } });
    expect(result.summary.overall).toBe(0);
    expect(result.passed).toBe(false);
  });

  it("loadTraces reports malformed lines and keeps the readable spans", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-r3-bad-"));
    writeFileSync(join(dir, "t.jsonl"), `${JSON.stringify({ trace_id: "t", span_id: "a", name: "x" })}\n{not json\n`);
    const loaded = await loadTraces(["t.jsonl"], dir);
    expect(loaded.traces[0]?.spans).toHaveLength(1);
    expect(loaded.errors[0]).toMatch(/^t\.jsonl:2: not valid JSON/);
  });

  // [type, value, traces, extra context, status with trace errors]
  const table: Array<[string, AssertionType, unknown, () => Trace[], Partial<AssertionContext>, "pass" | "fail" | "error"]> = [
    ["tool-called with no max, satisfied", "tool-called", "search", () => [booking()], {}, "pass"],
    ["tool-called with no max, not satisfied", "tool-called", "refund", () => [booking()], {}, "error"],
    ["tool-called with a max, within it", "tool-called", { name: "search", max: 1 }, () => [booking()], {}, "error"],
    ["tool-called with a max, over it", "tool-called", { name: "search", max: 1 }, () => [trace([tool("search", 1), tool("search", 2)])], {}, "fail"],
    ["tool-not-called, not called", "tool-not-called", "cancel_*", () => [booking()], {}, "error"],
    ["tool-not-called, called", "tool-not-called", "book", () => [booking()], {}, "fail"],
    ["tool-order, followed", "tool-order", ["search", "book"], () => [booking()], {}, "pass"],
    ["tool-order, not followed", "tool-order", ["book", "search"], () => [booking()], {}, "error"],
    ["tool-args, all valid", "tool-args", { name: "book", schema: { type: "object", required: ["size"] } }, () => [booking()], {}, "error"],
    ["tool-args, one invalid", "tool-args", { name: "book", schema: { type: "object", required: ["time"] } }, () => [booking()], {}, "fail"],
    ["tool-args, no calls", "tool-args", { name: "refund", schema: { type: "object" } }, () => [booking()], {}, "error"],
    ["step-budget, within", "step-budget", 10, () => [booking()], {}, "error"],
    ["step-budget, over", "step-budget", 1, () => [booking()], {}, "fail"],
    ["token-budget, within", "token-budget", 1_000_000, () => [booking()], {}, "error"],
    ["token-budget, over", "token-budget", 10, () => [booking()], {}, "fail"],
    ["cost-budget, within", "cost-budget", 1, () => [booking()], {}, "error"],
    ["cost-budget, over", "cost-budget", 0, () => [booking()], {}, "fail"],
    ["latency-budget from traces, within", "latency-budget", 10_000, () => [booking()], {}, "error"],
    ["latency-budget from traces, over", "latency-budget", 1, () => [booking()], {}, "fail"],
    ["latency-budget from the command, over", "latency-budget", 1, () => [trace([tool("x", null)])], { durationMs: 500 }, "error"],
    ["no-loop, no loop", "no-loop", undefined, () => [booking()], {}, "error"],
    ["no-loop, a loop", "no-loop", 2, () => [trace([tool("ping", 1, {}), tool("ping", 2, {})])], {}, "fail"],
    ["no-error-unhandled, no errors", "no-error-unhandled", undefined, () => [booking()], {}, "error"],
    ["no-error-unhandled, an unhandled error", "no-error-unhandled", undefined, () => [trace([llm(0), tool("x", 1, {}, { error: "boom" })])], {}, "error"],
  ];

  it.each(table)("%s: without trace errors, the details hold none", async (_name, type, value, traces, extra, expected) => {
    const plain = await run(type, value, traces(), extra);
    expect(plain.details).not.toHaveProperty("traceErrors");
    if (expected !== "error") expect(plain.status).toBe(expected);
  });

  it.each(table)("%s: with trace errors, the status follows the rule", async (_name, type, value, traces, extra, expected) => {
    const plain = await run(type, value, traces(), extra);
    const v = await run(type, value, traces(), { ...extra, ...withErrors });
    expect(v.status).toBe(expected);
    expect(v.details).toMatchObject({ traceErrors: TRACE_ERRORS });
    if (expected === "error") {
      expect(v.message).toBe(UNTRUSTED);
      expect(v.details).toMatchObject({ readSpansGave: { status: plain.status, message: plain.message } });
    } else {
      expect(v.message).toBe(`${plain.message} ${WARNING}`);
    }
  });

  it("keeps an error from the check itself, adding the trace errors", async () => {
    const v = await run("token-budget", 100, [trace([tool("x", 1)])], withErrors);
    expect(v.status).toBe("error");
    expect(v.message).toBe(`the traces have no LLM spans with token counts; also, some trace lines could not be read: ${OVERSIZED} (+1 more)`);
    expect(v.details).toEqual({ traceErrors: TRACE_ERRORS });
  });

  it("lists at most MAX_DETAIL_TRACE_ERRORS trace errors in details, with the full count", async () => {
    const many = Array.from({ length: MAX_DETAIL_TRACE_ERRORS + 5 }, (_, i) => `t.jsonl:${i + 1}: not valid JSON`);
    const v = await run("tool-not-called", "cancel_*", [booking()], { traceErrors: many });
    expect(v.message).toBe(`some trace lines could not be read, so this check cannot be trusted: t.jsonl:1: not valid JSON (+${many.length - 1} more)`);
    expect(v.details).toMatchObject({ traceErrors: many.slice(0, MAX_DETAIL_TRACE_ERRORS), traceErrorCount: many.length });
  });

  it("reports a bad token count as a trace error, so token-budget cannot pass on the rest", async () => {
    const line = JSON.stringify({ trace_id: "t", span_id: "a", name: "chat", attributes: { "gen_ai.operation.name": "chat", "gen_ai.usage.input_tokens": "lots", "gen_ai.usage.output_tokens": 5 } });
    const parsed = parseTraceText(line, "t.jsonl");
    expect(parsed.errors).toEqual(['t.jsonl:1: gen_ai.usage.input_tokens is not a whole number from 0 to 9007199254740991 (got "lots"), so it was ignored']);
    const v = await run("token-budget", 100, parsed.traces, { traceErrors: parsed.errors });
    expect(v.status).toBe("error");
  });
});

// --- 2. latency ----------------------------------------------------------------

describe("2. latency-budget measures only spans with a start and an end", () => {
  it("errors when spans have only a start time, instead of reporting 0 ms", async () => {
    const t = trace([llm(1000, undefined, { endMs: null }), tool("x", 5000, {}, { endMs: null })]);
    const v = await run("latency-budget", 1, [t], { durationMs: 9000 });
    expect(v).toMatchObject({ status: "error", message: "cannot check latency: no span has both a start and an end time (2 spans with only part of their timing)" });
    expect(v.details).toEqual({ incompleteSpans: 2 });
  });

  it("treats an end before the start, or an end with no start, as incomplete", async () => {
    expect(await run("latency-budget", 1, [trace([llm(1000, undefined, { endMs: 10 })])])).toMatchObject({
      status: "error",
      message: "cannot check latency: no span has both a start and an end time (1 span with only part of its timing)",
    });
    expect(await run("latency-budget", 1, [trace([llm(null, undefined, { endMs: 10 })])])).toMatchObject({ status: "error" });
  });

  it("measures the complete spans and says how many were not counted", async () => {
    const t = trace([llm(1000), tool("x", 1100, {}, { endMs: 1400 }), tool("y", 9000, {}, { endMs: null })]);
    const v = await run("latency-budget", 400, [t]);
    expect(v).toMatchObject({ status: "pass", message: "traces took 400 ms (budget 400 ms; 1 span with only part of its timing not counted)" });
    expect(v.details).toEqual({ latencyMs: 400, budgetMs: 400, source: "traces", incompleteSpans: 1 });
    expect(await run("latency-budget", 399, [t])).toMatchObject({ status: "fail", message: "traces took 400 ms, over the budget of 399 ms; 1 span with only part of its timing not counted" });
  });

  it("still falls back to the command duration when no span has any timing", async () => {
    expect(await run("latency-budget", 500, [trace([llm(null), tool("x", null)])], { durationMs: 400 })).toMatchObject({ status: "pass", message: "command took (traces have no timings) 400 ms (budget 500 ms)" });
  });

  it("spanTiming counts complete and incomplete spans; usage latency falls back to the command duration", () => {
    const spans = [llm(100), llm(300, undefined, { endMs: 900 }), tool("a", 50, {}, { endMs: null }), tool("b", null), tool("c", 10, {}, { endMs: 5 })];
    expect(spanTiming(spans)).toEqual({ extentMs: 800, complete: 2, incomplete: 2 });
    expect(spanTiming([])).toEqual({ extentMs: null, complete: 0, incomplete: 0 });
    expect(usageFromTraces([trace([llm(5, undefined, { endMs: null })])], 321).latencyMs).toBe(321);
  });
});

// --- 3. token counts -------------------------------------------------------------

describe("3. token counts are safe whole numbers and sums stay finite", () => {
  it("count accepts whole numbers from 0 to MAX_TOKEN_COUNT, as numbers or numeric strings", () => {
    expect(count(0)).toBe(0);
    expect(count("12")).toBe(12);
    expect(count(MAX_TOKEN_COUNT)).toBe(MAX_TOKEN_COUNT);
    for (const bad of [1e308, "1e308", MAX_TOKEN_COUNT + 1, 12.5, -1, "", " ", "many", Infinity, NaN, true, [], {}, null, undefined]) expect(count(bad)).toBeUndefined();
  });

  it("tokenCount reports a present but bad value, and says nothing for an absent one", () => {
    const problems: string[] = [];
    expect(tokenCount(undefined, "k", problems)).toBeUndefined();
    expect(tokenCount(null, "k", problems)).toBeUndefined();
    expect(problems).toEqual([]);
    expect(tokenCount("1e308", "k", problems)).toBeUndefined();
    expect(tokenCount(1e308, "k", problems)).toBeUndefined();
    expect(tokenCount({ a: 1 }, "k", problems)).toBeUndefined();
    expect(problems).toEqual([
      'k is not a whole number from 0 to 9007199254740991 (got "1e308"), so it was ignored',
      "k is not a whole number from 0 to 9007199254740991 (got 1e+308), so it was ignored",
      "k is not a whole number from 0 to 9007199254740991 (got an object), so it was ignored",
    ]);
    expect(tokenCount(7, "k", problems)).toBe(7);
  });

  it("addTokens caps at MAX_TOKEN_COUNT", () => {
    expect(addTokens(2, 3)).toBe(5);
    expect(addTokens(MAX_TOKEN_COUNT, MAX_TOKEN_COUNT)).toBe(MAX_TOKEN_COUNT);
  });

  it("drops a hostile Claude Code count with a problem, and caps an input total that adds up past the maximum", () => {
    const line = (usage: Record<string, unknown>, n: number) =>
      JSON.stringify({ type: "assistant", sessionId: "s", timestamp: "2026-12-09T10:00:00Z", message: { id: `m${n}`, model: "claude-haiku-5-5", usage } });
    const text = [line({ input_tokens: "1e308", output_tokens: 1e308 }, 1), line({ input_tokens: MAX_TOKEN_COUNT, cache_read_input_tokens: MAX_TOKEN_COUNT, output_tokens: 1 }, 2)].join("\n");
    const r = parseTraceText(text, "cc.jsonl");
    expect(r.errors).toEqual([
      'cc.jsonl:1: usage.input_tokens is not a whole number from 0 to 9007199254740991 (got "1e308"), so it was ignored',
      "cc.jsonl:1: usage.output_tokens is not a whole number from 0 to 9007199254740991 (got 1e+308), so it was ignored",
      "cc.jsonl:2: usage input tokens add up to 9007199254740991 or more, so the count was capped there",
    ]);
    const [first, second] = r.traces[0]?.spans ?? [];
    expect(first).not.toHaveProperty("inputTokens");
    expect(first).not.toHaveProperty("outputTokens");
    expect(second).toMatchObject({ inputTokens: MAX_TOKEN_COUNT, cacheReadTokens: MAX_TOKEN_COUNT, outputTokens: 1 });
    expect(second).not.toHaveProperty("cacheWriteTokens");
  });

  it("caps usage sums, so they stay finite", () => {
    const big = trace([llm(0, { in: MAX_TOKEN_COUNT, out: MAX_TOKEN_COUNT }), llm(1, { in: MAX_TOKEN_COUNT, out: 1 })]);
    const u = usageFromTraces([big], 0);
    expect(u.inputTokens).toBe(MAX_TOKEN_COUNT);
    expect(u.outputTokens).toBe(MAX_TOKEN_COUNT);
    expect(Number.isFinite(u.costUsd)).toBe(true);
    const sum = addUsage([u, u]);
    expect([sum.inputTokens, sum.outputTokens]).toEqual([MAX_TOKEN_COUNT, MAX_TOKEN_COUNT]);
  });

  it("token-budget errors rather than passing when the counts reach the cap", async () => {
    const big = trace([llm(0, { in: MAX_TOKEN_COUNT, out: 1 })]);
    expect(await run("token-budget", 1e20, [big])).toMatchObject({ status: "error", message: "the token counts add up to 9,007,199,254,740,991 or more, so they cannot be checked against the budget" });
    expect(await run("token-budget", 100, [big])).toMatchObject({ status: "fail" });
  });

  it("a run with hostile token values writes a results.json that markscheme report accepts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-r3-tokens-"));
    const span = (n: number, input: unknown) => ({
      trace_id: "t",
      span_id: `s${n}`,
      name: "chat",
      start_time_unix_nano: `${1_700_000_000_000 + n}000000`,
      end_time_unix_nano: `${1_700_000_000_001 + n}000000`,
      attributes: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "claude-haiku-5-5", "gen_ai.usage.input_tokens": input, "gen_ai.usage.output_tokens": 1 },
    });
    const lines = [span(1, 1e308), span(2, "1e308"), span(3, MAX_TOKEN_COUNT), span(4, MAX_TOKEN_COUNT)].map((s) => JSON.stringify(s)).join("\n");
    writeFileSync(join(dir, "agent.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.MARKSCHEME_TRACES_DIR + "/run.jsonl", ${JSON.stringify(lines)});\nprocess.stdout.write("done");\n`);
    writeFileSync(
      join(dir, "markscheme.yml"),
      "name: hostile\nthreshold: 0\nrepeat: 2\nrun:\n  command: node agent.mjs\ncases:\n  - id: c\n    input: q\n    assert:\n      - type: contains\n        value: done\n      - type: token-budget\n        value: 100\n",
    );
    const outDir = join(dir, "out");
    const c = capture(dir);
    expect(await main(["run", "--out", outDir], c.io)).toBe(0);
    const text = readFileSync(join(outDir, "results.json"), "utf8");
    const results = JSON.parse(text) as RunResult;
    expect(results.reliability?.usage.inputTokens).toBe(MAX_TOKEN_COUNT);
    expect(results.reliability?.perAttempt.inputTokens).toBe(MAX_TOKEN_COUNT / 2);
    const budget = results.cases[0]?.checks.find((k) => k.kind === "token-budget");
    expect(budget?.status).toBe("fail");
    expect(budget?.details?.traceErrors).toHaveLength(2);
    expect(await cmdReport(["--results", join(outDir, "results.json"), "--out", join(dir, "report.html")], c.io)).toBe(0);
    // The only line allowed is the notice of variables hidden from the agent, which depends on the test's environment.
    expect(c.err().replace(/^markscheme: hidden from the agent .*\n/, "")).toBe("");
  });
});

// --- 4. deep nesting -------------------------------------------------------------

describe("4. deeply nested tool arguments never overflow the stack", () => {
  const DEPTH = 200_000;
  const deepText = `${"[".repeat(DEPTH)}${"]".repeat(DEPTH)}`;
  const deepValue = () => JSON.parse(deepText) as unknown;

  function nested(levels: number): unknown {
    let v: unknown = 1;
    for (let i = 0; i < levels; i++) v = [v];
    return v;
  }

  it("nestedTooDeep allows exactly MAX_JSON_DEPTH levels and handles any depth", () => {
    expect(nestedTooDeep(1)).toBe(false);
    expect(nestedTooDeep(nested(MAX_JSON_DEPTH))).toBe(false);
    expect(nestedTooDeep(nested(MAX_JSON_DEPTH + 1))).toBe(true);
    expect(nestedTooDeep({ a: { b: nested(MAX_JSON_DEPTH - 1) } })).toBe(true);
    expect(nestedTooDeep(deepValue())).toBe(true);
  });

  it("canonicalJson replaces values below MAX_JSON_DEPTH with a marker instead of overflowing", () => {
    expect(canonicalJson(nested(MAX_JSON_DEPTH))).toBe(`${"[".repeat(MAX_JSON_DEPTH)}1${"]".repeat(MAX_JSON_DEPTH)}`);
    expect(canonicalJson(deepValue())).toBe(`${"[".repeat(MAX_JSON_DEPTH)}${JSON.stringify(TOO_DEEP_MARKER)}${"]".repeat(MAX_JSON_DEPTH)}`);
  });

  it("anyValue stops at MAX_JSON_DEPTH levels of OTLP lists", () => {
    let v: unknown = { intValue: "1" };
    for (let i = 0; i < DEPTH; i++) v = { arrayValue: { values: [v] } };
    let decoded = anyValue(v);
    for (let i = 0; i < MAX_JSON_DEPTH; i++) decoded = (decoded as unknown[])[0];
    expect(decoded).toBe(TOO_DEEP_MARKER);
  });

  it("a trace whose tool arguments nest 200,000 levels deep gives plain errors in every check that compares them", async () => {
    const line = (n: number) =>
      JSON.stringify({ trace_id: "t", span_id: `s${n}`, name: "execute_tool search", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "search", "gen_ai.tool.call.arguments": deepText } });
    const parsed = parseTraceText(`${line(1)}\n${line(2)}`, "deep.jsonl");
    expect(parsed.errors).toEqual([]);
    const traces = parsed.traces;
    const tooDeep = "the arguments of 2 tool calls are nested more than 64 levels deep, so they cannot be compared";
    expect(await run("no-loop", undefined, traces)).toMatchObject({ status: "error", message: tooDeep });
    expect(await run("tool-not-called", { name: "search", args: { q: "a" } }, traces)).toMatchObject({ status: "error", message: "the arguments of 2 tool calls to search are nested more than 64 levels deep, so they cannot be compared" });
    expect(await run("tool-called", { name: "search", args: { q: "a" } }, traces)).toMatchObject({ status: "error" });
    expect(await run("tool-args", { name: "search", schema: { type: "array" } }, traces)).toMatchObject({ status: "error", message: "the arguments of 2 tool calls to search are nested more than 64 levels deep, so they cannot be validated" });
    // Checks that never look at the arguments still run.
    expect(await run("tool-called", "search", traces)).toMatchObject({ status: "pass" });
    expect(await run("tool-not-called", "search", traces)).toMatchObject({ status: "fail" });
  });
});

// --- 5. few-case caveat ----------------------------------------------------------

describe("5. the suite pass-rate interval is marked rough with fewer than 10 cases", () => {
  const usage: Usage = { llmCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: null, costIsEstimate: true, latencyMs: 0 };

  function runWith(caseCount: number): RunResult {
    const cases: CaseResult[] = Array.from({ length: caseCount }, (_, i) => ({
      caseId: `c${i}`,
      output: "",
      exitCode: 0,
      durationMs: 0,
      checks: [],
      attempts: [1, 2].map((attempt) => ({ attempt, output: "", exitCode: 0, durationMs: 0, score: 1, passed: attempt === 1 || i % 2 === 0 })),
    }));
    const reliability = { k: 2, cases: caseCount, passAtK: 1, passHatK: 0.5, passRate: 0.75, wilson: { lo: 0.5, hi: 0.9 }, meanScore: 1, scoreVariance: 0, usage, perAttempt: { costUsd: null, latencyMs: 0, inputTokens: 0, outputTokens: 0 } };
    return baseRun({ cases, reliability });
  }

  it("adds the caveat to the CLI line below FEW_CASES cases only", () => {
    expect(FEW_CASES).toBe(10);
    expect(reliabilityLines(runWith(FEW_CASES - 1))[0]).toMatch(/resampling cases; rough: fewer than 10 cases\)$/);
    expect(reliabilityLines(runWith(FEW_CASES))[0]).toMatch(/resampling cases\)$/);
  });

  it("adds a short note pointing to the simulation in the HTML report below FEW_CASES cases only", () => {
    const note = "Rough: fewer than 10 cases. With few cases a 95% interval covers the true pass rate less often than it says. In a seeded simulation with 4 cases (scripts/interval-coverage.ts), it did so only 77% to 94% of the time.";
    expect(renderReliability(runWith(4))).toContain(`<p>${note}</p>`);
    expect(renderReliability(runWith(FEW_CASES))).not.toContain("Rough:");
  });

  it("the note's figures match the committed simulation output for 4 cases", () => {
    const text = readFileSync(join(import.meta.dirname, "..", "scripts", "interval-coverage.txt"), "utf8");
    const fourCases = text.split("\n").filter((l) => /^\s+4\s/.test(l)).map((l) => Number(l.trim().split(/\s+/).at(-1)?.replace("%", "")));
    expect([Math.min(...fourCases), Math.max(...fourCases)]).toEqual([77, 94]);
  });
});
