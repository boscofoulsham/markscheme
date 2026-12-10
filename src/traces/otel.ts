// OTel GenAI spans, from flat JSONL lines, OTLP/JSON resourceSpans envelopes or the Python SDK's span.to_json(),
// normalised to TraceSpan.
// Spans are classified by gen_ai.operation.name (OTel GenAI semconv v0.1.0). The known names match in any letter
// case, so "CHAT" is still an LLM call and "Execute_Tool" a tool call. When the operation name is missing, unknown
// (such as "tool_call") or not text, a span with gen_ai.tool.name or a span name "execute_tool <name>" (the semconv
// span name of a tool call) still counts as a tool call, with a problem naming the operation. Any other span with an
// unknown operation name is not counted, with a problem too. Some emitters leave the name out or use their own, and
// ignoring their spans would let tool-not-called and the budgets pass. A tool call whose name cannot be read counts as
// a call to UNNAMED_TOOL, with a problem naming the span id. An openai-agents handoff (an OpenInference TOOL span with
// no tool name) is named by the SDK's default tool name instead, which a model request must confirm (see
// openAiAgentsHandoff in conventions.ts, and links.ts).
// A span with no gen_ai.operation.name and no gen_ai tool marks is classified by the Vercel AI SDK, OpenInference and
// OpenLLMetry conventions (see conventions.ts). So is a span with no gen_ai.operation.name that one of them marks as a
// tool call, even with gen_ai.tool.name (the traceloop-sdk @tool decorator sets both), with a problem when the two
// names differ. If none applies, it is not counted, and when it shows signs of a call
// (token counts, a model, a tool name, a span name with the word "tool") that is a problem, so a ban or a budget
// cannot pass on a call markscheme could not read. A load whose OTel spans hold no call at all is a problem too (see
// noCallsProblem in index.ts).
// Contradictions are problems too, so checks that need a call to be absent return an error: a known operation that
// is not a tool call (it keeps its kind) on a span that also has gen_ai.tool.name or a tool span name, a
// gen_ai.tool.name that is set but cannot be read (even when the span name gives a name), a gen_ai.tool.name that
// differs from the name in the span name, and conventions that disagree on whether a span is an LLM call or a tool call.
// An OTLP attribute list that gives one key twice with different values is a contradiction too (the last value is used).
// Tool calls that the model asked for (tool_call parts of gen_ai.output.messages, and the other conventions' response
// attributes: see requests.ts) are not counted as calls, but each must match a tool span, or the load reports it (see
// links.ts).
// Tokens: gen_ai.usage.input_tokens counts all input, cached tokens included. gen_ai.usage.cache_read.input_tokens and
// gen_ai.usage.cache_creation.input_tokens are parts of it (kept as cacheReadTokens and cacheWriteTokens), never added.
// The deprecated names gen_ai.usage.prompt_tokens and gen_ai.usage.completion_tokens (the semconv attribute registry says
// to use gen_ai.usage.input_tokens and output_tokens instead) are read when the current name is missing, since many
// instrumentations still send them, and after them the Vercel AI SDK's ai.usage.promptTokens and completionTokens and
// OpenInference's llm.token_count.prompt and completion. Each convention's cache reads and writes are kept as parts of
// the input (see CACHE_READ_KEYS). When two names give different input or output counts, the first is used, with a
// problem.
// Where each convention keeps a tool call's arguments is set out in conventions.ts. Tool arguments that are text but not
// JSON count as not recorded (see readToolArgs in json.ts).

import type { SpanKind, TraceSpan } from "../types.ts";
import { callClass, conventionMarks, GEN_AI_TOOL_KEYS, kindText, OPENINFERENCE_TOOL_KEYS, openAiAgentsHandoff, readArgsFrom, unclassifiedEvidence, type ConventionMark, type Handoff, type ToolKeys } from "./conventions.ts";
import { count, describeValue, isoToMs, isRecord, jsonFingerprint, MAX_JSON_DEPTH, nanosToMs, nonEmptyString, readToolName, resultText, tokenCount, TOO_DEEP_MARKER, truncateText, UNNAMED_TOOL, type JsonRecord } from "./json.ts";
import { requestedToolCalls, type RequestedCall } from "./requests.ts";

