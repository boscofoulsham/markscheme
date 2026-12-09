// OTel GenAI spans, from flat JSONL lines or OTLP/JSON resourceSpans envelopes, normalised to TraceSpan.
// Spans are classified by gen_ai.operation.name, not by span name (OTel GenAI semconv v0.1.0).
// Tokens: gen_ai.usage.input_tokens counts all input, cached tokens included. gen_ai.usage.cache_read.input_tokens and
// gen_ai.usage.cache_creation.input_tokens are parts of it (kept as cacheReadTokens and cacheWriteTokens), never added.

import type { SpanKind, TraceSpan } from "../types.ts";
import { count, isRecord, nanosToMs, nonEmptyString, parseToolArgs, resultText, type JsonRecord } from "./json.ts";

/** A normalised span and the trace it belongs to. */
export interface ParsedSpan {
  traceId: string;
  span: TraceSpan;
}

const KIND_BY_OPERATION: Record<string, SpanKind> = {
  chat: "llm",
  text_completion: "llm",
  generate_content: "llm",
  execute_tool: "tool",
  invoke_agent: "agent",
  invoke_workflow: "agent",
  create_agent: "agent",
};

export function kindForOperation(operation: string | undefined): SpanKind {
  return (operation !== undefined && Object.hasOwn(KIND_BY_OPERATION, operation) ? KIND_BY_OPERATION[operation] : undefined) ?? "other";
}

/** True when a parsed JSON line looks like an OTLP/JSON envelope. */
export function isOtlpEnvelope(v: JsonRecord): boolean {
  return Array.isArray(v.resourceSpans);
}

/** True when a parsed JSON line looks like one flat span (snake_case or camelCase ids). */
export function isFlatSpan(v: JsonRecord): boolean {
  return ["trace_id", "traceId", "span_id", "spanId"].some((key) => typeof v[key] === "string");
}

/** Spans in an OTLP/JSON envelope: resourceSpans[].scopeSpans[].spans[]. Malformed parts become problems. */
export function spansFromEnvelope(doc: JsonRecord, fallbackTraceId: string): { spans: ParsedSpan[]; problems: string[] } {
  const spans: ParsedSpan[] = [];
  const problems: string[] = [];
  for (const [r, resource] of (doc.resourceSpans as unknown[]).entries()) {
    const scopes = isRecord(resource) ? resource.scopeSpans : undefined;
    if (!Array.isArray(scopes)) {
      problems.push(`resourceSpans[${r}] has no scopeSpans list`);
      continue;
    }
    for (const [s, scope] of scopes.entries()) {
      const list = isRecord(scope) ? scope.spans : undefined;
      if (!Array.isArray(list)) {
        problems.push(`resourceSpans[${r}].scopeSpans[${s}] has no spans list`);
        continue;
      }
      for (const [i, raw] of list.entries()) {
        if (isRecord(raw)) spans.push(spanFromRecord(raw, fallbackTraceId, `${r}.${s}.${i}`));
        else problems.push(`resourceSpans[${r}].scopeSpans[${s}].spans[${i}] is not an object`);
      }
    }
  }
  return { spans, problems };
}

/**
 * Normalises one span object. Accepts snake_case (trace_id, start_time_unix_nano) and camelCase
 * (traceId, startTimeUnixNano) keys, and attributes as a plain object or as OTLP [{key, value}] pairs.
 */
export function spanFromRecord(raw: JsonRecord, fallbackTraceId: string, fallbackSpanId: string): ParsedSpan {
  const attrs = readAttributes(raw.attributes);
  const operation = nonEmptyString(attrs["gen_ai.operation.name"]);
  const kind = kindForOperation(operation);
  const name = nonEmptyString(raw.name) ?? operation ?? "span";
  const span: TraceSpan = {
    id: nonEmptyString(raw.span_id ?? raw.spanId) ?? fallbackSpanId,
    kind,
    name,
    startMs: nanosToMs(raw.start_time_unix_nano ?? raw.startTimeUnixNano),
    endMs: nanosToMs(raw.end_time_unix_nano ?? raw.endTimeUnixNano),
  };
  const parentId = nonEmptyString(raw.parent_span_id ?? raw.parentSpanId);
  if (parentId !== undefined) span.parentId = parentId;
  const model = nonEmptyString(attrs["gen_ai.request.model"]) ?? nonEmptyString(attrs["gen_ai.response.model"]);
  if (model !== undefined) span.model = model;
  // gen_ai.system is the deprecated name of gen_ai.provider.name.
  const provider = nonEmptyString(attrs["gen_ai.provider.name"]) ?? nonEmptyString(attrs["gen_ai.system"]);
  if (provider !== undefined) span.provider = provider;
  const inputTokens = count(attrs["gen_ai.usage.input_tokens"]);
  if (inputTokens !== undefined) setInputTokens(span, inputTokens, attrs);
  const outputTokens = count(attrs["gen_ai.usage.output_tokens"]);
  if (outputTokens !== undefined) span.outputTokens = outputTokens;
  if (kind === "tool") span.tool = toolFromAttributes(attrs, name);
  const error = errorFrom(attrs["error.type"], raw.status);
  if (error !== null) span.error = error;
  return { traceId: nonEmptyString(raw.trace_id ?? raw.traceId) ?? fallbackTraceId, span };
}

