// Local review server: the page, the items and a label endpoint, with guards for a browser-reachable
// local service (loopback bind, Host check against DNS rebinding, per-session token against CSRF).

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { UsageError } from "../errors.ts";
import type { LabelRecord } from "../types.ts";
import type { ReviewItem } from "./items.ts";
import { LABEL_SCHEMA, readLabels, writeLabels } from "./labels.ts";
import { renderPage } from "./page.ts";

export const MAX_BODY_BYTES = 1024 * 1024;
export const TOKEN_HEADER = "x-markscheme-token";

export interface ReviewServerOptions {
  items: readonly ReviewItem[];
  labelsPath: string;
  /** Default 127.0.0.1. */
  host?: string;
  /** Default 4317. Use 0 for any free port. */
  port?: number;
  /** Needed for any host that is not loopback. */
  allowRemote?: boolean;
}

export interface ReviewServer {
  url: string;
  token: string;
  close: () => Promise<void>;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

/** True for an address that means "every interface": empty, 0.0.0.0, 0, ::, [::] and their long forms. */
export function isWildcardHost(host: string): boolean {
  const bare = host.trim().replace(/^\[|\]$/g, "");
  return bare === "" || /^0+(\.0+){0,3}$/.test(bare) || (bare.includes(":") && /^[0:]+$/.test(bare));
}

export function assertNotWildcardHost(host: string): void {
  if (!isWildcardHost(host)) return;
  throw new UsageError(
    `${host === "" ? "an empty --host" : host} listens on every interface, so the Host header cannot be checked. Pass the address you will browse to, for example --host 192.168.1.20 --allow-remote.`,
  );
}

/**
 * The Host header values the server accepts once it is listening on `host:port`. Anything else is refused,
 * which is what stops DNS rebinding. A browser sends the name it was given, so the bind address must be the
 * address the reviewer browses to: that is why wildcard addresses are not allowed. A loopback bind also
 * accepts `localhost`: it only ever resolves to this machine and an attacker cannot point a name of their own
 * at it, so it adds no rebinding risk.
 */
export function expectedHostHeaders(host: string, port: number): string[] {
  const bare = host.replace(/^\[|\]$/g, "");
  const authority = (name: string): string => `${name.includes(":") ? `[${name}]` : name}:${port}`.toLowerCase();
  const names = isLoopbackHost(bare) && bare !== "localhost" ? [bare, "localhost"] : [bare];
  return names.map(authority);
}

const labelRequestSchema = z.strictObject({
  id: z.string().min(1),
  label: z.union([z.literal("pass"), z.literal("fail"), z.null()]),
  critique: z.string().max(20_000).optional(),
  notes: z.string().max(100_000).optional(),
});

async function readBody(req: IncomingMessage): Promise<string> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, "request body is over 1 MB");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "request body is over 1 MB");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sameToken(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Applies a label request to the stored records. Empty critique or notes remove the field. */
export function upsertLabel(
  records: readonly LabelRecord[],
  item: ReviewItem,
  request: { label: "pass" | "fail" | null; critique?: string; notes?: string },
  now: Date,
): { records: LabelRecord[]; saved: LabelRecord } {
  const existing = records.find((r) => r.id === item.id);
  const saved: LabelRecord = {
    ...existing,
    schema: LABEL_SCHEMA,
    id: item.id,
    ...(item.input === undefined ? {} : { input: item.input }),
    output: item.output,
    label: request.label,
    source: item.source,
    ts: now.toISOString(),
  };
  for (const field of ["critique", "notes"] as const) {
    const value = request[field];
    if (value !== undefined) {
      if (value.trim() === "") delete saved[field];
      else saved[field] = value;
    }
  }
  const next = existing ? records.map((r) => (r.id === item.id ? saved : r)) : [...records, saved];
  return { records: next, saved };
}

export async function startReviewServer(opts: ReviewServerOptions): Promise<ReviewServer> {
  const host = opts.host ?? "127.0.0.1";
  assertNotWildcardHost(host);
  if (!isLoopbackHost(host) && opts.allowRemote !== true) {
    throw new UsageError(`refusing to listen on ${host}: it is not a loopback address. Add --allow-remote if you mean it.`);
  }
  const token = randomBytes(24).toString("hex");
  const nonce = randomBytes(16).toString("base64url");
  const page = renderPage(token, nonce);
  const itemsById = new Map(opts.items.map((item) => [item.id, item]));
  let expectedHosts: string[] = [];
  let writeQueue: Promise<unknown> = Promise.resolve();

  const send = (res: ServerResponse, status: number, type: string, body: string): void => {
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    });
    res.end(body);
  };
  const sendJson = (res: ServerResponse, status: number, value: unknown): void => send(res, status, "application/json; charset=utf-8", JSON.stringify(value));

  const listItems = async (): Promise<unknown[]> => {
    const records = new Map((await readLabels(opts.labelsPath, false)).map((r) => [r.id, r]));
    return opts.items.map((item) => {
      const rec = records.get(item.id);
      return { ...item, label: rec?.label ?? null, critique: rec?.critique ?? "", notes: rec?.notes ?? "" };
    });
  };

  const requireToken = (req: IncomingMessage): void => {
    if (!sameToken(req.headers[TOKEN_HEADER] as string | undefined, token)) throw new HttpError(403, "missing or wrong session token");
  };

  const saveLabel = async (req: IncomingMessage): Promise<LabelRecord> => {
    requireToken(req);
    if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) throw new HttpError(415, "content type must be application/json");
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, "body is not valid JSON");
    }
    const parsed = labelRequestSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new HttpError(400, `invalid label request (${issue?.path.join(".") || "(root)"}: ${issue?.message ?? "invalid"})`);
    }
    const item = itemsById.get(parsed.data.id);
    if (!item) throw new HttpError(404, "unknown item id");
    const run = async (): Promise<LabelRecord> => {
      const { records, saved } = upsertLabel(await readLabels(opts.labelsPath, false), item, parsed.data, new Date());
      await writeLabels(opts.labelsPath, records);
      return saved;
    };
    const result = writeQueue.then(run, run);
    writeQueue = result.catch(() => undefined);
    return result;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!expectedHosts.includes((req.headers.host ?? "").toLowerCase())) throw new HttpError(403, "unexpected Host header");
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && path === "/") return send(res, 200, "text/html; charset=utf-8", page);
    if (req.method === "GET" && path === "/api/items") {
      // The items hold agent outputs; only the page that was served the token may read them.
      requireToken(req);
      return sendJson(res, 200, { items: await listItems() });
    }
    if (req.method === "POST" && path === "/api/label") return sendJson(res, 200, await saveLabel(req));
    throw new HttpError(path === "/" || path === "/api/items" || path === "/api/label" ? 405 : 404, "not found");
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (err instanceof HttpError) sendJson(res, err.status, { error: err.message });
      else sendJson(res, 500, { error: (err as Error).message });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) => {
      reject(err.code === "EADDRINUSE" ? new UsageError(`port ${opts.port ?? 4317} is already in use. Try --port with another number.`) : err);
    });
    server.listen(opts.port ?? 4317, host, resolve);
  });
  const port = (server.address() as AddressInfo).port;
  expectedHosts = expectedHostHeaders(host, port);

  return {
    url: `http://${expectedHosts[0]}/`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
