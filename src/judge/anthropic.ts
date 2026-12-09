// Anthropic Messages API judge over plain fetch, plus the HTTP transport shared with the
// OpenAI-compatible adapter (retries, timeout, temperature fallback, key redaction).

import type { Judge, JudgeRequest, JudgeResponse, JudgeUsage } from "../types.ts";
import { buildSystemPrompt, parseJudgeOutput, wrapMaterial } from "./prompt.ts";

export type Sleep = (ms: number) => Promise<void>;

export interface TransportOptions {
  fetch?: typeof fetch;
  /** Injected in tests so backoff does not really wait. */
  sleep?: Sleep;
  /** Per-attempt timeout. Default 60 s. */
  timeoutMs?: number;
  /** Attempts for 429, 5xx and network errors. Default 3. */
  maxAttempts?: number;
}

export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_MAX_TOKENS = 1024;
export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 60_000;

export const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Remove a secret from any text before it reaches an error message. */
export function redact(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join("[redacted]") : text;
}

/** Parse a Retry-After header (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function describeErrorBody(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
    const msg = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message;
    if (typeof msg === "string" && msg) return msg.slice(0, 300);
  } catch {
    // Not JSON; fall through to raw text.
  }
  return text.trim().slice(0, 300) || "no response body";
}

export type PostResult = { ok: true; body: unknown } | { ok: false; status?: number; message: string };

interface ResolvedTransport {
  fetch: typeof fetch;
  sleep: Sleep;
  timeoutMs: number;
  maxAttempts: number;
  /** The API key, used only to redact error text. */
  secret?: string;
}

export function resolveTransport(opts: TransportOptions, secret?: string): ResolvedTransport {
  return {
    fetch: opts.fetch ?? globalThis.fetch,
    sleep: opts.sleep ?? defaultSleep,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxAttempts: Math.max(1, opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS),
    secret,
  };
}

type Attempt = { done: PostResult } | { retry: PostResult; delayMs?: number };

async function attemptOnce(url: string, headers: Record<string, string>, body: unknown, t: ResolvedTransport): Promise<Attempt> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), t.timeoutMs);
  try {
    const res = await t.fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal });
    const text = await res.text();
    if (res.ok) {
      try {
        return { done: { ok: true, body: JSON.parse(text) as unknown } };
      } catch {
        return { done: { ok: false, status: res.status, message: "provider returned a body that is not valid JSON" } };
      }
    }
    const failure: PostResult = {
      ok: false,
      status: res.status,
      message: redact(`HTTP ${res.status}: ${describeErrorBody(text)}`, t.secret),
    };
    if (res.status === 429 || res.status >= 500) {
      return { retry: failure, delayMs: parseRetryAfter(res.headers.get("retry-after")) };
    }
    return { done: failure };
  } catch (err) {
    if (controller.signal.aborted) {
      return { done: { ok: false, message: `request timed out after ${t.timeoutMs} ms` } };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return { retry: { ok: false, message: redact(`network error: ${detail}`, t.secret) } };
  } finally {
    clearTimeout(timer);
  }
}

/** POST JSON with retries on 429, 5xx and network errors (exponential backoff, Retry-After honoured). */
export async function postJson(url: string, headers: Record<string, string>, body: unknown, t: ResolvedTransport): Promise<PostResult> {
  let last: PostResult = { ok: false, message: "no attempt made" };
  for (let attempt = 1; attempt <= t.maxAttempts; attempt++) {
    const outcome = await attemptOnce(url, headers, body, t);
    if ("done" in outcome) return outcome.done;
    last = outcome.retry;
    if (attempt < t.maxAttempts) {
      const backoff = BASE_DELAY_MS * 2 ** (attempt - 1);
      await t.sleep(Math.min(MAX_DELAY_MS, Math.max(backoff, outcome.delayMs ?? 0)));
    }
  }
  return last.ok ? last : { ...last, message: `${last.message} (gave up after ${t.maxAttempts} attempts)` };
}

/** As postJson, but if the provider rejects `temperature` with a 400, retry once without it. */
export async function postWithTemperatureFallback(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  t: ResolvedTransport,
): Promise<PostResult> {
  const first = await postJson(url, headers, body, t);
  if (first.ok || first.status !== 400 || !("temperature" in body) || !/temperature/i.test(first.message)) return first;
  const withoutTemperature = { ...body };
  delete withoutTemperature.temperature;
  return postJson(url, headers, withoutTemperature, t);
}

export interface AnthropicJudgeOptions extends TransportOptions {
  apiKey: string;
  model: string;
  /** Default https://api.anthropic.com. The adapter appends /v1/messages. */
  baseUrl?: string;
}

interface AnthropicMessage {
  content?: Array<{ type?: string; text?: string }>;
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

export function createAnthropicJudge(opts: AnthropicJudgeOptions): Judge {
  const base = (opts.baseUrl || DEFAULT_ANTHROPIC_BASE_URL).replace(/\/+$/, "");
  const url = `${base}/v1/messages`;
  const transport = resolveTransport(opts, opts.apiKey);
  const model = opts.model;
  return {
    id: `anthropic:${model}`,
    available: () => true,
    async judge<T>(req: JudgeRequest): Promise<JudgeResponse<T>> {
      const body: Record<string, unknown> = {
        model,
        max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
        temperature: 0,
        system: buildSystemPrompt(req.rubric),
        messages: [{ role: "user", content: wrapMaterial(req.input, req.inputEscaped === true) }],
        output_config: { format: { type: "json_schema", schema: req.schema } },
      };
      const headers = {
        "x-api-key": opts.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      };
      const res = await postWithTemperatureFallback(url, headers, body, transport);
      if (!res.ok) return { status: "error", reason: `anthropic: ${res.message}`, model };

      const msg = res.body as AnthropicMessage;
      if (msg.stop_reason === "refusal") return { status: "error", reason: "anthropic: the model refused to answer", model };
      if (msg.stop_reason === "max_tokens") {
        return { status: "error", reason: "anthropic: answer was cut off at max_tokens", model };
      }
      const text = msg.content?.find((b) => b.type === "text")?.text;
      if (typeof text !== "string") return { status: "error", reason: "anthropic: response has no text block", model };
      const parsed = parseJudgeOutput(text, req.schema);
      if (!parsed.ok) return { status: "error", reason: `anthropic: ${parsed.reason}`, model };
      const usage: JudgeUsage | undefined = msg.usage
        ? { inputTokens: msg.usage.input_tokens ?? 0, outputTokens: msg.usage.output_tokens ?? 0 }
        : undefined;
      return { status: "ok", output: parsed.value as T, model, cached: false, ...(usage ? { usage } : {}) };
    },
  };
}
