// A Model Context Protocol server over stdio on Node alone: JSON-RPC 2.0, one message per line.
// Limits: tools only (no resources, prompts, sampling or logging), one client per process, and JSON-RPC
// batches are refused (the 2025-06-18 protocol dropped them and no app we target sends them).

import type { Readable } from "node:stream";
import type { ToolContext, ToolOutput, ToolTable } from "./tools.ts";

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
/** Far above any real handback; the cap stops one bad message from filling memory. */
export const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
const MAX_IN_FLIGHT = 32;
const MAX_TEXT_CHARS = 60_000;

export interface ServeOptions {
  input: Readable;
  /** Writes one protocol line (the newline is included). Nothing else may share the stream. */
  send: (line: string) => void;
  log: (text: string) => void;
  tools: ToolTable;
  env: Record<string, string | undefined>;
  cwd: string;
  version: string;
  /** Aborting it shuts the server down. */
  signal?: AbortSignal;
  maxMessageBytes?: number;
  progressMs?: number;
  /** How long calls still running get to finish once the client has closed stdin. */
  graceMs?: number;
}

type Id = string | number;
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is Id => typeof v === "string" || typeof v === "number";

export function serve(options: ServeOptions): Promise<void> {
  const max = options.maxMessageBytes ?? MAX_MESSAGE_BYTES;
  const inFlight = new Map<Id, { abort: AbortController; done: Promise<void> }>();
  const shutdown = new AbortController();
  let client: string | undefined;

  const write = (message: Obj): void => options.send(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const reply = (id: Id, result: Obj): void => write({ id, result });
  const fail = (id: Id | null, code: number, message: string): void => write({ id, error: { code, message } });

  async function callTool(id: Id, params: Obj, abort: AbortController): Promise<void> {
    const tool = typeof params.name === "string" ? options.tools.get(params.name) : undefined;
    if (!tool) return fail(id, -32602, `unknown tool: ${String(params.name).slice(0, 200)}`);
    const args = params.arguments ?? {};
    if (!isObj(args)) return fail(id, -32602, "arguments must be an object");

    const meta = isObj(params._meta) ? params._meta : {};
    const token = isId(meta.progressToken) ? meta.progressToken : undefined;
    let ticks = 0;
    let over = false;
    const started = Date.now();
    const progress = (message: string): void => {
      if (token === undefined || over || abort.signal.aborted) return;
      write({ method: "notifications/progress", params: { progressToken: token, progress: ++ticks, message } });
    };
    const timer = setInterval(() => progress(`${tool.name} still running, ${Math.round((Date.now() - started) / 1000)}s`), options.progressMs ?? 5_000);
    const ctx: ToolContext = { env: options.env, cwd: options.cwd, signal: abort.signal, progress, ...(client ? { client } : {}) };

    let output: ToolOutput;
    try {
      output = await tool.call(args, ctx);
    } catch (err) {
      // A tool that failed is a result the model can read and act on, not a protocol error.
      output = { isError: true, text: `${tool.name} failed: ${(err as Error)?.message ?? String(err)}` };
    } finally {
      over = true;
      clearInterval(timer);
    }
    // The client has stopped waiting for a cancelled call, and the protocol says to send nothing.
    if (abort.signal.aborted && !shutdown.signal.aborted) return;
    const text = output.text.length > MAX_TEXT_CHARS ? `${output.text.slice(0, MAX_TEXT_CHARS)}\n[cut short]` : output.text;
    reply(id, {
      content: [{ type: "text", text }],
      ...(output.structured ? { structuredContent: output.structured } : {}),
      isError: output.isError === true,
    });
  }

  function handle(message: unknown): void {
    if (!isObj(message)) return fail(null, -32600, Array.isArray(message) ? "batches are not supported" : "not a JSON-RPC message");
    const { method, id } = message;
    // An answer to a request: this server sends none, so there is nothing to match it with.
    if (method === undefined && ("result" in message || "error" in message)) return;
    if (typeof method !== "string" || message.jsonrpc !== "2.0") return fail(isId(id) ? id : null, -32600, "not a JSON-RPC 2.0 request");
    const params = isObj(message.params) ? message.params : {};

    if (id === undefined) {
      if (method === "notifications/cancelled" && isId(params.requestId)) inFlight.get(params.requestId)?.abort.abort();
      return;
    }
    if (!isId(id)) return fail(null, -32600, "id must be a string or a number");

    switch (method) {
      case "initialize": {
        const info = isObj(params.clientInfo) ? params.clientInfo : {};
        client = typeof info.name === "string" ? info.name.slice(0, 200) : undefined;
        const asked = params.protocolVersion;
        const protocolVersion = PROTOCOL_VERSIONS.find((v) => v === asked) ?? PROTOCOL_VERSIONS[0];
        return reply(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "markscheme", version: options.version },
          instructions:
            "Before you tell anyone a piece of work is done, call verify_done with the task and each claim you are about to make. " +
            "An independent checker proves or refutes every claim by running commands.",
        });
      }
      case "ping":
        return reply(id, {});
      case "tools/list":
        return reply(id, {
          tools: options.tools.list().map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
            ...(t.annotations ? { annotations: t.annotations } : {}),
          })),
        });
      case "tools/call": {
        if (inFlight.has(id)) return fail(id, -32600, "that id is already in use");
        if (inFlight.size >= MAX_IN_FLIGHT) return fail(id, -32000, "too many calls at once");
        const abort = new AbortController();
        const done = callTool(id, params, abort)
          .catch((err: unknown) => {
            options.log(`markscheme mcp: ${(err as Error)?.message ?? String(err)}\n`);
            fail(id, -32603, "internal error");
          })
          .finally(() => inFlight.delete(id));
        inFlight.set(id, { abort, done });
        return;
      }
      default:
        return fail(id, -32601, `unknown method: ${method.slice(0, 200)}`);
    }
  }

  function line(bytes: Buffer): void {
    const text = bytes.toString("utf8").trim();
    if (!text) return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return fail(null, -32700, "could not parse that line as JSON");
    }
    handle(message);
  }

  return new Promise<void>((resolve) => {
    let parts: Buffer[] = [];
    let size = 0;
    // True while the rest of an oversized line is being thrown away.
    let dropping = false;
    let closed = false;

    const onData = (data: Buffer | string): void => {
      let chunk = typeof data === "string" ? Buffer.from(data) : data;
      for (;;) {
        const end = chunk.indexOf(10);
        const piece = end === -1 ? chunk : chunk.subarray(0, end);
        if (!dropping) {
          size += piece.length;
          if (size > max) {
            dropping = true;
            parts = [];
            fail(null, -32600, `message is larger than ${max} bytes`);
          } else parts.push(piece);
        }
        if (end === -1) return;
        if (!dropping) line(Buffer.concat(parts));
        parts = [];
        size = 0;
        dropping = false;
        chunk = chunk.subarray(end + 1);
      }
    };

    const close = async (graceMs: number): Promise<void> => {
      if (closed) return;
      closed = true;
      options.input.off("data", onData);
      options.input.pause();
      const running = [...inFlight.values()];
      const all = Promise.all(running.map((r) => r.done));
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([all, new Promise<void>((r) => (timer = setTimeout(r, graceMs)))]);
      clearTimeout(timer);
      // Aborting is what makes checker processes die with the server instead of running on unwatched.
      shutdown.abort();
      for (const r of inFlight.values()) r.abort.abort();
      await Promise.race([all, new Promise<void>((r) => (timer = setTimeout(r, 1_000)))]);
      clearTimeout(timer);
      resolve();
    };

    options.input.on("data", onData);
    options.input.once("end", () => {
      // A last message without a newline still counts.
      if (!dropping && size > 0) line(Buffer.concat(parts));
      void close(options.graceMs ?? 2_000);
    });
    options.input.once("error", () => void close(0));
    options.signal?.addEventListener("abort", () => void close(0), { once: true });
  });
}
