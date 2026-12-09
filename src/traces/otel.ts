// OTel GenAI spans, from flat JSONL lines or OTLP/JSON resourceSpans envelopes, normalised to TraceSpan.
// Spans are classified by gen_ai.operation.name (OTel GenAI semconv v0.1.0). The known names match in any letter
// case, so "CHAT" is still an LLM call and "Execute_Tool" a tool call. When the operation name is missing, unknown
// (such as "tool_call") or not text, a span with gen_ai.tool.name or a span name "execute_tool <name>" (the semconv
// span name of a tool call) still counts as a tool call, with a problem naming the operation. Any other span with an
// unknown operation name is not counted, with a problem too. Some emitters leave the name out or use their own, and
// ignoring their spans would let tool-not-called and the budgets pass. A tool call whose name cannot be read counts as
// a call to UNNAMED_TOOL, with a problem naming the span id.
// Contradictions are problems too, so checks that need a call to be absent return an error: a known operation that
// is not a tool call (it keeps its kind) on a span that also has gen_ai.tool.name or a tool span name, a
// gen_ai.tool.name that is set but cannot be read (even when the span name gives a name), and a gen_ai.tool.name that
// differs from the name in the span name.
// Tokens: gen_ai.usage.input_tokens counts all input, cached tokens included. gen_ai.usage.cache_read.input_tokens and
// gen_ai.usage.cache_creation.input_tokens are parts of it (kept as cacheReadTokens and cacheWriteTokens), never added.

import type { SpanKind, TraceSpan } from "../types.ts";
import { count, describeValue, isRecord, MAX_JSON_DEPTH, nanosToMs, nonEmptyString, parseToolArgs, readToolName, resultText, tokenCount, TOO_DEEP_MARKER, truncateText, UNNAMED_TOOL, type JsonRecord } from "./json.ts";

/** A normalised span and the trace it belongs to. */
export interface ParsedSpan {
  traceId: string;
  span: TraceSpan;
  /** True when the source gave the span its id, so a re-sent copy can be recognised by it. */
  idFromSource?: boolean;
}

/** Longest operation or tool name quoted in a problem. */
const MAX_QUOTED_NAME = 100;

/** The semconv's gen_ai.operation.name values, in lower case, and the kind of span each one marks. */
const KIND_BY_OPERATION: Record<string, SpanKind> = {
  chat: "llm",
  text_completion: "llm",
  generate_content: "llm",
  execute_tool: "tool",
  invoke_agent: "agent",
  invoke_workflow: "agent",
  create_agent: "agent",
  embeddings: "other",
  retrieval: "other",
};

/** The kind a known operation name marks, in any letter case; undefined when the name is missing or unknown. */
function knownKind(operation: string | undefined): SpanKind | undefined {
  if (operation === undefined) return undefined;
  const key = operation.toLowerCase();
  return Object.hasOwn(KIND_BY_OPERATION, key) ? KIND_BY_OPERATION[key] : undefined;
}

export function kindForOperation(operation: string | undefined): SpanKind {
  return knownKind(operation) ?? "other";
}

/** The semconv span name of a tool call, "execute_tool {gen_ai.tool.name}", in any letter case. Group 1 is the tool name. */
const TOOL_SPAN_NAME = /^execute_tool(?:\s+(.*))?$/is;

/** A span's kind and, for a tool span, the tool's name (UNNAMED_TOOL when it cannot be read). */
interface SpanClass {
  kind: SpanKind;
  toolName?: string;
}

/**
 * Classifies a span (see the rules at the top of this file). Any doubt adds a problem, so checks that need every
 * call to be known return an error rather than pass:
 * - a known operation name gives the kind, and an execute_tool span takes its tool name from gen_ai.tool.name, else
 *   from a span name "execute_tool <name>";
 * - a known operation that is not execute_tool keeps its kind, with a problem if the span also has gen_ai.tool.name
 *   or a span name "execute_tool <name>";
 * - with a missing, unknown or unreadable operation name, a span with gen_ai.tool.name or a span name
 *   "execute_tool <name>" is a tool call, with a problem naming the operation;
 * - any other span with an unknown or unreadable operation name is left out of the calls, with a problem;
 * - a tool call whose name neither source gives counts as a call to UNNAMED_TOOL, with a problem naming the span id,
 *   and a tool call whose two sources disagree, or whose gen_ai.tool.name is set but unreadable, gets a problem too.
 */
