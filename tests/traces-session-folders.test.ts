// A `traces:` folder and Claude Code's session layout. Claude Code writes a session's own transcript to
// <project>/<session>.jsonl and its subagents to <project>/<session>/subagents/agent-<id>.jsonl, so the session folder
// does not hold the main transcript. A folder source reads the <name>.jsonl beside it, subagent lines with no parent call
// are a trace error, and a folder that holds more than one session is refused rather than merged into one trajectory.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AssertionContext } from "../src/assertions.ts";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { main } from "../src/cli.ts";
import { loadTraces, parseTraceText, type LoadedTraces } from "../src/traces/index.ts";
import type { AssertionType, CliIo, RunResult, Trace } from "../src/types.ts";

/** One transcript line. `marks` adds subagent fields (agentId, isSidechain, parent_tool_use_id). */
function line(type: "assistant" | "user", session: string, message: unknown, marks: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, sessionId: session, timestamp: "2026-12-01T10:00:01Z", ...marks, message });
}

function toolUse(session: string, id: string, name: string, marks: Record<string, unknown> = {}): string {
  return line("assistant", session, { id: `msg_${id}`, model: "claude-sonnet-5-5", content: [{ type: "tool_use", id, name, input: { id: 42 } }], usage: { input_tokens: 10, output_tokens: 5 } }, marks);
}

function toolResult(session: string, id: string, rollup?: unknown, marks: Record<string, unknown> = {}): string {
  const text = line("user", session, { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "done" }] }, marks);
  return rollup === undefined ? text : JSON.stringify({ ...(JSON.parse(text) as object), toolUseResult: rollup });
}

/** The reviewer's main transcript: cancel_order, then a Task whose subagent "abc" calls search. */
function mainTranscript(session: string): string {
  return [toolUse(session, `${session}_1`, "cancel_order"), toolResult(session, `${session}_1`), toolUse(session, `${session}_2`, "Task"), toolResult(session, `${session}_2`, { agentId: `${session}-abc`, totalToolUseCount: 1 })].join("\n") + "\n";
}

function subagentTranscript(session: string): string {
  const marks = { agentId: `${session}-abc`, isSidechain: true };
  return [toolUse(session, `${session}_s1`, "search", marks), toolResult(session, `${session}_s1`, undefined, marks)].join("\n") + "\n";
}

/** <project>/<session>.jsonl and <project>/<session>/subagents/agent-<session>-abc.jsonl for each session. */
function project(sessions: readonly string[] = ["sess1"]): string {
  const dir = mkdtempSync(join(tmpdir(), "ms-session-folders-"));
  for (const session of sessions) {
    writeFileSync(join(dir, `${session}.jsonl`), mainTranscript(session));
    mkdirSync(join(dir, session, "subagents"), { recursive: true });
    writeFileSync(join(dir, session, "subagents", `agent-${session}-abc.jsonl`), subagentTranscript(session));
  }
  return dir;
}

const ctx = (loaded: LoadedTraces): AssertionContext => ({ caseId: "c", index: 0, output: "", exitCode: null, traces: loaded.traces, traceErrors: loaded.errors });
const check = (type: AssertionType, value: unknown, loaded: LoadedTraces) => evaluateTrajectory({ type, value }, ctx(loaded));
const toolNames = (traces: readonly Trace[]) => traces.flatMap((t) => t.spans.filter((s) => s.kind === "tool").map((s) => s.tool?.name));

const PARENT_ADVICE =
  "so the parent transcript was not read and its own tool calls and tokens are missing. Claude Code writes it to <project>/<session>.jsonl, beside the <session> folder: point traces: at that file or at the <session> folder, which reads both";

