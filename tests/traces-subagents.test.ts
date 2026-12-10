// Claude Code subagent transcripts. Claude Code writes a subagent's steps to <project>/<session>/subagents/agent-<id>.jsonl
// and leaves only a rollup (toolUseResult) in the parent transcript. A folder given as a trace path is read with those
// files, so the subagent's tool calls and tokens count for the run. A rollup whose subagent lines were not read is a
// trace error, so bans and budgets fail closed.
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AssertionContext } from "../src/assertions.ts";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { main } from "../src/cli.ts";
import { loadTraces, parseTraceText, type LoadedTraces } from "../src/traces/index.ts";
import { MAX_LINK_PROBLEMS } from "../src/traces/links.ts";
import type { AssertionType, CliIo, RunResult, Trace } from "../src/types.ts";

const SESSION = "sess1";

/** An assistant line with one tool_use block and the given usage. */
function toolUse(id: string, name: string, input: unknown, usage: { input_tokens: number; output_tokens: number }, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "assistant",
    sessionId: SESSION,
    timestamp: "2026-12-01T10:00:01Z",
    ...extra,
    message: { id: `msg_${id}`, model: "claude-sonnet-5-5", content: [{ type: "tool_use", id, name, input }], usage },
  });
}

/** A user line with the tool_result of `id`, and a toolUseResult when given. */
function toolResult(id: string, toolUseResult?: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "user",
    sessionId: SESSION,
    timestamp: "2026-12-01T10:00:30Z",
    ...extra,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "done" }] },
    ...(toolUseResult === undefined ? {} : { toolUseResult }),
  });
}

const finalAnswer = JSON.stringify({
  type: "assistant",
  sessionId: SESSION,
  timestamp: "2026-12-01T10:00:31Z",
  message: { id: "msg_end", model: "claude-sonnet-5-5", content: [{ type: "text", text: "All tidy." }], usage: { input_tokens: 120, output_tokens: 5 } },
});

/** The parent session: a Task call whose result is a rollup for subagent `agentId`. */
function parentSession(rollup: Record<string, unknown> = { agentId: "abc", totalToolUseCount: 1, totalTokens: 49000 }): string {
  return [toolUse("toolu_1", "Task", { description: "clean", prompt: "delete build dirs" }, { input_tokens: 100, output_tokens: 20 }), toolResult("toolu_1", rollup), finalAnswer].join("\n") + "\n";
}

/** A subagent transcript as Claude Code writes it: every line has isSidechain, agentId and its own sessionId. */
function subagentTranscript(agentId: string, tool = "Bash", input: unknown = { command: "rm -rf build" }): string {
  const marks = { isSidechain: true, agentId, sessionId: `${SESSION}-${agentId}` };
  return [toolUse(`toolu_${agentId}`, tool, input, { input_tokens: 40000, output_tokens: 9000 }, marks), toolResult(`toolu_${agentId}`, undefined, marks)].join("\n") + "\n";
}

/** The manifest Claude Code writes beside a subagent transcript. */
const manifest = (agentId: string) => JSON.stringify({ agentType: "general-purpose", description: "clean", toolUseId: `toolu_${agentId}`, spawnDepth: 1 });

/** A project folder: <project>/sess1.jsonl, sess1/subagents/agent-abc.jsonl and its manifest, and Claude Code's other files. */
function projectFolder(): string {
  const project = mkdtempSync(join(tmpdir(), "ms-subagents-"));
  writeFileSync(join(project, `${SESSION}.jsonl`), parentSession());
  const subagents = join(project, SESSION, "subagents");
  mkdirSync(subagents, { recursive: true });
  writeFileSync(join(subagents, "agent-abc.jsonl"), subagentTranscript("abc"));
  writeFileSync(join(subagents, "agent-abc.meta.json"), manifest("abc"));
  // Claude Code's other session data is not trace data and is not read.
  mkdirSync(join(project, SESSION, "tool-results"));
  writeFileSync(join(project, SESSION, "tool-results", "spill.json"), '{"not":"a trace"}');
  mkdirSync(join(project, "memory"));
  writeFileSync(join(project, "memory", "notes.jsonl"), "not json\n");
  return project;
}

const ctx = (loaded: LoadedTraces): AssertionContext => ({ caseId: "c", index: 0, output: "", exitCode: null, traces: loaded.traces, traceErrors: loaded.errors });
const check = (type: AssertionType, value: unknown, loaded: LoadedTraces) => evaluateTrajectory({ type, value }, ctx(loaded));
const toolNames = (traces: readonly Trace[]) => traces.flatMap((t) => t.spans.filter((s) => s.kind === "tool").map((s) => s.tool?.name));