function classifySpan(attrs: JsonRecord, spanName: string | undefined, spanId: string, problems: string[]): SpanClass {
  const operationValue = attrs["gen_ai.operation.name"];
  const known = knownKind(nonEmptyString(operationValue));
  const toolValue = attrs["gen_ai.tool.name"];
  const hasToolAttribute = toolValue !== undefined && toolValue !== null;
  const spanNameMatch = spanName === undefined ? null : TOOL_SPAN_NAME.exec(spanName);
  const toolSpanName = spanNameMatch === null ? undefined : spanName;
  if (known !== undefined && known !== "tool") {
    if (hasToolAttribute || toolSpanName !== undefined) problems.push(`span has gen_ai.operation.name ${quote(String(operationValue))} but ${toolMarks(toolValue, toolSpanName)} a tool call, so it was not counted as one`);
    return { kind: known };
  }
  if (known === undefined && !hasToolAttribute && toolSpanName === undefined) {
    if (isPresent(operationValue)) problems.push(`span has ${operationText(operationValue)}, so it was not counted as an LLM or tool call`);
    return { kind: "other" };
  }
  const fromAttribute = readToolName(toolValue);
  const fromSpanName = readToolName(spanNameMatch?.[1]);
  const toolName = fromAttribute ?? fromSpanName;
  if (known === undefined) {
    const evidence = toolEvidence(fromAttribute, toolSpanName);
    const outcome = toolName === undefined ? "a tool call" : "a call to that tool";
    problems.push(`span ${evidence} ${operationText(operationValue)}, so it was counted as ${outcome}`);
  }
  const nameProblem = toolNameProblem(spanId, toolValue, fromAttribute, fromSpanName);
  if (nameProblem !== undefined) problems.push(nameProblem);
  return { kind: "tool", toolName: toolName ?? UNNAMED_TOOL };
}

/** The tool evidence on a span whose known operation is not a tool call, worded to lead into "... a tool call". */
function toolMarks(toolValue: unknown, toolSpanName: string | undefined): string {
  const parts: string[] = [];
  if (toolValue !== undefined && toolValue !== null) {
    const readable = readToolName(toolValue);
    parts.push(readable === undefined ? `a gen_ai.tool.name (got ${describeValue(toolValue)})` : `gen_ai.tool.name ${quote(readable)}`);
  }
  if (toolSpanName !== undefined) parts.push(`the span name ${quote(toolSpanName)}`);
  return `${parts.join(" and ")} ${parts.length === 1 ? "marks" : "mark"}`;
}

/**
 * The problem with a tool call's name, if any: no name from either source, a gen_ai.tool.name that is set but cannot be
 * read (the span name gave the name), or a gen_ai.tool.name that differs from the name in the span name.
 */
function toolNameProblem(spanId: string, toolValue: unknown, fromAttribute: string | undefined, fromSpanName: string | undefined): string | undefined {
  const hasToolAttribute = toolValue !== undefined && toolValue !== null;
  if (fromAttribute === undefined) {
    if (fromSpanName === undefined) {
      const attribute = hasToolAttribute ? `is ${describeValue(toolValue)}` : "is missing";
      return `tool call ${quote(spanId)} has no readable tool name (gen_ai.tool.name ${attribute}, and the span name is not "execute_tool <name>"), so it was counted as a call to an unnamed tool`;
    }
    if (hasToolAttribute) return `tool call ${quote(spanId)} has a gen_ai.tool.name that cannot be read (got ${describeValue(toolValue)}), so it was counted as a call to ${quote(fromSpanName)}, the name in its span name`;
    return undefined;
  }
  if (fromSpanName !== undefined && fromSpanName !== fromAttribute) {
    return `tool call ${quote(spanId)} has gen_ai.tool.name ${quote(fromAttribute)} but its span name gives ${quote(fromSpanName)}, so it was counted as a call to ${quote(fromAttribute)}`;
  }
  return undefined;
}

/** What made a span with no known operation name a tool call, worded to lead into operationText. */
function toolEvidence(fromAttribute: string | undefined, toolSpanName: string | undefined): string {
  if (fromAttribute !== undefined) return `has gen_ai.tool.name ${quote(fromAttribute)} but`;
  if (toolSpanName !== undefined) return `is named ${quote(toolSpanName)} but has`;
  return "has a gen_ai.tool.name that cannot be read but";
}

/** True when an attribute value is set: not missing, null or the empty string. */
function isPresent(v: unknown): boolean {
  return v !== undefined && v !== null && v !== "";
}

/** The operation name as a problem message gives it, saying why it gives no kind. */
function operationText(v: unknown): string {
  if (!isPresent(v)) return "no gen_ai.operation.name";
  if (typeof v === "string") return `gen_ai.operation.name ${quote(v)}, which is not a known operation`;
  return `a gen_ai.operation.name that is not text (got ${describeValue(v)})`;
}

/** An untrusted name in double quotes, at most MAX_QUOTED_NAME characters of it. */
function quote(name: string): string {
  return `"${truncateText(name, MAX_QUOTED_NAME)}"`;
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
        const at = `resourceSpans[${r}].scopeSpans[${s}].spans[${i}]`;
        if (!isRecord(raw)) {
          problems.push(`${at} is not an object`);
          continue;
        }
        const found: string[] = [];
        spans.push(spanFromRecord(raw, fallbackTraceId, `${r}.${s}.${i}`, found));
        for (const p of found) problems.push(`${at}: ${p}`);
      }
    }
  }
  return { spans, problems };
}

