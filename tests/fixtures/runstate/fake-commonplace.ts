// A local stand-in for mcp-commonplace's run state, with the contract A shapes and nothing else. It speaks MCP
// streamable HTTP (JSON or SSE replies, optional session header) and GET /api/runs[/:id]. It refuses unknown
// argument names and enum values, so a client that drifts from the contract fails its tests.
//
// Limits: no OAuth (one fixed bearer token), no server-sent notifications, no resumption. The tool argument shapes
// are markscheme's reading of contract A, which names the tools but not their arguments.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

export const RUN_FIELDS = ["id", "title", "repo", "chat_url", "agent", "parent_id", "status", "started_at", "updated_at", "needs", "result"] as const;
export const EVENT_FIELDS = ["run_id", "at", "kind", "text", "data"] as const;
export const NEEDS_FIELDS = ["question", "options", "url"] as const;
export const CHECK_DATA_FIELDS = ["claim", "verdict", "evidence", "checker"] as const;
export const STATUSES = ["queued", "running", "needs_you", "checking", "done", "failed"] as const;
export const KINDS = ["progress", "decision", "check", "handback", "error"] as const;
export const VERDICTS = ["verified", "refuted", "unproven", "skipped"] as const;
export const TOOLS = ["run_start", "run_update", "run_finish", "run_list"] as const;

type Json = Record<string, unknown>;

export interface FakeRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  rpc?: { id?: number; method: string; params?: Json };
}

export interface FakeOptions {
  token?: string;
  reply?: "json" | "sse";
  /** Issue Mcp-Session-Id and insist on it afterwards. The real server is stateless. */
  session?: boolean;
  /** Return true to take over a request (to fail, redirect or stall it). */
  intercept?: (req: FakeRequest, res: ServerResponse) => boolean;
}

export interface FakeCommonplace {
  url: string;
  requests: FakeRequest[];
  runs: Map<string, Json>;
  events: Json[];
  /** Forget every session, as a restarted server would. */
  dropSessions(): void;
  close(): Promise<void>;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function onlyKeys(value: unknown, keys: readonly string[], what: string): asserts value is Json {
  check(value !== null && typeof value === "object" && !Array.isArray(value), `${what} must be an object`);
  for (const key of Object.keys(value)) check(keys.includes(key), `${what}: unknown field ${key}`);
}

const oneOf = (value: unknown, list: readonly string[], what: string) => check(typeof value === "string" && list.includes(value), `${what} must be one of ${list.join(", ")}`);

export async function startFakeCommonplace(options: FakeOptions = {}): Promise<FakeCommonplace> {
  const requests: FakeRequest[] = [];
  const runs = new Map<string, Json>();
  const events: Json[] = [];
  const sessions = new Set<string>();

  function call(name: string, args: Json): Json {
    const now = new Date().toISOString();
    const known = (id: unknown): Json => {
      const run = runs.get(String(id));
      check(run, `run not found: ${String(id)}`);
      return run;
    };
    if (name === "run_start") {
      onlyKeys(args, ["id", "title", "agent", "repo", "chat_url", "parent_id", "status"], "run_start");
      check(typeof args.title === "string" && typeof args.agent === "string", "run_start needs title and agent");
      if (args.status !== undefined) oneOf(args.status, STATUSES, "status");
      const id = typeof args.id === "string" ? args.id : `run_${randomUUID()}`;
      const run = runs.get(id) ?? {
        id, title: args.title, repo: args.repo ?? null, chat_url: args.chat_url ?? null, agent: args.agent,
        parent_id: args.parent_id ?? null, status: args.status ?? "running", started_at: now, updated_at: now, needs: null, result: null,
      };
      runs.set(id, run);
      return run;
    }
    if (name === "run_update") {
      onlyKeys(args, ["id", "status", "needs", "event"], "run_update");
      const run = known(args.id);
      if (args.status !== undefined) {
        oneOf(args.status, STATUSES, "status");
        run.status = args.status;
      }
      if (args.needs !== undefined) {
        if (args.needs !== null) onlyKeys(args.needs, NEEDS_FIELDS, "needs");
        run.needs = args.needs;
      }
      if (args.event !== undefined) {
        const event = args.event;
        onlyKeys(event, ["kind", "text", "data"], "event");
        oneOf(event.kind, KINDS, "kind");
        check(typeof event.text === "string", "event.text must be a string");
        if (event.kind === "check") {
          onlyKeys(event.data, CHECK_DATA_FIELDS, "check data");
          for (const field of CHECK_DATA_FIELDS) check(typeof (event.data as Json)[field] === "string", `check data needs ${field}`);
          oneOf((event.data as Json).verdict, VERDICTS, "verdict");
        }
        events.push({ run_id: run.id, at: now, kind: event.kind, text: event.text, data: event.data ?? null });
      }
      run.updated_at = now;
      return run;
    }
    if (name === "run_finish") {
      onlyKeys(args, ["id", "status", "result"], "run_finish");
      const run = known(args.id);
      oneOf(args.status, ["done", "failed"], "status");
      check(typeof args.result === "string", "result must be a string");
      Object.assign(run, { status: args.status, result: args.result, needs: null, updated_at: now });
      return run;
    }
    check(name === "run_list", `unknown tool: ${name}`);
    onlyKeys(args, [], "run_list");
    return { runs: [...runs.values()] };
  }

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const seen: FakeRequest = { method: req.method ?? "", path: req.url ?? "", headers: req.headers };
      if (body !== "") seen.rpc = JSON.parse(body);
      requests.push(seen);
      if (options.intercept?.(seen, res)) return;
      const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(value));
      };
      if (options.token !== undefined && req.headers.authorization !== `Bearer ${options.token}`) return json(401, { error: "invalid_token" });
      if (req.method === "GET") {
        const id = /^\/api\/runs\/([^/]+)$/.exec(seen.path)?.[1];
        if (seen.path === "/api/runs") return json(200, { runs: [...runs.values()] });
        const run = id === undefined ? undefined : runs.get(decodeURIComponent(id));
        if (!run) return json(404, { error: "not_found" });
        return json(200, { run, events: events.filter((e) => e.run_id === run.id) });
      }
      const rpc = seen.rpc;
      if (seen.path !== "/mcp" || rpc === undefined) return json(404, { error: "not_found" });
      const accept = req.headers.accept ?? "";
      if (!accept.includes("application/json") || !accept.includes("text/event-stream")) return json(406, { error: "not_acceptable" });
      const headers: Record<string, string> = {};
      if (rpc.method === "initialize") {
        if (options.session) {
          const id = randomUUID();
          sessions.add(id);
          headers["mcp-session-id"] = id;
        }
      } else if (options.session && !sessions.has(String(req.headers["mcp-session-id"]))) {
        return json(404, { error: "session_not_found" });
      }
      if (rpc.id === undefined) {
        res.writeHead(202);
        return res.end();
      }
      let result: Json;
      if (rpc.method === "initialize") {
        result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-commonplace", version: "0" } };
      } else {
        try {
          const params = rpc.params as { name: string; arguments: Json };
          const data = call(params.name, params.arguments);
          result = { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
        } catch (error) {
          result = { isError: true, content: [{ type: "text", text: (error as Error).message }] };
        }
      }
      const reply = { jsonrpc: "2.0", id: rpc.id, result };
      if (options.reply !== "sse") return json(200, reply, headers);
      res.writeHead(200, { "content-type": "text/event-stream", ...headers });
      // A notification first and the stream left open: a client must pick its own reply and not wait for the end.
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: {} })}\n\n`);
      res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    requests,
    runs,
    events,
    dropSessions: () => sessions.clear(),
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}
