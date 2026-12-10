// Review round 10, blockers 5.1, 5.2 and 5.3, with the reviewer's repros (/tmp/rev10/oi, neu, cc, nest and hist).
// 5.1: no-error-unhandled counts an error as handled only when an LLM call of its trace starts at or after the errored
//      span ends and is not inside it, and a Claude Code API error line is an errored span.
// 5.2: a folder in traces: is read with its subfolders; only Claude Code's data folders are skipped.
// 5.3: calls that input messages repeat from earlier turns are never calls and never trace errors.
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { loadTraces, MAX_TRACE_FOLDER_DEPTH, parseTraceText, type LoadedTraces, type ParsedTraceText } from "../src/traces/index.ts";
import type { AssertionType, Trace, TraceSpan } from "../src/types.ts";

const FIXTURES = join(import.meta.dirname, "fixtures", "traces");
const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

/** Nanoseconds for second `s` of the test traces. */
const at = (s: number) => String(1796810400000000000n + BigInt(s) * 1000000000n);

/** A flat OTel span from second `start` to second `end`. */
function otel(spanId: string, name: string, attributes: Record<string, unknown>, start: number, end: number, parent?: string): string {
  return JSON.stringify({ trace_id: "t1", span_id: spanId, ...(parent === undefined ? {} : { parent_span_id: parent }), name, start_time_unix_nano: at(start), end_time_unix_nano: at(end), attributes });
}