/**
 * Normalises one span object. Accepts snake_case (trace_id, start_time_unix_nano) and camelCase
 * (traceId, startTimeUnixNano) keys, and attributes as a plain object or as OTLP [{key, value}] pairs.
 * Input and output token counts that are not whole numbers from 0 to MAX_TOKEN_COUNT are left out, with a message in
 * `problems`.
 */
export function spanFromRecord(raw: JsonRecord, fallbackTraceId: string, fallbackSpanId: string, problems: string[] = []): ParsedSpan {
  const attrs = readAttributes(raw.attributes);
  const sourceId = nonEmptyString(raw.span_id ?? raw.spanId);
  const id = sourceId ?? fallbackSpanId;
  const spanName = nonEmptyString(raw.name);
  const { kind, toolName } = classifySpan(attrs, spanName, id, problems);
  const name = spanName ?? nonEmptyString(attrs["gen_ai.operation.name"]) ?? "span";
  const span: TraceSpan = {
    id,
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
  const inputTokens = tokenCount(attrs["gen_ai.usage.input_tokens"], "gen_ai.usage.input_tokens", problems);
  if (inputTokens !== undefined) setInputTokens(span, inputTokens, attrs);
  const outputTokens = tokenCount(attrs["gen_ai.usage.output_tokens"], "gen_ai.usage.output_tokens", problems);
  if (outputTokens !== undefined) span.outputTokens = outputTokens;
  if (toolName !== undefined) span.tool = toolFromAttributes(attrs, toolName);
  const error = errorFrom(attrs["error.type"], raw.status);
  if (error !== null) span.error = error;
  return { traceId: nonEmptyString(raw.trace_id ?? raw.traceId) ?? fallbackTraceId, span, idFromSource: sourceId !== undefined };
}

/**
 * Sets inputTokens and the cache parts of it. The parts are clamped so they never add up to more than the input
 * (reads first, then writes), since a span that says otherwise breaks the semconv rule that they are subsets.
 */
function setInputTokens(span: TraceSpan, inputTokens: number, attrs: JsonRecord): void {
  span.inputTokens = inputTokens;
  // The cache counts are parts of the input, so dropping a bad one never lowers a token total; it only prices those
  // tokens at the full input rate. That errs high, so they are dropped without a problem.
  const read = count(attrs["gen_ai.usage.cache_read.input_tokens"]);
  const write = count(attrs["gen_ai.usage.cache_creation.input_tokens"]);
  if (read !== undefined) span.cacheReadTokens = Math.min(read, inputTokens);
  if (write !== undefined) span.cacheWriteTokens = Math.min(write, inputTokens - (span.cacheReadTokens ?? 0));
}

function toolFromAttributes(attrs: JsonRecord, name: string): NonNullable<TraceSpan["tool"]> {
  const tool: NonNullable<TraceSpan["tool"]> = { name };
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
export function readAttributes(v: unknown, depth = 0): JsonRecord {
  if (isRecord(v)) return v;
  const out: JsonRecord = {};
  if (!Array.isArray(v)) return out;
  for (const kv of v) {
    if (isRecord(kv) && typeof kv.key === "string") out[kv.key] = anyValue(kv.value, depth);
  }
  return out;
}

/**
 * Decodes an OTLP AnyValue: {stringValue}, {intValue} (a decimal string in OTLP/JSON), {doubleValue},
 * {boolValue}, {bytesValue} (base64, kept as text), {arrayValue: {values}} and {kvlistValue: {values}}.
 * An empty or unknown value is null. A list or key-value list nested more than MAX_JSON_DEPTH levels deep becomes
 * TOO_DEEP_MARKER, so a hostile value cannot overflow the stack.
 */
export function anyValue(v: unknown, depth = 0): unknown {
  if (!isRecord(v)) return null;
  if (typeof v.stringValue === "string") return v.stringValue;
  const numeric = v.intValue ?? v.doubleValue;
  if (typeof numeric === "number" || typeof numeric === "string") {
    const n = Number(numeric);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof v.boolValue === "boolean") return v.boolValue;
  if (typeof v.bytesValue === "string") return v.bytesValue;
  const nested = isRecord(v.arrayValue) || isRecord(v.kvlistValue);
  if (nested && depth >= MAX_JSON_DEPTH) return TOO_DEEP_MARKER;
  if (isRecord(v.arrayValue)) {
    const values = v.arrayValue.values;
    return Array.isArray(values) ? values.map((x) => anyValue(x, depth + 1)) : [];
  }
  if (isRecord(v.kvlistValue)) return readAttributes(v.kvlistValue.values, depth + 1);
  return null;
}
