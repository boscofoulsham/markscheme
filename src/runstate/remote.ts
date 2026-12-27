// Run state in mcp-commonplace, over MCP streamable HTTP. The token goes only to the configured address: https
// (plain http for this machine only), no redirects followed, and never in an error message.
//
// Limits: one bearer token, no OAuth flow and no refresh. A call whose reply is lost is sent again, so a slow
// server can end up with a doubled event or run. The rules are those of commonplace's docs/runs.md.

import { redactText, secretValues } from "../secrets.ts";
import { HARNESS_VERSION } from "../version.ts";
import { cap, cleaner, type Cleaner } from "./clean.ts";
import type { CheckData, NewRun, Run, RunEvent, RunStatus, RunStore, RunUpdate } from "./types.ts";

export const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;
const WITHHELD = "Withheld by the server's privacy filter.";
const PROTOCOL = "2025-06-18";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

class RemoteError extends Error {
  readonly retry: boolean;
  readonly status: number | undefined;
  constructor(message: string, retry = false, status?: number) {
    super(message);
    this.name = "RunStoreError";
    this.retry = retry;
    this.status = status;
  }
}

interface Reply {
  id?: unknown;
  result?: Record<string, unknown>;
  error?: { message?: unknown };
}

/** The address, or why it cannot be used. */
export function parseRunsUrl(raw: string): URL | string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "the run server address (MARKSCHEME_RUNS_URL or runs_url) is not a URL";
  }
  if (url.username || url.password) return "the run server address (MARKSCHEME_RUNS_URL or runs_url) must not hold a login; use MARKSCHEME_RUNS_TOKEN";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) {
    return "the run server address (MARKSCHEME_RUNS_URL or runs_url) must use https (http is allowed for localhost only)";
  }
  return url;
}

/** Reads a JSON or SSE body until the reply to `id` turns up, without waiting for an open stream to end. */
async function readReply(response: Response, id: number): Promise<Reply> {
  const sse = (response.headers.get("content-type") ?? "").includes("text/event-stream");
  const reader = response.body?.getReader();
  if (!reader) throw new RemoteError("the run state server sent an empty reply");
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      bytes += value?.byteLength ?? 0;
      if (bytes > MAX_REPLY_BYTES) throw new RemoteError("the run state server's reply is too large");
      text += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (sse) {
        const blocks = text.split(/\r?\n\r?\n/);
        text = done ? "" : (blocks.pop() ?? "");
        for (const block of blocks) {
          const data = block
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, ""))
            .join("\n");
          if (data === "") continue;
          const message = JSON.parse(data) as Reply;
          if (message?.id === id) return message;
        }
      }
      if (done) break;
    }
    if (!sse) return JSON.parse(text) as Reply;
  } catch (error) {
    if (error instanceof SyntaxError) throw new RemoteError("the run state server sent a reply that is not JSON");
    throw error;
  } finally {
    reader.cancel().catch(() => {});
  }
  throw new RemoteError("the run state server closed the stream without answering", true);
}

export class CommonplaceRunStore implements RunStore {
  readonly id: string;
  private readonly url: URL | string;
  private readonly token: string | undefined;
  private readonly secrets: string[];
  private readonly clean: Cleaner;
  private readonly timeoutMs: number;
  private session: Promise<string | undefined> | undefined;
  private nextId = 1;

  constructor(url: string, env: Record<string, string | undefined>, options: { timeoutMs?: number } = {}) {
    this.url = parseRunsUrl(url);
    this.token = env.MARKSCHEME_RUNS_TOKEN?.trim() || undefined;
    this.secrets = [...secretValues(env), ...(this.token ? [this.token] : [])];
    this.clean = cleaner(env);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    // The query is left out of the name, in case someone put a key there.
    this.id = `commonplace:${typeof this.url === "string" ? "(unusable URL)" : this.url.origin + this.url.pathname}`;
  }

  async start(run: NewRun): Promise<Run> {
    // The server names its own runs, takes https links only, and refuses what its privacy filter dislikes.
    const { chat_url, ...rest } = this.clean.run(run);
    delete rest.id;
    const args = { ...rest, ...(chat_url?.startsWith("https://") ? { chat_url } : {}) };
    const data = await this.unlessPrivate(
      () => this.tool("run_start", args),
      () => this.tool("run_start", { title: "Title withheld by the server's privacy filter", agent: rest.agent, ...(rest.status ? { status: rest.status } : {}) }),
    );
    const created = (data.run ?? data) as Run;
    if (typeof created.id !== "string" || created.id === "") throw new RemoteError("run_start returned no run id");
    return created;
  }

  async update(update: RunUpdate): Promise<void> {
    const { title, event, needs, ...rest } = this.clean.update(update);
    const sent = event && { ...event, text: event.text || null };
    const send = (args: Record<string, unknown>) => this.reopening(update.id, () => this.tool("run_update", args));
    await this.unlessPrivate(
      () => send({ ...rest, ...(title === undefined ? {} : { title }), ...(needs === undefined ? {} : { needs }), ...(sent ? { event: sent } : {}) }),
      // The status and the verdict must not be lost with the words.
      () => send({
        ...rest,
        ...(needs === undefined ? {} : { needs: needs && { question: "Look at this run on the machine it ran on.", options: [], url: null } }),
        ...(sent ? { event: { kind: sent.kind, text: WITHHELD, ...(sent.kind === "check" ? { data: { claim: WITHHELD, verdict: (sent.data as CheckData).verdict } } : {}) } } : {}),
      }),
    );
  }