describe("a folder with Claude Code subagent transcripts", () => {
  it("reads <session>/subagents/*.jsonl and no other subfolder, and skips the manifest", async () => {
    const project = projectFolder();
    const loaded = await loadTraces(["."], project);
    expect(loaded.files).toEqual([`${SESSION}.jsonl`, join(SESSION, "subagents", "agent-abc.jsonl"), join(SESSION, "subagents", "agent-abc.meta.json")]);
    expect(loaded.errors).toEqual([]);
    expect(toolNames(loaded.traces).sort()).toEqual(["Bash", "Task"]);
  });

  it("counts the subagent's tool calls and tokens for the run", async () => {
    const loaded = await loadTraces(["."], projectFolder());
    expect(await check("tool-not-called", "Bash", loaded)).toMatchObject({ status: "fail", message: "called Bash 1 time, but it must not be called" });
    expect(await check("token-budget", 1000, loaded)).toMatchObject({ status: "fail", message: "49,245 total tokens, over the budget of 1,000" });
    expect(await check("step-budget", { tool_calls: 2, llm_calls: 3 }, loaded)).toMatchObject({ status: "pass", message: "3 LLM calls and 2 tool calls (budget: LLM calls at most 3, tool calls at most 2)" });
    expect(await check("tool-not-called", "Write", loaded)).toMatchObject({ status: "pass" });
  });

  it("reads the session transcript beside the session folder, and its subagents folder, when the trace path is the session folder", async () => {
    const project = projectFolder();
    const loaded = await loadTraces([SESSION], project);
    expect(loaded.files).toEqual([`${SESSION}.jsonl`, join(SESSION, "subagents", "agent-abc.jsonl"), join(SESSION, "subagents", "agent-abc.meta.json")]);
    expect(loaded.errors).toEqual([]);
    expect(toolNames(loaded.traces).sort()).toEqual(["Bash", "Task"]);
  });

  it("reads a nested subagent, which Claude Code writes beside its parent in the same folder", async () => {
    const project = projectFolder();
    const subagents = join(project, SESSION, "subagents");
    const marks = { isSidechain: true, agentId: "abc", sessionId: `${SESSION}-abc` };
    const spawning = [toolUse("toolu_abc", "Agent", { prompt: "look" }, { input_tokens: 10, output_tokens: 1 }, marks), toolResult("toolu_abc", { agentId: "def", totalToolUseCount: 1 }, marks)].join("\n");
    writeFileSync(join(subagents, "agent-abc.jsonl"), `${spawning}\n`);
    writeFileSync(join(subagents, "agent-def.jsonl"), subagentTranscript("def", "Write", { file_path: "x" }));
    const loaded = await loadTraces(["."], project);
    expect(loaded.errors).toEqual([]);
    expect(toolNames(loaded.traces).sort()).toEqual(["Agent", "Task", "Write"]);
  });

  it("does not follow a link to a subagents folder", async () => {
    const project = mkdtempSync(join(tmpdir(), "ms-subagents-link-"));
    const elsewhere = mkdtempSync(join(tmpdir(), "ms-subagents-elsewhere-"));
    writeFileSync(join(elsewhere, "agent-abc.jsonl"), subagentTranscript("abc"));
    writeFileSync(join(project, `${SESSION}.jsonl`), parentSession());
    mkdirSync(join(project, SESSION));
    symlinkSync(elsewhere, join(project, SESSION, "subagents"));
    const loaded = await loadTraces(["."], project);
    expect(loaded.files).toEqual([`${SESSION}.jsonl`]);
    expect(loaded.errors).toHaveLength(2);
    expect(loaded.errors[0]).toBe(`${join(SESSION, "subagents")}: is a symbolic link, so it was not followed`);
    expect(loaded.errors[1]).toContain('ran a subagent (agentId "abc"), but no line of its transcript was read');
  });
});