/** A normalised span and the trace it belongs to. */
export interface ParsedSpan {
  traceId: string;
  span: TraceSpan;
  /** True when the source gave the span its id, so a re-sent copy can be recognised by it. */
  idFromSource?: boolean;
  /** Tool calls the span says a model asked for, which must each match a tool span (see links.ts). */
  requestedCalls?: RequestedCall[];
  /** Why the tool call's recorded arguments could not be read, so they count as not recorded (see readToolArgs). */
  unreadArgs?: string;
  /** For an openai-agents handoff, the agent it moved to. Its tool name must be confirmed by a model request (see links.ts). */
  handoffTo?: string;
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
  // Custom operations of the Vercel AI SDK's @ai-sdk/otel integration: a `step {n}` span that groups one model call
  // and the tool calls it asked for, and a reranking call. Neither is a model call or a tool call.
  agent_step: "other",
  rerank: "other",
  // Its experimental decide and extract operations. The same name marks both the root span and the model call under
  // it, so a span with the model call's response or token counts is an LLM call (see modelCallOf) and the root, which
  // records neither, is an agent span, like invoke_agent.
  decide: "agent",
  extract: "agent",
};

/** Operations whose name marks both a root span and the model call under it (the AI SDK's decide and extract). */
const ROOT_OR_MODEL_CALL = new Set(["decide", "extract"]);

/** Attributes only a model call's span records: its response and its token counts. */
const MODEL_CALL_KEYS = ["gen_ai.response.id", "gen_ai.response.model", "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens", "gen_ai.usage.prompt_tokens", "gen_ai.usage.completion_tokens"];

/** The kind of a span with a known operation: an LLM call for a decide or extract span that records a model call's response or tokens. */
function modelCallOf(operation: string, known: SpanKind, attrs: JsonRecord): SpanKind {
  if (!ROOT_OR_MODEL_CALL.has(operation.toLowerCase())) return known;
  return MODEL_CALL_KEYS.some((key) => isPresent(attrs[key])) ? "llm" : known;
}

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

/** A span's kind and, for a tool span, the tool's name (UNNAMED_TOOL when it cannot be read) and where its other fields are. */
interface SpanClass {
  kind: SpanKind;
  toolName?: string;
  toolKeys?: ToolKeys;
  /** Set when the tool call is an openai-agents handoff, named by the SDK's default tool name (see conventions.ts). */
  handoff?: Handoff;
}

/**
 * Classifies a span (see the rules at the top of this file). Any doubt adds a problem, so checks that need every
 * call to be known return an error rather than pass:
 * - a known operation name gives the kind, and an execute_tool span takes its tool name from gen_ai.tool.name, else
 *   from a span name "execute_tool <name>";
 * - a known operation that is not execute_tool keeps its kind, with a problem if the span also has gen_ai.tool.name
 *   or a span name "execute_tool <name>";
 * - with no operation name, a span that a convention marks as a tool call is classified by the conventions, and its
 *   gen_ai.tool.name, if set, must give the same name or there is a problem;
 * - with a missing, unknown or unreadable operation name, any other span with gen_ai.tool.name or a span name
 *   "execute_tool <name>" is a tool call, with a problem naming the operation;
 * - any other span with an unknown or unreadable operation name is left out of the calls, with a problem;
 * - any other span with no operation name is classified by the other conventions (see conventions.ts), and is left out
 *   of the calls when none applies, with a problem if it shows signs of a call;
 * - a convention that gives a span a different kind from the one it was counted as adds a problem;
 * - a tool call whose name neither source gives counts as a call to UNNAMED_TOOL, with a problem naming the span id,
 *   and a tool call whose two sources disagree, or whose gen_ai.tool.name is set but unreadable, gets a problem too.
 */
