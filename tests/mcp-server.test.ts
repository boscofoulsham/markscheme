// Fakes and protocol messages are loosely typed on purpose.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { serve } from "../src/mcp/server.ts";
import { ToolTable, type McpTool } from "../src/mcp/tools.ts";
import { runServer } from "../src/mcp/index.ts";

type Msg = Record<string, any>;

function start(tools: McpTool[] = [], extra: { maxMessageBytes?: number; progressMs?: number; graceMs?: number } = {}) {
  const input = new PassThrough();
  const out: Msg[] = [];
  const raw: string[] = [];
  const table = new ToolTable();
  for (const t of tools) table.register(t);
  const done = serve({
    input,
    send: (line) => {
      raw.push(line);
      out.push(JSON.parse(line) as Msg);
    },
    log: () => {},
    tools: table,
    env: {},
    cwd: "/",
    version: "9.9.9",
    ...extra,
  });
  const send = (m: unknown) => input.write(`${typeof m === "string" ? m : JSON.stringify(m)}\n`);
  const req = (id: number, method: string, params?: unknown) => send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
  const reply = async (id: number | null) => {
    for (let i = 0; i < 400; i++) {
      const found = out.find((m) => m.id === id);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`no reply to ${id}`);
  };
  return { input, out, raw, send, req, reply, done };
}

const tool = (name: string, call: McpTool["call"]): McpTool => ({ name, description: "d", inputSchema: { type: "object", properties: {} }, call });
const echo = tool("echo", async (args) => ({ text: "hi", structured: { args } }));

describe("mcp server", () => {
  it("negotiates the protocol version", async () => {
    const s = start();
    s.req(1, "initialize", { protocolVersion: "2024-11-05", clientInfo: { name: "x" } });
    s.req(2, "initialize", { protocolVersion: "1999-01-01" });
    expect((await s.reply(1)).result.protocolVersion).toBe("2024-11-05");
    expect((await s.reply(2)).result.protocolVersion).toBe("2025-11-25");
    expect((await s.reply(1)).result.serverInfo).toEqual({ name: "markscheme", version: "9.9.9" });
  });

  it("lists and calls tools, with text and structured content", async () => {
    const s = start([echo]);
    s.req(1, "tools/list");
    s.req(2, "tools/call", { name: "echo", arguments: { a: 1 } });
    expect((await s.reply(1)).result.tools.map((t: Msg) => t.name)).toEqual(["echo"]);
    expect((await s.reply(2)).result).toEqual({ content: [{ type: "text", text: "hi" }], structuredContent: { args: { a: 1 } }, isError: false });
    expect(s.raw.every((l) => l.endsWith("\n") && !l.slice(0, -1).includes("\n"))).toBe(true);
  });

  it("answers ping, ignores notifications, and reports protocol errors", async () => {
    const s = start([echo]);
    s.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    s.req(1, "ping");
    s.req(2, "nope");
    s.req(3, "tools/call", { name: "missing" });
    s.send("{not json");
    expect((await s.reply(1)).result).toEqual({});
    expect((await s.reply(2)).error.code).toBe(-32601);
    expect((await s.reply(3)).error.code).toBe(-32602);
    expect((await s.reply(null)).error.code).toBe(-32700);
    expect(s.out).toHaveLength(4);
  });

  it("turns a thrown error into an error result", async () => {
    const s = start([tool("boom", async () => Promise.reject(new Error("broke")))]);
    s.req(1, "tools/call", { name: "boom" });
    const { result } = await s.reply(1);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("broke");
  });

  it("rejects an oversized message and carries on", async () => {
    const s = start([], { maxMessageBytes: 100 });
    s.input.write("x".repeat(80));
    s.input.write("x".repeat(80));
    s.input.write("xx\n");
    s.req(1, "ping");
    expect((await s.reply(null)).error.code).toBe(-32600);
    expect((await s.reply(1)).result).toEqual({});
    expect(s.out).toHaveLength(2);
  });

  it("sends progress only with a token, and no answer for a cancelled call", async () => {
    let aborted = false;
    const slow = tool("slow", (_a, ctx) =>
      new Promise((resolve) =>
        ctx.signal.addEventListener("abort", () => {
          aborted = true;
          resolve({ text: "late" });
        }),
      ),
    );
    const s = start([slow], { progressMs: 5 });
    s.req(1, "tools/call", { name: "slow", _meta: { progressToken: "p" } });
    await new Promise((r) => setTimeout(r, 40));
    s.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
    s.req(2, "ping");
    await s.reply(2);
    expect(aborted).toBe(true);
    const progress = s.out.filter((m) => m.method === "notifications/progress");
    expect(progress.length).toBeGreaterThan(1);
    expect(progress[0]!.params).toMatchObject({ progressToken: "p", progress: 1 });
    expect(progress[1]!.params.progress).toBe(2);
    expect(s.out.some((m) => m.id === 1)).toBe(false);
  });

  it("finishes running calls after the input closes, and aborts ones that do not end", async () => {
    let aborted = false;
    const quick = tool("quick", () => new Promise((r) => setTimeout(() => r({ text: "ok" }), 20)));
    const stuck = tool("stuck", (_a, ctx) =>
      new Promise((r) =>
        ctx.signal.addEventListener("abort", () => {
          aborted = true;
          r({ text: "stopped" });
        }),
      ),
    );
    const s = start([quick, stuck], { graceMs: 80 });
    s.req(1, "tools/call", { name: "quick" });
    s.req(2, "tools/call", { name: "stuck" });
    s.input.end();
    await s.done;
    expect(s.out.find((m) => m.id === 1)).toBeDefined();
    expect(aborted).toBe(true);
  });

  it("keeps stray prints off stdout while serving", async () => {
    const realOut = process.stdout.write;
    const realErr = process.stderr.write;
    const out: string[] = [];
    const err: string[] = [];
    process.stdout.write = ((t: string) => (out.push(t), true)) as typeof realOut;
    process.stderr.write = ((t: string) => (err.push(t), true)) as typeof realErr;
    try {
      const noisy = tool("noisy", async () => {
        process.stdout.write("stray\n");
        return { text: "ok" };
      });
      const table = new ToolTable();
      table.register(noisy);
      const input = new PassThrough();
      const io = { stdout: (t: string) => void process.stdout.write(t), stderr: () => {}, env: {}, cwd: "/" };
      const done = runServer(io, table, input);
      input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "noisy" } })}\n`);
      await done;
    } finally {
      process.stdout.write = realOut;
      process.stderr.write = realErr;
    }
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!).id).toBe(1);
    expect(err).toContain("stray\n");
  });
});