describe("a session folder as the trace path", () => {
  it("reads <session>.jsonl beside it, so the main transcript's calls count (the reviewer's case)", async () => {
    const loaded = await loadTraces(["sess1"], project());
    expect(loaded.files).toEqual(["sess1.jsonl", join("sess1", "subagents", "agent-sess1-abc.jsonl")]);
    expect(loaded.errors).toEqual([]);
    expect(toolNames(loaded.traces).sort()).toEqual(["Task", "cancel_order", "search"]);
    expect(await check("tool-not-called", "cancel_*", loaded)).toMatchObject({ status: "fail", message: "called cancel_* 1 time (cancel_order), but it must not be called" });
    expect(await check("step-budget", { tool_calls: 1 }, loaded)).toMatchObject({ status: "fail", message: "3 tool calls, over the budget of 1" });
  });

  it("finds the transcript beside it however the folder is written", async () => {
    const dir = project();
    expect((await loadTraces(["sess1/"], dir)).files[0]).toBe("sess1.jsonl");
    expect((await loadTraces([join(dir, "sess1")], "/")).files[0]).toBe(join(dir, "sess1.jsonl"));
    expect((await loadTraces(["."], join(dir, "sess1"))).files[0]).toBe(join("..", "sess1.jsonl"));
  });

  it("reads the transcript once when it is also given as a file", async () => {
    const loaded = await loadTraces(["sess1", "sess1.jsonl"], project());
    expect(loaded.files).toEqual(["sess1.jsonl", join("sess1", "subagents", "agent-sess1-abc.jsonl")]);
    expect(loaded.errors).toEqual([]);
  });

  it("does not take a folder beside it with that name as a transcript", async () => {
    const dir = project();
    mkdirSync(join(dir, "other"));
    mkdirSync(join(dir, "other.jsonl"));
    const loaded = await loadTraces(["other"], dir);
    expect(loaded.files).toEqual([]);
    expect(loaded.errors).toEqual([]);
  });

  it("reads the file beside any folder source, not only a session folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-sibling-"));
    mkdirSync(join(dir, "runs"));
    const span = JSON.stringify({ trace_id: "t", span_id: "s", name: "execute_tool search", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "search" } });
    writeFileSync(join(dir, "runs.jsonl"), `${span}\n`);
    expect((await loadTraces(["runs"], dir)).files).toEqual(["runs.jsonl"]);
  });

  it("is a trace error when the transcript beside it is missing, and bans and budgets fail closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-session-alone-"));
    mkdirSync(join(dir, "sess1", "subagents"), { recursive: true });
    writeFileSync(join(dir, "sess1", "subagents", "agent-sess1-abc.jsonl"), subagentTranscript("sess1"));
    const loaded = await loadTraces(["sess1"], dir);
    expect(loaded.errors).toEqual([`${join("sess1", "subagents", "agent-sess1-abc.jsonl")}: has lines of subagent "sess1-abc", but no Task or Agent call that was read gives that agentId, ${PARENT_ADVICE}`]);
    expect(await check("tool-not-called", "cancel_*", loaded)).toMatchObject({ status: "error" });
    expect(await check("step-budget", { tool_calls: 1 }, loaded)).toMatchObject({ status: "error" });
    expect(await check("token-budget", 1000, loaded)).toMatchObject({ status: "error" });
  });
});

describe("subagent lines with no parent call", () => {
  it("are a trace error for a subagents file read alone", () => {
    const parsed = parseTraceText(subagentTranscript("sess1"), "agent-sess1-abc.jsonl");
    expect(parsed.errors).toEqual([`agent-sess1-abc.jsonl: has lines of subagent "sess1-abc", but no Task or Agent call that was read gives that agentId, ${PARENT_ADVICE}`]);
  });

  it("are a trace error when the rollup names another agentId", () => {
    const parent = [toolUse("s", "t1", "Task"), toolResult("s", "t1", { agentId: "other" })].join("\n");
    const errors = parseTraceText(`${parent}\n${subagentTranscript("s")}`, "s.jsonl").errors;
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain('ran a subagent (agentId "other"), but no line of its transcript was read');
    expect(errors[1]).toContain('has lines of subagent "s-abc", but no Task or Agent call that was read gives that agentId');
  });

  it("are a trace error when marked only isSidechain: true", () => {
    const text = toolUse("s", "t1", "search", { isSidechain: true });
    expect(parseTraceText(text, "s.jsonl").errors).toEqual([`s.jsonl: has subagent lines (isSidechain: true) with no agentId, so no Task or Agent call can be matched to them, ${PARENT_ADVICE}`]);
  });

  it("are a trace error for Agent SDK lines whose parent_tool_use_id matches no tool call", () => {
    const sdk = JSON.stringify({ type: "assistant", session_id: "sdk", parent_tool_use_id: "toolu_task", message: { id: "m", content: [{ type: "tool_use", id: "toolu_rm", name: "Bash", input: {} }] } });
    expect(parseTraceText(sdk, "sdk.jsonl").errors).toEqual([`sdk.jsonl: has subagent lines with parent_tool_use_id "toolu_task", but no tool call that was read has that id, ${PARENT_ADVICE}`]);
  });

  it("are matched by a parent call in another file of the load", async () => {
    const loaded = await loadTraces(["sess1.jsonl", join("sess1", "subagents", "agent-sess1-abc.jsonl")], project());
    expect(loaded.errors).toEqual([]);
  });

  it("are not needed for main transcript lines (isSidechain: false)", () => {
    const text = toolUse("s", "t1", "search", { isSidechain: false });
    expect(parseTraceText(text, "s.jsonl").errors).toEqual([]);
  });
});

