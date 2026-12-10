// A continued Claude Code session: <project>/<S2>.jsonl starts with a compact_boundary line and other lines copied from
// the earlier session S1, which keep S1's sessionId, then S2's own lines. The copied lines are S1's work, so they are
// not counted (with a note), and a `traces:` folder for S2 is not refused as holding two sessions. Lines of another
// session anywhere else still count as a second session, so a folder that would merge sessions is still refused.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { CopiedPrefix } from "../src/traces/claude-code.ts";
import { loadTraces, parseTraceText, type LoadedTraces } from "../src/traces/index.ts";
import type { AssertionType } from "../src/types.ts";

const boundary = (session: string) => JSON.stringify({ type: "system", subtype: "compact_boundary", sessionId: session, uuid: `b-${session}`, timestamp: "2026-12-01T10:00:00Z" });
const summary = (session: string) => JSON.stringify({ type: "user", sessionId: session, isCompactSummary: true, message: { role: "user", content: "summary of earlier work" }, timestamp: "2026-12-01T10:00:01Z" });
const toolUse = (session: string | undefined, id: string, name: string) =>
  JSON.stringify({ type: "assistant", ...(session === undefined ? {} : { sessionId: session }), timestamp: "2026-12-01T10:00:02Z", message: { id: `m_${id}`, model: "claude-sonnet-5-5", content: [{ type: "tool_use", id, name, input: {} }], usage: { input_tokens: 10, output_tokens: 5 } } });
const toolResult = (session: string, id: string) => JSON.stringify({ type: "user", sessionId: session, timestamp: "2026-12-01T10:00:03Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });

/** S2's transcript: S1's copied prefix (with a Bash call S1 made), then S2's own Read call. */
const CONTINUED = [boundary("S1"), summary("S1"), toolUse("S1", "t0", "Bash"), toolResult("S1", "t0"), toolUse("S2", "t1", "Read"), toolResult("S2", "t1")].join("\n");

const NOTE = 'proj/S2.jsonl: the first 4 transcript lines (a compact_boundary line and what follows it) carry session "S1", not "S2" that the file is named after, so they were read as copied from the earlier session (Claude Code copies them when it continues a session) and not counted';

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ms-continued-"));
  mkdirSync(join(dir, "proj", "S2", "tool-results"), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, "proj", name), `${text}\n`);
  return dir;
}

function check(loaded: LoadedTraces, type: AssertionType, value: unknown) {
  return evaluateTrajectory({ type, value }, { caseId: "c", index: 0, output: "", exitCode: 0, traces: loaded.traces, traceErrors: loaded.errors, traceNotes: loaded.notes });
}

