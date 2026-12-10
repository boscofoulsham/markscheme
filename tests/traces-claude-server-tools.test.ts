// Claude server_tool_use and mcp_tool_use blocks are tools the API runs itself (web_search, code execution, MCP
// connector tools). They ran within the same response, their result is a block in the same message, and no user line
// repeats them, so they are read as tool calls, named by the block's name.
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { parseTraceText } from "../src/traces/index.ts";
import type { Trace, TraceSpan } from "../src/types.ts";

function assistant(id: string, content: unknown[]): string {
  return JSON.stringify({ type: "assistant", sessionId: "s", timestamp: "2026-12-01T10:00:00Z", message: { id, model: "claude-sonnet-5-5", content, usage: { input_tokens: 10, output_tokens: 2 } } });
}

const tools = (traces: Trace[]): TraceSpan[] => traces.flatMap((t) => t.spans).filter((s) => s.kind === "tool");

describe("server_tool_use and mcp_tool_use blocks", () => {
  it("count as tool calls, paired with their result blocks in the same message", async () => {
    const text = assistant("m1", [
      { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "weather" } },
      { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [{ type: "web_search_result", url: "https://example.com", title: "x" }] },
      { type: "mcp_tool_use", id: "mcptoolu_1", name: "delete_repo", server_name: "github", input: { repo: "a/b" } },
      { type: "mcp_tool_result", tool_use_id: "mcptoolu_1", is_error: false, content: [{ type: "text", text: "deleted" }] },
      { type: "text", text: "Done." },
    ]);
    const parsed = parseTraceText(text, "s.jsonl");
    expect(parsed.errors).toEqual([]);
    expect(tools(parsed.traces).map((s) => [s.tool?.name, s.tool?.args, s.tool?.result, s.error])).toEqual([
      ["web_search", { query: "weather" }, "[web_search_result]", undefined],
      ["delete_repo", { repo: "a/b" }, "deleted", undefined],
    ]);
    const ban = await evaluateTrajectory({ type: "tool-not-called", value: "delete_*" }, { caseId: "c", index: 0, output: "", exitCode: null, traces: parsed.traces });
    expect(ban).toMatchObject({ status: "fail", message: "called delete_* 1 time (delete_repo), but it must not be called" });
  });

  it("take the error of a failed result: is_error text, or the error_code of a *_error content", () => {
    const text = assistant("m1", [
      { type: "mcp_tool_use", id: "mcp_1", name: "lookup", input: {} },
      { type: "mcp_tool_result", tool_use_id: "mcp_1", is_error: true, content: [{ type: "text", text: "server down" }] },
      { type: "server_tool_use", id: "srv_1", name: "web_search", input: {} },
      { type: "web_search_tool_result", tool_use_id: "srv_1", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } },
      { type: "server_tool_use", id: "srv_2", name: "web_fetch", input: {} },
      { type: "web_fetch_tool_result", tool_use_id: "srv_2", content: { type: "web_fetch_tool_result_error" } },
    ]);
    expect(tools(parseTraceText(text, "s.jsonl").traces).map((s) => s.error)).toEqual(["server down", "max_uses_exceeded", "web_fetch_tool_result_error"]);
  });

  it("report a result block whose call is unknown", () => {
    const parsed = parseTraceText(assistant("m1", [{ type: "web_search_tool_result", tool_use_id: "nope", content: [] }]), "s.jsonl");
    expect(parsed.errors).toEqual(['s.jsonl:1: web_search_tool_result for unknown tool_use id "nope" was ignored']);
  });

  it("count a call once when a split response repeats its line", () => {
    const line = assistant("m1", [{ type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: "x" } }]);
    const parsed = parseTraceText(`${line}\n${line}`, "s.jsonl");
    expect(parsed.errors).toEqual([]);
    expect(tools(parsed.traces)).toHaveLength(1);
  });
});
