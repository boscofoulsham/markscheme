import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readTranscript } from "../src/hook/apps.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ms-transcript-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const user = (content: unknown, extra: object = {}) => ({ type: "user", message: { content }, ...extra });
const agent = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const tool = (size: number) => user([{ type: "tool_result", tool_use_id: "x", content: "é".repeat(size) }]);
function read(...entries: object[]) {
  const path = join(root, "t.jsonl");
  writeFileSync(path, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return readTranscript(path);
}

describe("the person's request in a Claude Code transcript", () => {
  it("is found however long the turn after it is", () => {
    const long = Array.from({ length: 40 }, (_, i) => tool(20_000 + i * 997));
    expect(read(user("make slug"), agent("Done."), user("Now strip punctuation, “all” of it"), ...long, tool(700_000), agent("x"))).toMatchObject({ prompt: "Now strip punctuation, “all” of it", finalMessage: "x" });
  });

  it("may start with a tag of its own", () => {
    expect(read(user("old"), user("<Button> ignores its onClick prop, fix it")).prompt).toBe("<Button> ignores its onClick prop, fix it");
  });

  it("comes after what the app puts in front of it", () => {
    expect(read(user("old"), user([{ type: "text", text: "<ide_opened_file>The user opened a.js</ide_opened_file>" }, { type: "text", text: "fix it" }])).prompt).toBe("fix it");
    expect(read(user("old"), user("<command-message>fix</command-message>\n<command-name>/fix</command-name>\n<command-args>the parser</command-args>")).prompt).toBe("/fix the parser");
  });

  it("is not a notice, a hook's reason or the summary of a compacted conversation", () => {
    const notices = ["<task-notification>\n<task-id>b1</task-id>\n</task-notification>", "<system-reminder>x</system-reminder>", "Stop hook feedback:\n[markscheme] no", "[Request interrupted by user]"];
    const summary = user("This session is being continued from a previous conversation.", { isCompactSummary: true });
    expect(read(user("first"), user("second"), { type: "system", subtype: "compact_boundary" }, summary, ...notices.map((n) => user(n)), agent("x")).prompt).toBe("second");
    expect(read(summary, agent("x"))).toEqual({ finalMessage: "x" });
  });

  it("includes what the person added while the agent was at work", () => {
    const queued = (kind: string, prompt: string) => ({ type: "attachment", uuid: "q", attachment: { type: "queued_command", prompt, origin: { kind } } });
    expect(read(user("fix a", { uuid: "p" }), agent("..."), queued("human", "and b too"), queued("peer", "not me"), agent("x"))).toMatchObject({ prompt: "fix a\n\nThe person added: and b too", promptId: "q" });
  });
});