describe("a continued Claude Code session", () => {
  it("reads the session folder (the reviewer's layout) without refusing it, and leaves the copied lines out", async () => {
    const loaded = await loadTraces(["proj/S2"], project({ "S2.jsonl": CONTINUED }));
    expect(loaded.errors).toEqual([]);
    expect(loaded.notes).toEqual([NOTE]);
    expect(loaded.traces.map((t) => t.id)).toEqual(["S2"]);
    expect((await check(loaded, "tool-called", "Read")).status).toBe("pass");
    expect((await check(loaded, "tool-not-called", "Bash")).status).toBe("pass");
    expect(await check(loaded, "step-budget", { llm_calls: 1, tool_calls: 1 })).toMatchObject({ status: "pass", details: { llm_calls: 1, tool_calls: 1 } });
  });

  it("leaves the copied lines out when traces: names the file", async () => {
    const loaded = await loadTraces(["proj/S2.jsonl"], project({ "S2.jsonl": CONTINUED }));
    expect(loaded.notes).toEqual([NOTE]);
    expect((await check(loaded, "tool-called", "Bash")).status).toBe("fail");
  });

  it("still refuses a folder that holds the earlier session's own file too", async () => {
    const loaded = await loadTraces(["proj"], project({ "S1.jsonl": [toolUse("S1", "t0", "Bash"), toolResult("S1", "t0")].join("\n"), "S2.jsonl": CONTINUED }));
    expect(loaded.traces).toEqual([]);
    expect(loaded.errors[0]).toMatch(/^proj: holds 2 Claude Code sessions \(proj\/S1\.jsonl, proj\/S2\.jsonl\)/);
  });

  it("still counts another session's lines that come after the file's own lines, so the folder is refused", async () => {
    const mixed = [toolUse("S2", "t1", "Read"), toolResult("S2", "t1"), boundary("S1"), toolUse("S1", "t0", "Bash")].join("\n");
    const loaded = await loadTraces(["proj/S2"], project({ "S2.jsonl": mixed }));
    expect(loaded.traces).toEqual([]);
    expect(loaded.errors[0]).toMatch(/^proj\/S2: holds 2 Claude Code sessions/);
  });

  it("counts another session's lines that do not start with a compact_boundary line", async () => {
    const loaded = await loadTraces(["proj/S2"], project({ "S2.jsonl": [toolUse("S1", "t0", "Bash"), toolUse("S2", "t1", "Read")].join("\n") }));
    expect(loaded.errors[0]).toMatch(/^proj\/S2: holds 2 Claude Code sessions/);
  });

  it("reads the held lines as usual when the file has no line of the session it is named after", () => {
    const r = parseTraceText([boundary("S1"), toolUse("S1", "t0", "Bash")].join("\n"), "proj/S2.jsonl");
    expect(r.notes).toBeUndefined();
    expect(r.traces[0]).toMatchObject({ id: "S1" });
    expect(r.traces[0]?.spans.map((s) => s.tool?.name ?? s.kind)).toEqual(["llm", "Bash"]);
  });

  it("ends the prefix at a third session or at an assistant line with no session id, and counts the held lines", () => {
    const third = parseTraceText([boundary("S1"), toolUse("S1", "t0", "Bash"), toolUse("S3", "t3", "Edit"), toolUse("S2", "t1", "Read")].join("\n"), "proj/S2.jsonl");
    expect(third.notes).toBeUndefined();
    expect(third.traces.map((t) => t.id).sort()).toEqual(["S1", "S2", "S3"]);
    const bare = parseTraceText([boundary("S1"), toolUse("S1", "t0", "Bash"), toolUse(undefined, "t3", "Edit"), toolUse("S2", "t1", "Read")].join("\n"), "proj/S2.jsonl");
    expect(bare.notes).toBeUndefined();
    expect(bare.traces.flatMap((t) => t.spans).filter((s) => s.kind === "tool").map((s) => s.tool?.name)).toEqual(["Bash", "Edit", "Read"]);
  });

  it("applies only to a file named <session>.jsonl", () => {
    for (const file of ["proj/S2.json", "proj/trace.jsonl", undefined]) {
      const r = parseTraceText(CONTINUED, file);
      expect(r.notes, String(file)).toBeUndefined();
      expect(r.traces.flatMap((t) => t.spans).filter((s) => s.kind === "tool").length, String(file)).toBe(2);
    }
  });
});

describe("CopiedPrefix", () => {
  const record = (text: string) => JSON.parse(text) as Record<string, unknown>;

  it("passes lines through at once when the file is not named after a session", () => {
    const prefix = new CopiedPrefix(undefined);
    expect(prefix.take("f:1", record(boundary("S1")))).toHaveLength(1);
    expect(prefix.finish()).toEqual([]);
    expect(prefix.note("f")).toBeUndefined();
  });

  it("lets lines with no session id that are not assistant or user lines through without ending the prefix", () => {
    const prefix = new CopiedPrefix("S2");
    expect(prefix.take("f:1", { type: "summary", summary: "x", leafUuid: "u" })).toHaveLength(1);
    expect(prefix.take("f:2", record(boundary("S1")))).toEqual([]);
    expect(prefix.take("f:3", { type: "summary", summary: "y" })).toHaveLength(1);
    expect(prefix.take("f:4", record(summary("S1")))).toEqual([]);
    expect(prefix.take("f:5", record(toolUse("S2", "t1", "Read")))).toEqual([{ at: "f:5", line: record(toolUse("S2", "t1", "Read")) }]);
    expect(prefix.note("f")).toContain("the first 2 transcript lines");
    expect(prefix.take("f:6", record(toolUse("S1", "t0", "Bash")))).toHaveLength(1);
  });

  it("gives back every held line, in order, when the file ends", () => {
    const prefix = new CopiedPrefix("S2");
    prefix.take("f:1", record(boundary("S1")));
    prefix.take("f:2", record(summary("S1")));
    expect(prefix.finish().map((l) => l.at)).toEqual(["f:1", "f:2"]);
    expect(prefix.finish()).toEqual([]);
    expect(prefix.note("f")).toBeUndefined();
  });

  it("names one copied line in the singular", () => {
    const prefix = new CopiedPrefix("S2");
    prefix.take("f:1", record(boundary("S1")));
    prefix.take("f:2", record(toolUse("S2", "t1", "Read")));
    expect(prefix.note("f")).toContain("the first 1 transcript line (a compact_boundary line");
  });
});