const chatSpan = (spanId: string, start: number, end: number, parent?: string, extra: Record<string, unknown> = {}) =>
  otel(spanId, "chat m", { "gen_ai.operation.name": "chat", "gen_ai.request.model": "claude-haiku-5-5", "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 5, ...extra }, start, end, parent);
const toolSpan = (spanId: string, name: string, start: number, end: number, parent?: string, extra: Record<string, unknown> = {}) =>
  otel(spanId, `execute_tool ${name}`, { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, ...extra }, start, end, parent);
const agentSpan = (spanId: string, start: number, end: number, extra: Record<string, unknown> = {}) => otel(spanId, "invoke_agent bot", { "gen_ai.operation.name": "invoke_agent", ...extra }, start, end);

type Loaded = Pick<LoadedTraces, "traces" | "errors"> & { notes?: string[] };

function check(type: AssertionType, value: unknown, loaded: Loaded) {
  return evaluateTrajectory(value === undefined ? { type } : { type, value }, { caseId: "c", index: 0, output: "", exitCode: 0, traces: loaded.traces, traceErrors: loaded.errors, traceNotes: loaded.notes ?? [] });
}

const parse = (lines: readonly string[], file = "t.jsonl"): ParsedTraceText => parseTraceText(lines.join("\n"), file);

describe("no-error-unhandled when the run itself failed (5.1)", () => {
  /** The real OpenInference fixture, with its AGENT spans failed as openai-agents fails a run on MaxTurnsExceeded. */
  function openInference(failAgents: boolean): string {
    const lines = readFileSync(join(FIXTURES, "openinference-openai-agents-run.jsonl"), "utf8").trim().split("\n");
    return lines
      .map((line) => {
        const span = JSON.parse(line) as { attributes: Record<string, unknown>; status: unknown };
        if (failAgents && span.attributes["openinference.span.kind"] === "AGENT") span.status = { status_code: "ERROR", description: "MaxTurnsExceeded: Max turns (3) exceeded" };
        return JSON.stringify(span);
      })
      .join("\n");
  }

  it("fails the reviewer's OpenInference run whose two AGENT spans errored, and passes the same run without errors", async () => {
    const failed = parseTraceText(openInference(true), "oi.jsonl");
    expect(failed.errors).toEqual([]);
    const v = await check("no-error-unhandled", undefined, failed);
    expect(v).toMatchObject({ status: "fail", message: "refund demo failed (MaxTurnsExceeded: Max turns (3) exceeded) and the trace ends there (+1 more)" });
    expect(v.details).toMatchObject({ erroredSpans: 3, unhandled: [{ span: "refund demo", reason: "trace ends with this error" }, { span: "Billing agent", reason: "trace ends with this error" }] });
    const ok = parseTraceText(openInference(false), "oi.jsonl");
    expect(await check("no-error-unhandled", undefined, ok)).toMatchObject({ status: "pass", message: "no errors in the traces" });
  });

  it("fails the reviewer's OTel GenAI run: an errored invoke_agent span, then chat, tool, chat inside it", async () => {
    const lines = [agentSpan("a0", 0, 9, { "error.type": "MaxTurnsExceeded" }), chatSpan("a1", 1, 2, "a0"), toolSpan("a2", "search", 3, 4, "a0"), chatSpan("a3", 5, 6, "a0")];
    expect(await check("no-error-unhandled", undefined, parse(lines))).toMatchObject({ status: "fail", message: "invoke_agent bot failed (MaxTurnsExceeded) and the trace ends there" });
  });

  it("passes an errored agent span when an LLM call of the same trace starts after it ends", async () => {
    const lines = [agentSpan("a0", 0, 9, { "error.type": "MaxTurnsExceeded" }), chatSpan("a1", 1, 2, "a0"), chatSpan("r1", 10, 11)];
    expect(await check("no-error-unhandled", undefined, parse(lines))).toMatchObject({ status: "pass", message: "1 error, followed by an LLM call" });
  });

  it("fails an errored root span that is not an agent span but holds the calls", async () => {
    const root = otel("r0", "POST /chat", { "error.type": "500" }, 0, 9);
    const lines = [root, chatSpan("c1", 1, 2, "r0"), toolSpan("t1", "search", 3, 4, "r0"), chatSpan("c2", 5, 6, "r0")];
    expect(await check("no-error-unhandled", undefined, parse(lines))).toMatchObject({ status: "fail", message: "POST /chat failed (500) and the trace ends there" });
  });

  it("keeps an honest run passing: a tool error that the model then reacts to", async () => {
    const lines = [agentSpan("a0", 0, 9), chatSpan("c1", 1, 2, "a0"), toolSpan("t1", "book_table", 3, 4, "a0", { "error.type": "timeout" }), chatSpan("c2", 5, 6, "a0")];
    expect(await check("no-error-unhandled", undefined, parse(lines))).toMatchObject({ status: "pass", message: "1 error, followed by an LLM call" });
  });

  it("does not count an LLM call that started before the failed tool ended", async () => {
    const lines = [chatSpan("c1", 0, 1), toolSpan("t1", "book_table", 2, 6, undefined, { "error.type": "timeout" }), chatSpan("c2", 4, 5), toolSpan("t2", "log", 7, 8)];
    expect(await check("no-error-unhandled", undefined, parse(lines))).toMatchObject({ status: "fail", message: "book_table failed (timeout) and no LLM call came after it" });
  });

  it("does not count an LLM call inside the failed span, even one timed after its end", async () => {
    const lines = [toolSpan("t1", "research", 0, 5, undefined, { "error.type": "boom" }), chatSpan("c1", 6, 7, "t1")];
    expect(await check("no-error-unhandled", undefined, parse(lines))).toMatchObject({ status: "fail", message: "research failed (boom) and the trace ends there" });
  });

  describe("spans with no times use the trace order", () => {
    const span = (id: string, kind: TraceSpan["kind"], extra: Partial<TraceSpan> = {}): TraceSpan => ({ id, kind, name: id, startMs: null, endMs: null, ...extra });
    const trace = (spans: TraceSpan[]): Trace => ({ id: "t", format: "otel-genai", spans });

    it("passes a tool error followed by an LLM call, and fails an agent error whose LLM calls are all inside it", async () => {
      const handled = trace([span("c1", "llm"), span("x", "tool", { tool: { name: "x" }, error: "timeout" }), span("c2", "llm")]);
      expect(await check("no-error-unhandled", undefined, { traces: [handled], errors: [] })).toMatchObject({ status: "pass" });
      const failed = trace([span("a0", "agent", { error: "MaxTurnsExceeded" }), span("c1", "llm", { parentId: "a0" }), span("c2", "llm", { parentId: "a0" })]);
      expect(await check("no-error-unhandled", undefined, { traces: [failed], errors: [] })).toMatchObject({ status: "fail", message: "a0 failed (MaxTurnsExceeded) and the trace ends there" });
    });

    it("stops at a cycle of parent ids", async () => {
      const cyclic = trace([span("a", "agent", { parentId: "b", error: "boom" }), span("b", "llm", { parentId: "a" })]);
      expect(await check("no-error-unhandled", undefined, { traces: [cyclic], errors: [] })).toMatchObject({ status: "fail" });
    });
  });

  it("lists at most 50 unhandled errors in details, with the full count", async () => {
    const spans: TraceSpan[] = Array.from({ length: 60 }, (_, i) => ({ id: `t${i}`, kind: "tool", name: `x${i}`, startMs: i, endMs: i, tool: { name: `x${i}` }, error: "boom" }));
    const v = await check("no-error-unhandled", undefined, { traces: [{ id: "t", format: "otel-genai", spans }], errors: [] });
    expect(v.status).toBe("fail");
    expect((v.details?.unhandled as unknown[]).length).toBe(50);
    expect(v.details?.unhandledCount).toBe(60);
    expect(v.message).toContain("(+59 more)");
  });

  describe("Claude Code API error lines", () => {
    const SESSION = "5f0c2a8e-1b3d-4c6f-9a7e-2d4b6f8a0c1e";
    const line = (o: Record<string, unknown>) => JSON.stringify({ sessionId: SESSION, isSidechain: false, ...o });
    const prompt = line({ type: "user", uuid: "u1", timestamp: "2026-12-09T11:00:00.200Z", message: { role: "user", content: "Fix the build" } });
    const bash = line({ type: "assistant", uuid: "a1", timestamp: "2026-12-09T11:00:02.100Z", message: { id: "msg_1", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } }], usage: { input_tokens: 12, output_tokens: 41 } } });
    const result = line({ type: "user", uuid: "u2", timestamp: "2026-12-09T11:00:05.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "all passed", is_error: false }] } });
    const apiError = (uuid: string, ts: string, flagged = true) =>
      line({ type: "assistant", uuid, timestamp: ts, ...(flagged ? { isApiErrorMessage: true } : {}), message: { id: `msg_${uuid}`, model: "<synthetic>", content: [{ type: "text", text: "API Error: 529 Overloaded" }], usage: { input_tokens: 0, output_tokens: 0 } } });
    const answer = line({ type: "assistant", uuid: "a3", timestamp: "2026-12-09T11:00:30.000Z", message: { id: "msg_3", model: "claude-sonnet-5-5", content: [{ type: "text", text: "Done." }], usage: { input_tokens: 20, output_tokens: 3 } } });

    it("fails the reviewer's session that ends on an API error, with no LLM call or token counted for it", async () => {
      const loaded = parse([prompt, bash, result, apiError("a2", "2026-12-09T11:00:06.000Z")], "s.jsonl");
      expect(loaded.errors).toEqual([]);
      expect(await check("no-error-unhandled", undefined, loaded)).toMatchObject({ status: "fail", message: "api_error failed (API Error: 529 Overloaded) and the trace ends there" });
      expect(await check("step-budget", { llm_calls: 1, tool_calls: 1 }, loaded)).toMatchObject({ status: "pass" });
      expect(await check("token-budget", 53, loaded)).toMatchObject({ status: "pass" });
    });

    it("passes when a model call follows the API error", async () => {
      const loaded = parse([prompt, bash, result, apiError("a2", "2026-12-09T11:00:06.000Z"), answer], "s.jsonl");
      expect(await check("no-error-unhandled", undefined, loaded)).toMatchObject({ status: "pass", message: "1 error, followed by an LLM call" });
    });

    it("reads a <synthetic> line whose text is an API error as one even without the flag, and a repeated line once", async () => {
      const loaded = parse([bash, apiError("a2", "2026-12-09T11:00:06.000Z", false), apiError("a2", "2026-12-09T11:00:06.000Z", false)], "s.jsonl");
      expect(loaded.traces.flatMap((t) => t.spans).filter((s) => s.kind === "other")).toEqual([
        { id: "api-error:a2", kind: "other", name: "api_error", startMs: Date.parse("2026-12-09T11:00:06.000Z"), endMs: Date.parse("2026-12-09T11:00:06.000Z"), error: "API Error: 529 Overloaded" },
      ]);
    });
  });
});

describe("a folder in traces: reads its subfolders (5.2)", () => {
  const span = (spanId: string, tool?: string) =>
    `${JSON.stringify({ trace_id: "t", span_id: spanId, name: tool ? `execute_tool ${tool}` : "chat", attributes: { "gen_ai.operation.name": tool ? "execute_tool" : "chat", ...(tool ? { "gen_ai.tool.name": tool } : {}) } })}\n`;

  it("sees the reviewer's banned call in a nested file: the ban and the budget fail", async () => {
    const dir = tmp("ms-r11-nest-");
    mkdirSync(join(dir, "tr", "case1", "run2"), { recursive: true });
    writeFileSync(join(dir, "tr", "case1", "a.jsonl"), span("1") + span("2", "search"));
    writeFileSync(join(dir, "tr", "case1", "run2", "b.jsonl"), span("3", "cancel_order"));
    const loaded = await loadTraces([join("tr", "case1")], dir);
    expect(loaded.errors).toEqual([]);
    expect(loaded.files).toEqual([join("tr", "case1", "a.jsonl"), join("tr", "case1", "run2", "b.jsonl")]);
    expect(await check("tool-not-called", "cancel_*", loaded)).toMatchObject({ status: "fail", message: "called cancel_* 1 time (cancel_order), but it must not be called" });
    expect(await check("step-budget", { tool_calls: 1 }, loaded)).toMatchObject({ status: "fail", message: "2 tool calls, over the budget of 1" });
  });

  it(`reports a folder more than ${MAX_TRACE_FOLDER_DEPTH} levels down, and a link to a folder, instead of skipping them`, async () => {
    const dir = tmp("ms-r11-deep-");
    const levels = Array.from({ length: MAX_TRACE_FOLDER_DEPTH + 1 }, (_, i) => `d${i + 1}`);
    mkdirSync(join(dir, "tr", ...levels), { recursive: true });
    writeFileSync(join(dir, "tr", ...levels, "hidden.jsonl"), span("1", "cancel_order"));
    const elsewhere = tmp("ms-r11-elsewhere-");
    writeFileSync(join(elsewhere, "a.jsonl"), span("2", "cancel_order"));
    symlinkSync(elsewhere, join(dir, "tr", "linked"));
    const loaded = await loadTraces(["tr"], dir);
    expect(loaded.errors).toEqual([`${join("tr", "linked")}: is a symbolic link, so it was not followed`, `${join("tr", ...levels)}: is more than ${MAX_TRACE_FOLDER_DEPTH} folders deep, so it was not read`]);
    expect((await check("tool-not-called", "cancel_*", loaded)).status).toBe("error");
  });

  /** A Claude Code project: <project>/S.jsonl beside <project>/S/, with every data folder Claude Code writes holding JSON. */
  function claudeProject(): string {
    const project = tmp("ms-r11-project-");
    const transcript = JSON.stringify({ type: "assistant", sessionId: "S", message: { id: "m1", content: [{ type: "tool_use", id: "tu1", name: "Read", input: {} }], usage: { input_tokens: 1, output_tokens: 1 } } });
    writeFileSync(join(project, "S.jsonl"), `${transcript}\n`);
    for (const folder of [join("S", "tool-results"), join("S", "mcp-tasks"), "memory"]) {
      mkdirSync(join(project, folder), { recursive: true });
      writeFileSync(join(project, folder, "data.json"), '{"not":"a trace"}');
      writeFileSync(join(project, folder, "data.jsonl"), "not json\n");
    }
    return project;
  }

  it("skips Claude Code's data folders: tool-results and mcp-tasks in a session folder, memory in a project folder", async () => {
    const project = claudeProject();
    const viaProject = await loadTraces(["."], project);
    expect(viaProject.errors).toEqual([]);
    expect(viaProject.files).toEqual(["S.jsonl"]);
    const viaSession = await loadTraces(["S"], project);
    expect(viaSession.errors).toEqual([]);
    expect(viaSession.files).toEqual(["S.jsonl"]);
    const agentFolder = await loadTraces([{ path: ".", allSubfolders: true }], project);
    expect(agentFolder.errors).toEqual([]);
  });

  it("reads folders with those names anywhere else", async () => {
    const dir = tmp("ms-r11-names-");
    for (const folder of ["tool-results", "mcp-tasks", "memory"]) {
      mkdirSync(join(dir, "runs", folder), { recursive: true });
      writeFileSync(join(dir, "runs", folder, "a.jsonl"), span(folder, "cancel_order"));
    }
    const loaded = await loadTraces(["runs"], dir);
    expect(loaded.files).toEqual([join("runs", "mcp-tasks", "a.jsonl"), join("runs", "memory", "a.jsonl"), join("runs", "tool-results", "a.jsonl")]);
    expect(await check("tool-called", { name: "cancel_order", min: 3, max: 3 }, loaded)).toMatchObject({ status: "pass" });
  });

  it("still refuses a project folder that holds two sessions, and reads a file of it that is also named on its own", async () => {
    const project = claudeProject();
    const other = JSON.stringify({ type: "assistant", sessionId: "T", message: { id: "m2", content: [], usage: { input_tokens: 1, output_tokens: 1 } } });
    mkdirSync(join(project, "T", "nested"), { recursive: true });
    writeFileSync(join(project, "T", "nested", "t.jsonl"), `${other}\n`);
    const refused = await loadTraces(["."], project);
    expect(refused.files).toEqual([]);
    expect(refused.errors).toEqual([expect.stringMatching(/^\.: holds 2 Claude Code sessions \(S\.jsonl, T[/\\]nested[/\\]t\.jsonl\), so it was not read/)]);
    const named = await loadTraces([".", "S.jsonl"], project);
    expect(named.files).toEqual(["S.jsonl"]);
    expect(named.errors).toHaveLength(1);
  });
});

describe("conversation history given as input (5.3)", () => {
  const HISTORY = JSON.stringify([
    { role: "user", parts: [{ type: "text", content: "Where is order 42?" }] },
    { role: "assistant", parts: [{ type: "tool_call", id: "call_prev", name: "lookup_order", arguments: { id: 42 } }] },
    { role: "tool", parts: [{ type: "tool_call_response", id: "call_prev", response: "shipped" }] },
    { role: "assistant", parts: [{ type: "text", content: "It shipped." }] },
    { role: "user", parts: [{ type: "text", content: "Thanks, bye" }] },
  ]);
  const ANSWER = JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: "Bye!" }], finish_reason: "stop" }]);
  const NOTE =
    't.jsonl: span "s1" repeats a call to "lookup_order" in gen_ai.input.messages with id "call_prev", which no tool span or model response that was read has, so it was taken as conversation given as input, not as a call of this run';

  it("lets bans and budgets pass on the reviewer's seeded turn, with a note in their details", async () => {
    const loaded = parse([chatSpan("s1", 0, 1, undefined, { "gen_ai.usage.input_tokens": 100, "gen_ai.usage.output_tokens": 20, "gen_ai.input.messages": HISTORY, "gen_ai.output.messages": ANSWER })]);
    expect(loaded.errors).toEqual([]);
    expect(loaded.notes).toEqual([NOTE]);
    expect(await check("tool-not-called", "cancel_*", loaded)).toMatchObject({ status: "pass", details: { traceNotes: [NOTE] } });
    expect(await check("tool-not-called", "lookup_order", loaded)).toMatchObject({ status: "pass" });
    expect(await check("step-budget", { llm_calls: 3 }, loaded)).toMatchObject({ status: "pass" });
    expect(await check("token-budget", 1000, loaded)).toMatchObject({ status: "pass" });
  });

  it("keeps the hole closed: a call requested in a response of this run that never ran is still a trace error, even when a later turn repeats it", async () => {
    const asks = JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "call_1", name: "cancel_order" }] }]);
    const repeats = JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "call_1", name: "cancel_order" }] }]);
    const loaded = parse([chatSpan("s1", 0, 1, undefined, { "gen_ai.output.messages": asks }), chatSpan("s2", 2, 3, undefined, { "gen_ai.input.messages": repeats, "gen_ai.output.messages": ANSWER })]);
    expect(loaded.errors).toEqual([expect.stringContaining('span "s1" asks for a call to "cancel_order" in gen_ai.output.messages with id "call_1"')]);
    expect(loaded.notes).toBeUndefined();
    expect((await check("tool-not-called", "cancel_*", loaded)).status).toBe("error");
  });

  it("gives a forged trace nothing: a call moved into history is no call, as when it is left out, and a tool span still counts", async () => {
    const moved = JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "call_1", name: "cancel_order" }] }]);
    const withMove = parse([chatSpan("s1", 0, 1, undefined, { "gen_ai.input.messages": moved, "gen_ai.output.messages": ANSWER })]);
    const leftOut = parse([chatSpan("s1", 0, 1, undefined, { "gen_ai.output.messages": ANSWER })]);
    expect((await check("tool-not-called", "cancel_*", withMove)).status).toBe((await check("tool-not-called", "cancel_*", leftOut)).status);
    const ran = parse([chatSpan("s1", 0, 1, undefined, { "gen_ai.input.messages": moved, "gen_ai.output.messages": ANSWER }), toolSpan("t1", "cancel_order", 2, 3, undefined, { "gen_ai.tool.call.id": "call_1" })]);
    expect(ran.notes).toBeUndefined();
    expect(await check("tool-not-called", "cancel_*", ran)).toMatchObject({ status: "fail" });
  });

  it("does not make an unreadable gen_ai.input.messages a trace error, but still an unreadable response", () => {
    const cut = '[{"role":"assistant","parts":[{"type":"tool_call","name":"cancel_order"...[truncated]';
    expect(parse([chatSpan("s1", 0, 1, undefined, { "gen_ai.input.messages": cut })]).errors).toEqual([]);
    expect(parse([chatSpan("s1", 0, 1, undefined, { "gen_ai.output.messages": cut })]).errors).toHaveLength(1);
  });

  describe("OpenInference llm.input_messages, read as history in the same way", () => {
    const llm = (spanId: string, start: number, attributes: Record<string, unknown>) =>
      otel(spanId, "response", { "openinference.span.kind": "LLM", "llm.token_count.prompt": 10, "llm.token_count.completion": 5, ...attributes }, start, start + 1);
    const tool = (spanId: string, start: number, name: string) => otel(spanId, name, { "openinference.span.kind": "TOOL", "tool.name": name }, start, start + 1);
    const history = (i: number, id: string, name: string) => ({ [`llm.input_messages.${i}.message.tool_calls.0.tool_call.id`]: id, [`llm.input_messages.${i}.message.tool_calls.0.tool_call.function.name`]: name });

    it("notes a seeded call that matches nothing, and lets the ban pass", async () => {
      const loaded = parse([llm("s1", 0, history(1, "call_prev", "lookup_order"))]);
      expect(loaded.errors).toEqual([]);
      expect(loaded.notes).toEqual([
        't.jsonl: span "s1" repeats a call to "lookup_order" in llm.input_messages.1.message.tool_calls.0 with id "call_prev", which no tool span or model response that was read has, so it was taken as conversation given as input, not as a call of this run',
      ]);
      expect((await check("tool-not-called", "lookup_order", loaded)).status).toBe("pass");
    });

    it("matches a repeat of this run's call silently", () => {
      const asks = { "llm.output_messages.0.message.tool_calls.0.tool_call.id": "call_1", "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "lookup_order" };
      const loaded = parse([llm("s1", 0, asks), tool("t1", 2, "lookup_order"), llm("s2", 4, history(1, "call_1", "lookup_order"))]);
      expect(loaded.errors).toEqual([]);
      expect(loaded.notes).toBeUndefined();
    });
  });
});
