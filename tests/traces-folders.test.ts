// Which files a trace folder gives. A folder named in `traces:` and the folder an agent writes its traces to are both
// read with every subfolder, up to MAX_TRACE_FOLDER_DEPTH levels down, except Claude Code's data folders (see also
// tests/traces-subagents.test.ts). Every load reads at most MAX_TRACE_FILES files; the rest are reported.
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { loadTraces, MAX_TRACE_FILES, MAX_TRACE_FOLDER_DEPTH } from "../src/traces/index.ts";
import type { CliIo, RunResult } from "../src/types.ts";

const span = (traceId: string, spanId: string, tool?: string) =>
  `${JSON.stringify({ trace_id: traceId, span_id: spanId, name: tool ? `execute_tool ${tool}` : "chat", attributes: { "gen_ai.operation.name": tool ? "execute_tool" : "chat", ...(tool ? { "gen_ai.tool.name": tool } : {}) } })}\n`;

const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

describe("a folder read with every subfolder", () => {
  it("reads trace files at every level, each folder's files before its subfolders, in name order", async () => {
    const dir = tmp("ms-tree-");
    mkdirSync(join(dir, "b", "deeper"), { recursive: true });
    mkdirSync(join(dir, "a"));
    writeFileSync(join(dir, "top.jsonl"), span("t", "1"));
    writeFileSync(join(dir, "a", "x.ndjson"), span("t", "2"));
    writeFileSync(join(dir, "b", "y.json"), span("t", "3"));
    writeFileSync(join(dir, "b", "deeper", "z.jsonl"), span("t", "4", "cancel_order"));
    writeFileSync(join(dir, "b", "notes.txt"), "not a trace");
    const r = await loadTraces([{ path: dir, allSubfolders: true }], dir, (_absolute, configured) => configured.slice(dir.length + 1));
    expect(r.files).toEqual(["top.jsonl", join("a", "x.ndjson"), join("b", "y.json"), join("b", "deeper", "z.jsonl")]);
    expect(r.errors).toEqual([]);
    expect(r.traces[0]?.spans.map((s) => s.tool?.name ?? s.name)).toEqual(["chat", "chat", "chat", "cancel_order"]);
  });

  it(`reports a folder more than ${MAX_TRACE_FOLDER_DEPTH} levels down and does not read it`, async () => {
    const dir = tmp("ms-deep-");
    const levels = Array.from({ length: MAX_TRACE_FOLDER_DEPTH + 1 }, (_, i) => `d${i + 1}`);
    mkdirSync(join(dir, ...levels), { recursive: true });
    writeFileSync(join(dir, ...levels.slice(0, -1), "ok.jsonl"), span("t", "1"));
    writeFileSync(join(dir, ...levels, "hidden.jsonl"), span("t", "2", "cancel_order"));
    const tree = await loadTraces([{ path: ".", allSubfolders: true }], dir);
    expect(tree.files).toEqual([join(".", ...levels.slice(0, -1), "ok.jsonl")]);
    expect(tree.errors).toEqual([`${join(".", ...levels)}: is more than ${MAX_TRACE_FOLDER_DEPTH} folders deep, so it was not read`]);
  });

  it("reports a symbolic link to a folder instead of following it", async () => {
    const dir = tmp("ms-tree-link-");
    const elsewhere = tmp("ms-tree-elsewhere-");
    writeFileSync(join(elsewhere, "a.jsonl"), span("t", "1", "cancel_order"));
    symlinkSync(elsewhere, join(dir, "linked"));
    const r = await loadTraces([{ path: ".", allSubfolders: true }], dir);
    expect(r.files).toEqual([]);
    expect(r.errors).toEqual([`${join(".", "linked")}: is a symbolic link, so it was not followed`]);
  });
});

describe(`at most ${MAX_TRACE_FILES} folders listed per load`, () => {
  it("reports the folders past the cap instead of listing them", async () => {
    const dir = tmp("ms-many-folders-");
    for (let i = 0; i < MAX_TRACE_FILES; i++) mkdirSync(join(dir, `d${String(i).padStart(4, "0")}`));
    const r = await loadTraces([{ path: ".", allSubfolders: true }], dir);
    expect(r.errors).toEqual([`d${String(MAX_TRACE_FILES - 1).padStart(4, "0")}: more than ${MAX_TRACE_FILES} folders were listed, so it was not read`]);
  });
});

