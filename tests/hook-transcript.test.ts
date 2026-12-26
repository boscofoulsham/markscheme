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
const agent = (text: string, stop_reason?: string) => ({ type: "assistant", message: { content: [{ type: "text", text }], stop_reason } });
const tool = (size: number) => user([{ type: "tool_result", tool_use_id: "x", content: "é".repeat(size) }]);
function read(entries: object[], seen?: string) {
  const path = join(root, "t.jsonl");
  writeFileSync(path, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return readTranscript(path, seen);
}
const texts = (entries: object[], seen?: string) => read(entries, seen).messages.map((m) => m.text);

describe("the person's messages in a Claude Code transcript", () => {
  it("are all those after the last one read, however long the turn after them", () => {
    const long = Array.from({ length: 40 }, (_, i) => tool(20_000 + i * 997));
    const log = [user("make slug", { uuid: "a" }), agent("Done."), user("Now strip punctuation, “all” of it", { uuid: "b" }), user([{ type: "text", text: "[Request interrupted by user]" }]), user("and digits", { uuid: "c" }), ...long, tool(700_000), agent("x")];
    expect(read(log, "a")).toEqual({ messages: [{ id: "b", text: "Now strip punctuation, “all” of it" }, { id: "c", text: "and digits" }], reached: true, finalMessage: "x" });
    expect(read(log, "c")).toEqual({ messages: [], reached: true, finalMessage: "x" });
  });

  it("go back to the last turn that ended, in a session met half way", () => {
    expect(texts([user("one"), agent("Done.", "end_turn"), user("two"), agent("On it.", "tool_use"), user("three"), agent("x", "end_turn")])).toEqual(["two", "three"]);
    expect(texts([user("one"), agent("Done.", "end_turn"), user("two"), agent("x", "end_turn")], "not there")).toEqual(["two"]);
  });

  it("may start with a tag of their own", () => {
    expect(texts([user("<Button> ignores its onClick prop, fix it")])).toEqual(["<Button> ignores its onClick prop, fix it"]);
  });

  it("come after what the app puts in front of them", () => {
    expect(texts([user([{ type: "text", text: "<ide_opened_file>The user opened a.js</ide_opened_file>" }, { type: "text", text: "fix it" }])])).toEqual(["fix it"]);
    expect(texts([user("<command-message>fix</command-message>\n<command-name>/fix</command-name>\n<command-args>the parser</command-args>")])).toEqual(["/fix the parser"]);
  });

  it("do not include a command that the app answers itself", () => {
    expect(texts([user("fix it"), user("<command-name>/model</command-name>\n<command-args>opus</command-args>"), user("<local-command-stdout>Set model to opus</local-command-stdout>"), agent("x")])).toEqual(["fix it"]);
  });

  it("are not notices, a hook's reason or the summary of a compacted conversation", () => {
    const notices = ["<task-notification>\n<task-id>b1</task-id>\n</task-notification>", "<system-reminder>x</system-reminder>", "Stop hook feedback:\n[markscheme] no", "[Request interrupted by user for tool use]"];
    const summary = user("This session is being continued from a previous conversation.", { isCompactSummary: true });
    expect(texts([user("second"), { type: "system", subtype: "compact_boundary" }, summary, ...notices.map((n) => user(n)), agent("x")])).toEqual(["second"]);
    expect(read([summary, agent("x")])).toEqual({ messages: [], reached: false, finalMessage: "x" });
  });

  it("include what was typed while the agent was at work, in a terminal and through the SDK", () => {
    const queued = (prompt: string, extra: object) => ({ type: "attachment", uuid: prompt, attachment: { type: "queued_command", prompt, ...extra } });
    expect(texts([
      user("fix a"),
      queued("and b too", { commandMode: "prompt", origin: { kind: "human" } }),
      queued("and c", { commandMode: "prompt" }),
      queued("not me", { commandMode: "prompt", origin: { kind: "peer" } }),
      queued("nor me", { origin: { kind: "unclassified" }, isMeta: true }),
      queued("<task-notification>x</task-notification>", { commandMode: "task-notification" }),
      agent("x"),
    ])).toEqual(["fix a", "and b too", "and c"]);
  });

  it("do not include one the person went back and wrote again", () => {
    const at = (text: string, uuid: string, parentUuid: string | null) => user(text, { uuid, parentUuid });
    expect(texts([at("one", "a", null), at("add low()", "b", "p"), at("and high()", "c", "b"), at("add lower()", "d", "p"), agent("x")])).toEqual(["one", "add lower()"]);
  });
});