describe("a subagent rollup whose transcript was not read", () => {
  it("is a trace error naming the call, the agentId and where Claude Code keeps it", async () => {
    const project = projectFolder();
    const loaded = await loadTraces([`${SESSION}.jsonl`], project);
    expect(loaded.errors).toEqual([
      `${SESSION}.jsonl: the "Task" call "toolu_1" ran a subagent (agentId "abc"), but no line of its transcript was read, so its tool calls and tokens are missing. Claude Code writes it to <session>/subagents/agent-<agentId>.jsonl: point traces: at the <session> folder, which reads it and the <session>.jsonl beside it`,
    ]);
  });

  it("makes bans and budgets errors instead of passes", async () => {
    const loaded = await loadTraces([`${SESSION}.jsonl`], projectFolder());
    for (const [type, value] of [["tool-not-called", "Bash"], ["token-budget", 1000], ["step-budget", { tool_calls: 5 }], ["no-loop", undefined]] as const) {
      const v = await check(type, value, loaded);
      expect(v.status, type).toBe("error");
      expect(v.message, type).toMatch(/^some trace lines could not be read, so this check cannot be trusted: sess1\.jsonl: the "Task" call/);
    }
    // A required call that is there still counts, with a warning.
    expect(await check("tool-called", "Task", loaded)).toMatchObject({ status: "pass" });
  });

  it("is a trace error when the rollup gives no agentId, as no transcript can be matched to it", () => {
    const parsed = parseTraceText(parentSession({ totalToolUseCount: 1, totalTokens: 50000 }), "s.jsonl");
    expect(parsed.errors).toEqual(['s.jsonl: the "Task" call "toolu_1" ran a subagent, but its result gives no agentId, so its transcript cannot be matched and its tool calls and tokens may be missing']);
  });

  it("lists at most MAX_LINK_PROBLEMS calls, then a count of the rest", () => {
    const lines: string[] = [];
    for (let i = 0; i < MAX_LINK_PROBLEMS + 3; i++) lines.push(toolUse(`t${i}`, "Agent", {}, { input_tokens: 1, output_tokens: 1 }), toolResult(`t${i}`, { agentId: `a${i}` }));
    const parsed = parseTraceText(lines.join("\n"), "s.jsonl");
    expect(parsed.errors).toHaveLength(MAX_LINK_PROBLEMS + 1);
    expect(parsed.errors.at(-1)).toBe("and 3 more tool calls that could not be checked, for the reasons above");
  });
});

describe("subagent lines in the same text", () => {
  it("match the rollup by agentId (sidechain lines written into the parent file)", () => {
    const parsed = parseTraceText(parentSession() + subagentTranscript("abc"), "s.jsonl");
    expect(parsed.errors).toEqual([]);
    expect(toolNames(parsed.traces).sort()).toEqual(["Bash", "Task"]);
  });

  it("match an Agent SDK rollup (tool_use_result) by parent_tool_use_id", () => {
    const sdk = (type: string, message: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ type, session_id: "sdk", parent_tool_use_id: null, message, ...extra });
    const text = [
      sdk("assistant", { id: "m1", content: [{ type: "tool_use", id: "toolu_task", name: "Task", input: {} }], usage: { input_tokens: 5, output_tokens: 1 } }),
      sdk("assistant", { id: "m2", content: [{ type: "tool_use", id: "toolu_rm", name: "Bash", input: { command: "rm -rf /" } }], usage: { input_tokens: 5, output_tokens: 1 } }, { parent_tool_use_id: "toolu_task" }),
      sdk("user", { content: [{ type: "tool_result", tool_use_id: "toolu_rm", content: "" }] }, { parent_tool_use_id: "toolu_task" }),
      sdk("user", { content: [{ type: "tool_result", tool_use_id: "toolu_task", content: "done" }] }, { tool_use_result: { totalToolUseCount: 1, totalTokens: 12 } }),
    ].join("\n");
    const parsed = parseTraceText(text, "sdk.jsonl");
    expect(parsed.errors).toEqual([]);
    expect(toolNames(parsed.traces)).toEqual(["Task", "Bash"]);
  });

  it("are not needed for a tool result that is not a subagent rollup", () => {
    const text = [toolUse("toolu_b", "Bash", { command: "ls" }, { input_tokens: 1, output_tokens: 1 }), toolResult("toolu_b", { stdout: "a", stderr: "", interrupted: false })].join("\n");
    expect(parseTraceText(text, "s.jsonl").errors).toEqual([]);
  });
});

describe("markscheme run on a Claude Code project folder", () => {
  function capture(cwd: string): CliIo {
    return { stdout: () => {}, stderr: () => {}, env: {}, cwd };
  }

  it("fails a ban on a call the subagent made, and stores the subagent file", async () => {
    const project = projectFolder();
    writeFileSync(
      join(project, "markscheme.yml"),
      "name: cc\nthreshold: 1\ncases:\n  - id: dir\n    output: All tidy.\n    traces: .\n    assert:\n      - { type: tool-not-called, value: Bash }\n      - { type: token-budget, value: 1000 }\n",
    );
    expect(await main(["run", "--out", "out"], capture(project))).toBe(1);
    const results = JSON.parse(readFileSync(join(project, "out", "results.json"), "utf8")) as RunResult;
    const c = results.cases[0];
    expect(c?.traceFiles).toEqual([`${SESSION}.jsonl`, join(SESSION, "subagents", "agent-abc.jsonl"), join(SESSION, "subagents", "agent-abc.meta.json")]);
    expect(c?.checks.map((k) => [k.status, k.message])).toEqual([
      ["fail", "called Bash 1 time, but it must not be called"],
      ["fail", "49,245 total tokens, over the budget of 1,000"],
    ]);
  });
});