function classifySpan(attrs: JsonRecord, spanName: string | undefined, spanId: string, problems: string[]): SpanClass {
  const marks = conventionMarks(attrs, spanName);
  const operationValue = attrs["gen_ai.operation.name"];
  const toolValue = attrs["gen_ai.tool.name"];
  const hasGenAiTool = (toolValue !== undefined && toolValue !== null) || (spanName !== undefined && TOOL_SPAN_NAME.test(spanName));
  if (knownKind(nonEmptyString(operationValue)) === undefined && !hasGenAiTool) {
    if (isPresent(operationValue)) {
      problems.push(`span has ${operationText(operationValue)}, so it was not counted as an LLM or tool call`);
      return { kind: "other" };
    }
    return classifyByConventions(marks, attrs, spanName, spanId, problems);
  }
  if (!isPresent(operationValue) && marks.some((m) => m.kind === "tool")) return classifyByConventions(marks, attrs, spanName, spanId, problems);
  const genAi = classifyGenAi(attrs, spanName, spanId, problems);
  for (const m of marks) {
    if (callClass(m.kind) !== callClass(genAi.kind)) problems.push(`span is ${kindText(genAi.kind)} by its gen_ai attributes but ${m.by} marks ${kindText(m.kind)}, so the gen_ai attributes were used`);
  }
  return genAi;
}