/**
 * Sets inputTokens and the cache parts of it. The parts are clamped so they never add up to more than the input
 * (reads first, then writes), since a span that says otherwise breaks the semconv rule that they are subsets.
 */
function setInputTokens(span: TraceSpan, inputTokens: number, attrs: JsonRecord): void {
  span.inputTokens = inputTokens;
  const read = count(attrs["gen_ai.usage.cache_read.input_tokens"]);
  const write = count(attrs["gen_ai.usage.cache_creation.input_tokens"]);
  if (read !== undefined) span.cacheReadTokens = Math.min(read, inputTokens);
  if (write !== undefined) span.cacheWriteTokens = Math.min(write, inputTokens - (span.cacheReadTokens ?? 0));
}

function toolFromAttributes(attrs: JsonRecord, spanName: string): NonNullable<TraceSpan["tool"]> {
  const fromSpanName = spanName.startsWith("execute_tool ") ? spanName.slice("execute_tool ".length).trim() : "";
  const tool: NonNullable<TraceSpan["tool"]> = { name: nonEmptyString(attrs["gen_ai.tool.name"]) ?? (fromSpanName || "unknown") };
  const callId = nonEmptyString(attrs["gen_ai.tool.call.id"]);
  if (callId !== undefined) tool.callId = callId;
  const args = attrs["gen_ai.tool.call.arguments"];
  if (args !== undefined && args !== null) tool.args = parseToolArgs(args);
  const result = attrs["gen_ai.tool.call.result"];
  if (result !== undefined && result !== null) tool.result = resultText(result);
  return tool;
}

const STATUS_ERROR = new Set<unknown>([2, "2", "ERROR", "STATUS_CODE_ERROR"]);

/** error.type when set, else the span status message when the status code is ERROR (2), else null. */
function errorFrom(errorType: unknown, status: unknown): string | null {
  if (errorType !== undefined && errorType !== null && errorType !== "") return typeof errorType === "string" ? errorType : JSON.stringify(errorType);
  if (isRecord(status) && STATUS_ERROR.has(status.code)) return nonEmptyString(status.message) ?? "error";
  return null;
}

/** Attributes as a plain object, from either a plain object or OTLP [{key, value: AnyValue}] pairs. */
export function readAttributes(v: unknown): JsonRecord {
  if (isRecord(v)) return v;
  const out: JsonRecord = {};
  if (!Array.isArray(v)) return out;
  for (const kv of v) {
    if (isRecord(kv) && typeof kv.key === "string") out[kv.key] = anyValue(kv.value);
  }
  return out;
}

/**
 * Decodes an OTLP AnyValue: {stringValue}, {intValue} (a decimal string in OTLP/JSON), {doubleValue},
 * {boolValue}, {bytesValue} (base64, kept as text), {arrayValue: {values}} and {kvlistValue: {values}}.
 * An empty or unknown value is null.
 */
export function anyValue(v: unknown): unknown {
  if (!isRecord(v)) return null;
  if (typeof v.stringValue === "string") return v.stringValue;
  const numeric = v.intValue ?? v.doubleValue;
  if (typeof numeric === "number" || typeof numeric === "string") {
    const n = Number(numeric);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof v.boolValue === "boolean") return v.boolValue;
  if (typeof v.bytesValue === "string") return v.bytesValue;
  if (isRecord(v.arrayValue)) return Array.isArray(v.arrayValue.values) ? v.arrayValue.values.map(anyValue) : [];
  if (isRecord(v.kvlistValue)) return readAttributes(v.kvlistValue.values);
  return null;
}