  async finish(id: string, status: Extract<RunStatus, "done" | "failed">, result: string): Promise<void> {
    const send = (text: string) => this.reopening(id, () => this.tool("run_finish", { id, status, result: text }));
    await this.unlessPrivate(() => send(this.clean.text(result) || status), () => send(WITHHELD));
  }

  /** A finished run takes a new status only after it is reopened. */
  private async reopening(id: string, work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (!/already finished/.test((error as Error).message)) throw error;
      await this.tool("run_update", { id, status: "running" });
      await work();
    }
  }

  private async unlessPrivate<T>(work: () => Promise<T>, without: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!/PRIVACY_REFUSED/.test((error as Error).message)) throw error;
      return without();
    }
  }

  async list(): Promise<Run[]> {
    const data = await this.tool("run_list", { limit: 200 });
    const runs: unknown = Array.isArray(data) ? data : data.runs;
    if (!Array.isArray(runs)) throw new RemoteError("run_list returned no list of runs");
    return runs as Run[];
  }

  /** Contract A has no tool for events, only GET /api/runs/:id. */
  async events(id: string): Promise<RunEvent[]> {
    const url = this.address();
    const data = await this.attempts(async () => {
      const response = await this.send(new URL(`/api/runs/${encodeURIComponent(id)}`, url), { method: "GET", headers: this.headers() });
      try {
        return (await response.json()) as { events?: unknown };
      } catch {
        throw new RemoteError("the run state server sent a reply that is not JSON");
      }
    });
    if (!Array.isArray(data.events)) throw new RemoteError("the run state server returned no events");
    return data.events as RunEvent[];
  }

  private address(): URL {
    if (typeof this.url === "string") throw new RemoteError(this.url);
    return this.url;
  }

  private headers(session?: string): Record<string, string> {
    return {
      accept: "application/json, text/event-stream",
      "user-agent": `markscheme/${HARNESS_VERSION}`,
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      ...(session ? { "mcp-session-id": session } : {}),
    };
  }

  private async send(url: URL, init: RequestInit): Promise<Response> {
    const response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(this.timeoutMs) });
    if (response.ok) return response;
    response.body?.cancel().catch(() => {});
    const { status } = response;
    if (status >= 300 && status < 400) throw new RemoteError(`the run state server tried to redirect (HTTP ${status}); not followed`);
    // The body is left out: a server or proxy may echo the request, token and all.
    throw new RemoteError(`the run state server answered HTTP ${status}`, status >= 500 || status === 429, status);
  }

  private post(message: Record<string, unknown>, session: string | undefined): Promise<Response> {
    return this.send(this.address(), {
      method: "POST",
      headers: { ...this.headers(session), "content-type": "application/json", "mcp-protocol-version": PROTOCOL },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    });
  }

  private async initialise(): Promise<string | undefined> {
    const id = this.nextId++;
    const response = await this.post(
      { id, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "markscheme", version: HARNESS_VERSION } } },
      undefined,
    );
    const session = response.headers.get("mcp-session-id") ?? undefined;
    const reply = await readReply(response, id);
    if (!reply.result) throw new RemoteError("the run state server refused to start an MCP session");
    const ack = await this.post({ method: "notifications/initialized" }, session);
    ack.body?.cancel().catch(() => {});
    return session;
  }

  /** One retry, and only for failures that might pass: no answer, a server error or too many requests. */
  private async attempts<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        const ours = error instanceof RemoteError;
        if (attempt === 1 && (!ours || error.retry)) continue;
        const name = (error as Error).name;
        const message = ours
          ? error.message
          : name === "TimeoutError" || name === "AbortError"
            ? `the run state server did not answer within ${this.timeoutMs / 1000} seconds`
            : "could not reach the run state server";
        // A new error, so that nothing the request carried travels on in a cause or a stack.
        throw new RemoteError(cap(redactText(message, this.secrets), 500), false, ours ? error.status : undefined);
      }
    }
  }

  private async tool(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    // The first server version refuses any text with an emoji in it.
    const args = JSON.parse(JSON.stringify(input).replace(/[\u{10000}-\u{10FFFF}]/gu, "?")) as Record<string, unknown>;
    let renewed = false;
    return this.attempts(async () => {
      for (;;) {
        this.session ??= this.initialise();
        let session: string | undefined;
        try {
          session = await this.session;
        } catch (error) {
          this.session = undefined;
          throw error;
        }
        const id = this.nextId++;
        let response: Response;
        try {
          response = await this.post({ id, method: "tools/call", params: { name, arguments: args } }, session);
        } catch (error) {
          // 404 with a session means the server has forgotten it: start another, once.
          if (session && !renewed && error instanceof RemoteError && error.status === 404) {
            renewed = true;
            this.session = undefined;
            continue;
          }
          throw error;
        }
        const reply = await readReply(response, id);
        const result = reply.result;
        const content = (result?.content as { text?: unknown }[] | undefined)?.[0]?.text;
        if (!result || result.isError) {
          const why = typeof content === "string" ? content : String(reply.error?.message ?? "no result");
          // Redact before cutting, so half a secret cannot survive the cut.
          throw new RemoteError(`${name} failed: ${cap(redactText(why, this.secrets), 300)}`);
        }
        if (result.structuredContent) return result.structuredContent as Record<string, unknown>;
        try {
          return JSON.parse(String(content)) as Record<string, unknown>;
        } catch {
          return {};
        }
      }
    });
  }
}