describe("a folder that holds more than one Claude Code session", () => {
  it("is refused: none of its files is read, and the error names the session files", async () => {
    const loaded = await loadTraces(["."], project(["sess1", "sess2"]));
    expect(loaded.files).toEqual([]);
    expect(loaded.traces).toEqual([]);
    expect(loaded.errors).toEqual([
      ".: holds 2 Claude Code sessions (sess1.jsonl, sess2.jsonl), so it was not read, because they would be merged into one trajectory. Point traces: at one session: its <session>.jsonl file, or its <session> folder, which reads the <session>.jsonl beside it too",
    ]);
    const v = await check("tool-called", "cancel_order", loaded);
    expect(v.status).toBe("error");
    expect(v.message).toMatch(/^no traces for this case: \.: holds 2 Claude Code sessions/);
  });

  it("names at most five session files, then a count", async () => {
    const loaded = await loadTraces(["."], project(["a", "b", "c", "d", "e", "f", "g"]));
    expect(loaded.errors[0]).toContain("holds 7 Claude Code sessions (a.jsonl, b.jsonl, c.jsonl, d.jsonl, e.jsonl and 2 more), so it was not read");
  });

  it("refuses only that folder: other trace paths of the case are still read", async () => {
    const dir = project(["sess1", "sess2"]);
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "nested", "only.jsonl"), mainTranscript("only"));
    const loaded = await loadTraces([".", join("nested", "only.jsonl")], dir);
    expect(loaded.files).toEqual([join("nested", "only.jsonl")]);
    expect(loaded.errors).toHaveLength(2);
    // The folder is read with its subfolders, so the session in nested/ counts for it too.
    expect(loaded.errors[0]).toMatch(/^\.: holds 3 Claude Code sessions/);
    expect(loaded.errors[1]).toContain('ran a subagent (agentId "only-abc"), but no line of its transcript was read');
  });

  it("is read when it holds one session beside other trace files", async () => {
    const dir = project(["sess1"]);
    writeFileSync(join(dir, "otel.jsonl"), `${JSON.stringify({ trace_id: "t", span_id: "s", name: "chat", attributes: { "gen_ai.operation.name": "chat" } })}\n`);
    const loaded = await loadTraces(["."], dir);
    expect(loaded.errors).toEqual([]);
    expect(loaded.files).toContain("otel.jsonl");
  });

  it("is not refused when the session files are given one by one", async () => {
    const loaded = await loadTraces(["sess1.jsonl", "sess2.jsonl", "sess1", "sess2"], project(["sess1", "sess2"]));
    expect(loaded.errors).toEqual([]);
    expect(loaded.traces.map((t) => t.id).sort()).toEqual(["sess1", "sess2"]);
  });
});

describe("markscheme run with a session folder in traces:", () => {
  it("fails a ban on a call in the main transcript", async () => {
    const dir = project();
    writeFileSync(join(dir, "markscheme.yml"), "name: cc\nthreshold: 1\ncases:\n  - id: s\n    output: ok\n    traces: sess1\n    assert:\n      - { type: tool-not-called, value: cancel_* }\n");
    const io: CliIo = { stdout: () => {}, stderr: () => {}, env: {}, cwd: dir };
    expect(await main(["run", "--out", "out"], io)).toBe(1);
    const results = JSON.parse(readFileSync(join(dir, "out", "results.json"), "utf8")) as RunResult;
    expect(results.cases[0]?.traceFiles).toEqual(["sess1.jsonl", join("sess1", "subagents", "agent-sess1-abc.jsonl")]);
    expect(results.cases[0]?.checks.map((k) => [k.status, k.message])).toEqual([["fail", "called cancel_* 1 time (cancel_order), but it must not be called"]]);
  });
});