describe("a folder named in traces:", () => {
  it("reads every subfolder, so a call in a nested file is seen", async () => {
    const dir = tmp("ms-plain-");
    mkdirSync(join(dir, "runs", "nested"), { recursive: true });
    writeFileSync(join(dir, "runs", "a.jsonl"), span("t", "1"));
    writeFileSync(join(dir, "runs", "nested", "b.jsonl"), span("t", "2", "cancel_order"));
    mkdirSync(join(dir, "runs", "subagents"));
    writeFileSync(join(dir, "runs", "subagents", "agent-x.jsonl"), span("t", "3"));
    const r = await loadTraces(["runs"], dir);
    expect(r.files).toEqual([join("runs", "a.jsonl"), join("runs", "nested", "b.jsonl"), join("runs", "subagents", "agent-x.jsonl")]);
    expect(r.errors).toEqual([]);
    expect(r.traces[0]?.spans.map((s) => s.tool?.name ?? s.name)).toContain("cancel_order");
  });
});

describe(`at most ${MAX_TRACE_FILES} trace files per load`, () => {
  it("reads the first ones in order and reports how many more were found", async () => {
    const dir = tmp("ms-many-");
    for (let i = 0; i < MAX_TRACE_FILES + 2; i++) writeFileSync(join(dir, `f${String(i).padStart(4, "0")}.jsonl`), span(`t${i}`, "1"));
    const r = await loadTraces(["."], dir);
    expect(r.files).toHaveLength(MAX_TRACE_FILES);
    expect(r.files.at(-1)).toBe(join(".", `f${String(MAX_TRACE_FILES - 1).padStart(4, "0")}.jsonl`));
    expect(r.errors).toEqual([`2 more trace files were found but not read, since at most ${MAX_TRACE_FILES} are read at a time`]);
  });
});

describe("the agent's trace folder in a run", () => {
  /** An agent that writes its OTel trace to a subfolder and a Claude Code subagent transcript beside it. */
  const AGENT = `
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.env.MARKSCHEME_TRACES_DIR;
mkdirSync(join(dir, "otel"), { recursive: true });
writeFileSync(join(dir, "otel", "run.jsonl"), ${JSON.stringify(span("0123456789abcdef0123456789abcdef", "0000000000000001", "lookup"))});
mkdirSync(join(dir, "projects", "p", "s1", "subagents"), { recursive: true });
const line = (o) => JSON.stringify(o) + "\\n";
writeFileSync(join(dir, "projects", "p", "s1.jsonl"),
  line({ type: "assistant", sessionId: "s1", message: { id: "m1", content: [{ type: "tool_use", id: "tu1", name: "Agent", input: {} }], usage: { input_tokens: 1, output_tokens: 1 } } }) +
  line({ type: "user", sessionId: "s1", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "ok" }] }, toolUseResult: { agentId: "z", totalToolUseCount: 1 } }));
writeFileSync(join(dir, "projects", "p", "s1", "subagents", "agent-z.jsonl"),
  line({ type: "assistant", isSidechain: true, agentId: "z", sessionId: "z1", message: { id: "m2", content: [{ type: "tool_use", id: "tu2", name: "cancel_order", input: { id: 7 } }], usage: { input_tokens: 1, output_tokens: 1 } } }));
process.stdout.write("done");
`;
  const SUITE = `name: nested
threshold: 1
run:
  command: node agent.cjs
cases:
  - id: c
    input: q
    assert:
      - { type: tool-called, value: lookup }
      - { type: tool-not-called, value: "cancel_*" }
`;

  function io(cwd: string): CliIo {
    return { stdout: () => {}, stderr: () => {}, env: {}, cwd };
  }

  it("reads every subfolder, so a call written below the top level is seen, and rejudge reads the same files", async () => {
    const dir = tmp("ms-agent-tree-");
    writeFileSync(join(dir, "agent.cjs"), AGENT);
    writeFileSync(join(dir, "markscheme.yml"), SUITE);
    expect(await main(["run", "--out", "eval"], io(dir))).toBe(1);
    const run = JSON.parse(readFileSync(join(dir, "eval", "results.json"), "utf8")) as RunResult;
    const c = run.cases[0];
    const attempt = join("eval", "traces", "c-", "1");
    expect(c?.traceFiles?.map((f) => f.replace(/c-[0-9a-f]{12}/, "c-"))).toEqual([
      join(attempt, "otel", "run.jsonl"),
      join(attempt, "projects", "p", "s1.jsonl"),
      join(attempt, "projects", "p", "s1", "subagents", "agent-z.jsonl"),
    ]);
    expect(c?.checks.map((k) => [k.status, k.message])).toEqual([
      ["pass", "called lookup 1 time (needed at least 1)"],
      ["fail", "called cancel_* 1 time (cancel_order), but it must not be called"],
    ]);
    expect(await main(["rejudge", "--config", "markscheme.yml", "--results", "eval/results.json", "--out", "judged"], io(dir))).toBe(1);
    const judged = JSON.parse(readFileSync(join(dir, "judged", "results.json"), "utf8")) as RunResult;
    expect(judged.cases[0]?.checks.map((k) => k.status)).toEqual(["pass", "fail"]);
  });
});