/** classifySpan for a span with a known gen_ai.operation.name, a gen_ai.tool.name or a span name "execute_tool <name>". */
function classifyGenAi(attrs: JsonRecord, spanName: string | undefined, spanId: string, problems: string[]): SpanClass {
  const operationValue = attrs["gen_ai.operation.name"];
  const known = knownKind(nonEmptyString(operationValue));
  const toolValue = attrs["gen_ai.tool.name"];
  const hasToolAttribute = toolValue !== undefined && toolValue !== null;
  const spanNameMatch = spanName === undefined ? null : TOOL_SPAN_NAME.exec(spanName);
  const toolSpanName = spanNameMatch === null ? undefined : spanName;
  if (known !== undefined && known !== "tool") {
    if (hasToolAttribute || toolSpanName !== undefined) problems.push(`span has gen_ai.operation.name ${quote(String(operationValue))} but ${toolMarks(toolValue, toolSpanName)} a tool call, so it was not counted as one`);
    return { kind: modelCallOf(String(operationValue), known, attrs) };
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
  return { kind: "tool", toolName: toolName ?? UNNAMED_TOOL, toolKeys: GEN_AI_TOOL_KEYS };
}

/**
 * classifySpan for a span with no gen_ai.operation.name and no gen_ai tool marks. The conventions' marks give the kind.
 * When they disagree on whether it is an LLM call or a tool call, a tool mark wins over an LLM mark, which wins over the
 * rest, with a problem. With no mark, the span is left out of the calls, with a problem if it shows signs of a call.
 */
function classifyByConventions(marks: readonly ConventionMark[], attrs: JsonRecord, spanName: string | undefined, spanId: string, problems: string[]): SpanClass {
  const chosen = marks.find((m) => m.kind === "tool") ?? marks.find((m) => m.kind === "llm") ?? marks[0];
  if (chosen === undefined) {
    const signs = unclassifiedEvidence(attrs, spanName);
    if (signs.length > 0) problems.push(`span ${quote(spanName ?? spanId)} has ${signs.join(", ")} but no gen_ai.operation.name or other span kind that markscheme reads, so it was not counted as an LLM or tool call`);
    return { kind: "other" };
  }
  for (const m of marks) {
    if (callClass(m.kind) !== callClass(chosen.kind)) problems.push(`${chosen.by} marks ${kindText(chosen.kind)} but ${m.by} marks ${kindText(m.kind)}, so it was counted as ${kindText(chosen.kind)}`);
  }
  if (chosen.kind !== "tool" || chosen.toolKeys === undefined) return { kind: chosen.kind };
  const handoff = handoffSpan(marks, attrs, spanName);
  if (handoff !== undefined) return { kind: "tool", toolName: handoff.toolName, toolKeys: chosen.toolKeys, handoff };
  return { kind: "tool", ...conventionToolName(marks, chosen.toolKeys, attrs, spanId, problems), toolKeys: chosen.toolKeys };
}

/**
 * The openai-agents handoff a span records (see openAiAgentsHandoff), when OpenInference is the only convention that
 * marks it as a tool call and it has no tool name of its own (no tool.name and no gen_ai.tool.name). Else undefined.
 */
function handoffSpan(marks: readonly ConventionMark[], attrs: JsonRecord, spanName: string | undefined): Handoff | undefined {
  const tools = marks.filter((m) => m.kind === "tool");
  if (tools.length !== 1 || tools[0]?.toolKeys !== OPENINFERENCE_TOOL_KEYS) return undefined;
  if (isPresent(attrs[OPENINFERENCE_TOOL_KEYS.name]) || isPresent(attrs["gen_ai.tool.name"])) return undefined;
  return openAiAgentsHandoff(attrs, spanName);
}

/**
 * The name of a tool call that a convention marked, from the convention's name attribute, else from gen_ai.tool.name:
 * UNNAMED_TOOL with a problem when neither can be read. There is a problem too when another convention's tool mark
 * names a different tool, and when a gen_ai.tool.name that is set cannot be read or names a different tool.
 */
function conventionToolName(marks: readonly ConventionMark[], keys: ToolKeys, attrs: JsonRecord, spanId: string, problems: string[]): { toolName: string } {
  const value = attrs[keys.name];
  const own = readToolName(value);
  const genAiValue = attrs["gen_ai.tool.name"];
  const genAi = readToolName(genAiValue);
  const name = own ?? genAi;
  if (name === undefined) {
    const got = value === undefined || value === null ? "is missing" : `is ${describeValue(value)}`;
    problems.push(`tool call ${quote(spanId)} has no readable tool name (${keys.name} ${got}), so it was counted as a call to an unnamed tool`);
    return { toolName: UNNAMED_TOOL };
  }
  if (own === undefined && value !== undefined && value !== null) problems.push(`tool call ${quote(spanId)} has a ${keys.name} that cannot be read (got ${describeValue(value)}), so it was counted as a call to ${quote(name)}, the name in gen_ai.tool.name`);
  for (const m of marks) {
    const other = m.toolKeys === undefined || m.toolKeys.name === keys.name ? undefined : readToolName(attrs[m.toolKeys.name]);
    if (other !== undefined && other !== name) problems.push(`tool call ${quote(spanId)} has ${keys.name} ${quote(name)} but ${m.toolKeys?.name} ${quote(other)}, so it was counted as a call to ${quote(name)}`);
  }
  if (own !== undefined && genAiValue !== undefined && genAiValue !== null && genAi !== own) {
    const got = genAi === undefined ? `a gen_ai.tool.name that cannot be read (got ${describeValue(genAiValue)})` : `gen_ai.tool.name ${quote(genAi)}`;
    problems.push(`tool call ${quote(spanId)} has ${keys.name} ${quote(own)} but ${got}, so it was counted as a call to ${quote(own)}`);
  }
  return { toolName: name };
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

/**
 * True when a parsed JSON line looks like one flat span: snake_case or camelCase ids, or the ids under `context` that
 * the Python SDK's span.to_json() writes.
 */
export function isFlatSpan(v: JsonRecord): boolean {
  if (["trace_id", "traceId", "span_id", "spanId"].some((key) => typeof v[key] === "string")) return true;
  return isRecord(v.context) && ["trace_id", "span_id"].some((key) => typeof (v.context as JsonRecord)[key] === "string");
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

/** Input token counts, by the name each convention gives them, in the order they are read (see usageCount). */
const INPUT_TOKEN_KEYS = ["gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "ai.usage.promptTokens", "llm.token_count.prompt"];
const OUTPUT_TOKEN_KEYS = ["gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens", "ai.usage.completionTokens", "llm.token_count.completion"];
/** The deprecated OTel names, which a problem calls deprecated. */
const DEPRECATED_TOKEN_KEYS = new Set(["gen_ai.usage.prompt_tokens", "gen_ai.usage.completion_tokens"]);
/** Model and provider attributes, in the order they are read. gen_ai.system is the deprecated name of gen_ai.provider.name. */
const MODEL_KEYS = ["gen_ai.request.model", "gen_ai.response.model", "llm.model_name", "ai.model.id", "ai.response.model"];
const PROVIDER_KEYS = ["gen_ai.provider.name", "gen_ai.system", "llm.provider", "llm.system", "ai.model.provider"];

/**
 * Normalises one span object. Accepts snake_case (trace_id, start_time_unix_nano) and camelCase
 * (traceId, startTimeUnixNano) keys, attributes as a plain object or as OTLP [{key, value}] pairs, and the shape of the
 * Python SDK's span.to_json(): ids under context and parent_id, written as "0x" and hex (the prefix is dropped, so they
 * match the OTLP form), ISO 8601 start_time and end_time, and status.status_code.
 * Input and output token counts that are not whole numbers from 0 to MAX_TOKEN_COUNT are left out, with a message in
 * `problems`.
 */
export function spanFromRecord(raw: JsonRecord, fallbackTraceId: string, fallbackSpanId: string, problems: string[] = []): ParsedSpan {
  const attrs = readAttributes(raw.attributes, 0, problems);
  const context = isRecord(raw.context) ? raw.context : {};
  const sourceId = nonEmptyString(raw.span_id ?? raw.spanId) ?? hexId(context.span_id);
  const id = sourceId ?? fallbackSpanId;
  const spanName = nonEmptyString(raw.name);
  const { kind, toolName, toolKeys, handoff } = classifySpan(attrs, spanName, id, problems);
  const name = spanName ?? nonEmptyString(attrs["gen_ai.operation.name"]) ?? "span";
  const span: TraceSpan = {
    id,
    kind,
    name,
    startMs: nanosToMs(raw.start_time_unix_nano ?? raw.startTimeUnixNano) ?? isoToMs(raw.start_time),
    endMs: nanosToMs(raw.end_time_unix_nano ?? raw.endTimeUnixNano) ?? isoToMs(raw.end_time),
  };
  const parentId = nonEmptyString(raw.parent_span_id ?? raw.parentSpanId) ?? hexId(raw.parent_id);
  if (parentId !== undefined) span.parentId = parentId;
  const model = firstText(attrs, MODEL_KEYS);
  if (model !== undefined) span.model = model;
  const provider = firstText(attrs, PROVIDER_KEYS);
  if (provider !== undefined) span.provider = provider;
  const inputTokens = usageCount(attrs, INPUT_TOKEN_KEYS, problems);
  if (inputTokens !== undefined) setInputTokens(span, inputTokens, attrs);
  const outputTokens = usageCount(attrs, OUTPUT_TOKEN_KEYS, problems);
  if (outputTokens !== undefined) span.outputTokens = outputTokens;
  const tool = toolName === undefined ? undefined : toolFromAttributes(attrs, toolName, toolKeys ?? GEN_AI_TOOL_KEYS);
  if (tool !== undefined) span.tool = tool.tool;
  const error = errorFrom(attrs["error.type"], raw.status);
  if (error !== null) span.error = error;
  const parsed: ParsedSpan = { traceId: nonEmptyString(raw.trace_id ?? raw.traceId) ?? hexId(context.trace_id) ?? fallbackTraceId, span, idFromSource: sourceId !== undefined };
  if (tool?.unreadArgs !== undefined) parsed.unreadArgs = tool.unreadArgs;
  if (handoff !== undefined) parsed.handoffTo = handoff.toAgent;
  const calls = requestedToolCalls(attrs, problems);
  if (calls.length > 0) parsed.requestedCalls = calls;
  return parsed;
}

/** An id as the Python SDK writes it ("0x" and hex) without the "0x", any other text as it is, else undefined. */
function hexId(v: unknown): string | undefined {
  const text = nonEmptyString(v);
  return text !== undefined && /^0x[0-9a-f]+$/i.test(text) ? text.slice(2) : text;
}

/** The first of `keys` whose attribute is non-empty text. */
function firstText(attrs: JsonRecord, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const text = nonEmptyString(attrs[key]);
    if (text !== undefined) return text;
  }
  return undefined;
}

/**
 * Cache reads and writes, by the name each convention gives them, in the order they are read. Each is a part of the
 * span's input count in its own convention:
 * - OTel GenAI: gen_ai.usage.cache_read.input_tokens and cache_creation.input_tokens.
 * - OpenInference: llm.token_count.prompt_details.cache_read ("prompt tokens successfully retrieved from cache") and
 *   cache_write (openinference-semantic-conventions trace/__init__.py; openinference-instrumentation-openai writes
 *   cached_tokens, which OpenAI counts within prompt_tokens, to cache_read).
 * - OpenLLMetry: gen_ai.usage.cache_read_input_tokens and cache_creation_input_tokens (semconv_ai SpanAttributes, from
 *   v0.38.0). Its Anthropic instrumentation adds both into gen_ai.usage.input_tokens, and its OpenAI instrumentation
 *   writes cached_tokens there, which OpenAI counts within prompt_tokens.
 * - Vercel AI SDK, from ai@6: ai.usage.inputTokenDetails.cacheReadTokens and cacheWriteTokens, and
 *   ai.usage.cachedInputTokens (the same cache reads), beside gen_ai.usage.input_tokens, the total that includes them
 *   (packages/ai generate-text.ts and stream-text.ts; LanguageModelV3Usage in packages/provider). Earlier versions
 *   write no cache counts.
 */
const CACHE_READ_KEYS = [
  "gen_ai.usage.cache_read.input_tokens",
  "llm.token_count.prompt_details.cache_read",
  "gen_ai.usage.cache_read_input_tokens",
  "ai.usage.inputTokenDetails.cacheReadTokens",
  "ai.usage.cachedInputTokens",
];
const CACHE_WRITE_KEYS = ["gen_ai.usage.cache_creation.input_tokens", "llm.token_count.prompt_details.cache_write", "gen_ai.usage.cache_creation_input_tokens", "ai.usage.inputTokenDetails.cacheWriteTokens"];

/** The first of `keys` whose attribute is a valid count (see count). */
function firstCount(attrs: JsonRecord, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = count(attrs[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * Sets inputTokens and the cache parts of it. The parts are clamped so they never add up to more than the input
 * (reads first, then writes), since a span that says otherwise breaks the semconv rule that they are subsets.
 */
function setInputTokens(span: TraceSpan, inputTokens: number, attrs: JsonRecord): void {
  span.inputTokens = inputTokens;
  // The cache counts are parts of the input, so dropping a bad one never lowers a token total; it only prices those
  // tokens at the full input rate. That errs high, so they are dropped without a problem.
  const read = firstCount(attrs, CACHE_READ_KEYS);
  const write = firstCount(attrs, CACHE_WRITE_KEYS);
  if (read !== undefined) span.cacheReadTokens = Math.min(read, inputTokens);
  if (write !== undefined) span.cacheWriteTokens = Math.min(write, inputTokens - (span.cacheReadTokens ?? 0));
}

/**
 * A token count under the first of `keys` that gives one (the current OTel name, the deprecated one, then the other
 * conventions' names), each read as tokenCount reads it. A later name that gives a different count adds a problem.
 */
function usageCount(attrs: JsonRecord, keys: readonly string[], problems: string[]): number | undefined {
  let used: { key: string; value: number } | undefined;
  for (const key of keys) {
    const value = tokenCount(attrs[key], key, problems);
    if (value === undefined) continue;
    if (used === undefined) used = { key, value };
    else if (value !== used.value) problems.push(`${used.key} is ${used.value} but ${DEPRECATED_TOKEN_KEYS.has(key) ? "the deprecated " : ""}${key} is ${value}, so ${used.key} was used`);
  }
  return used?.value;
}

/** A tool span's tool, read from `keys`, and why its arguments could not be read when they could not (they are then left out). */
function toolFromAttributes(attrs: JsonRecord, name: string, keys: ToolKeys): { tool: NonNullable<TraceSpan["tool"]>; unreadArgs?: string } {
  const tool: NonNullable<TraceSpan["tool"]> = { name };
  const callId = firstText(attrs, keys.ids);
  if (callId !== undefined) tool.callId = callId;
  const result = keys.result === undefined ? undefined : attrs[keys.result];
  if (result !== undefined && result !== null) tool.result = resultText(result);
  const args = readArgsFrom(attrs, keys.args);
  if (args === undefined) return { tool };
  if (!args.known) return { tool, unreadArgs: args.reason };
  tool.args = args.value;
  return { tool };
}

const STATUS_ERROR = new Set<unknown>([2, "2", "ERROR", "STATUS_CODE_ERROR"]);

/**
 * error.type when set, else the span status message when the status code is ERROR (2), else null. The status is
 * {code, message} in OTLP and {status_code, description} in the Python SDK's span.to_json().
 */
function errorFrom(errorType: unknown, status: unknown): string | null {
  if (errorType !== undefined && errorType !== null && errorType !== "") return typeof errorType === "string" ? errorType : JSON.stringify(errorType);
  if (isRecord(status) && STATUS_ERROR.has(status.code ?? status.status_code)) return nonEmptyString(status.message) ?? nonEmptyString(status.description) ?? "error";
  return null;
}

/**
 * Attributes as a plain object, from either a plain object or OTLP [{key, value: AnyValue}] pairs. OTLP forbids a key
 * twice in one list. When a key comes again with a different value, the last value is used and a message goes into
 * `problems`, since markscheme cannot tell which value is right. A repeat with the same value is harmless and kept once.
 */
export function readAttributes(v: unknown, depth = 0, problems?: string[]): JsonRecord {
  if (isRecord(v)) return v;
  const out: JsonRecord = {};
  if (!Array.isArray(v)) return out;
  const clashes = new Set<string>();
  for (const kv of v) {
    if (!isRecord(kv) || typeof kv.key !== "string") continue;
    const value = anyValue(kv.value, depth, problems);
    if (Object.hasOwn(out, kv.key) && !sameValue(out[kv.key], value)) clashes.add(kv.key);
    out[kv.key] = value;
  }
  for (const key of clashes) problems?.push(`attribute ${quote(key)} is given more than once with different values, so the last one was used`);
  return out;
}

/** True when two decoded values are equal. Values nested too deep to compare count as different. */
function sameValue(a: unknown, b: unknown): boolean {
  const first = jsonFingerprint(a);
  return first !== null && first === jsonFingerprint(b);
}

/**
 * Decodes an OTLP AnyValue: {stringValue}, {intValue} (a decimal string in OTLP/JSON), {doubleValue},
 * {boolValue}, {bytesValue} (base64, kept as text), {arrayValue: {values}} and {kvlistValue: {values}}.
 * An empty or unknown value is null. A list or key-value list nested more than MAX_JSON_DEPTH levels deep becomes
 * TOO_DEEP_MARKER, so a hostile value cannot overflow the stack. A key-value list that gives a key twice with different
 * values adds a message to `problems` (see readAttributes).
 */
export function anyValue(v: unknown, depth = 0, problems?: string[]): unknown {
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
    return Array.isArray(values) ? values.map((x) => anyValue(x, depth + 1, problems)) : [];
  }
  if (isRecord(v.kvlistValue)) return readAttributes(v.kvlistValue.values, depth + 1, problems);
  return null;
}
