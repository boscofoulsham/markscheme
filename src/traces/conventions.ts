// Span kinds from instrumentations that do not set gen_ai.operation.name. Each is read only from the attribute names
// and values its own docs or source define, so a span is classified on what it says, never on a guess:
// - Vercel AI SDK telemetry (the only format before AI SDK 7, and its LegacyOpenTelemetry format from 7 on), from
//   ai.operationId, the span name, or the first word of operation.name (which adds the functionId after a space):
//   ai.generateText.doGenerate, ai.streamText.doStream, ai.generateObject.doGenerate and ai.streamObject.doStream are LLM
//   calls; ai.toolCall is a tool call (ai.toolCall.name, .id, .args, .result); ai.generateText, ai.streamText,
//   ai.generateObject and ai.streamObject are the whole call, whose ai.usage.* repeats the usage of its steps, so they
//   are agent spans; the embedding spans are other spans. Source: ai-sdk.dev/v5/docs/ai-sdk-core/telemetry.
// - OpenInference: openinference.span.kind LLM is an LLM call, TOOL a tool call (tool.name, tool_call.id or tool.id,
//   output.value), AGENT an agent span, and CHAIN, RETRIEVER, RERANKER, EMBEDDING, GUARDRAIL, EVALUATOR and PROMPT other
//   spans. DECISION and UNKNOWN give no kind. Source: the OpenInferenceSpanKindValues and SpanAttributes of
//   openinference-semantic-conventions, and spec/general/span-kinds.md.
//   A TOOL span's arguments are its input.value (see openInferenceInput). The core tracer's @tracer.tool, the
//   openai-agents, LangChain, Agno, AutoGen AgentChat, pydantic-ai, Google ADK and Strands instrumentations, and the
//   JS GenAI and Vercel converters all write them there, with input.mime_type application/json. AG2 and AgentSpec write
//   them to tool_call.function.arguments on the TOOL span instead, so that is read next. tool.parameters is never read:
//   the spec defines it as "the parameters definition for invoking the tool". The core tracer, openai-agents,
//   LlamaIndex and CrewAI write the tool's JSON schema there, and smolagents and AG2 its parameter types, which must
//   not be compared as if they were the call's arguments. (Most instrumentations that write the call's arguments to
//   tool.parameters, such as Agno and pydantic-ai, write them to input.value too.) Source, at
//   github.com/Arize-ai/openinference: openinference-instrumentation _tracers.py (_tool_context,
//   _infer_tool_parameters), openinference-instrumentation-openai-agents _processor.py
//   (_get_attributes_from_function_span_data), and openinference-instrumentation-ag2 _wrappers.py
//   (_ToolWrapper._attributes).
//   openinference-instrumentation-openai-agents writes an openai-agents handoff as a TOOL span with no tool.name and no
//   call id: the span is named "handoff to <to_agent>", input.value is from_agent and output.value to_agent
//   (_processor.py: _get_span_kind maps HandoffSpanData to TOOL, _get_span_name, and on_span_end). The model asked
//   for the handoff as a call to a tool that openai-agents names transfer_to_<agent name>, made safe for function
//   calling (agents/handoffs/__init__.py: Handoff.default_tool_name; agents/util/_transforms.py:
//   transform_string_function_style), unless the app set tool_name_override. The instrumentation leaves that name out
//   on purpose, since an override would not match a rebuilt one. So such a span counts as a call to the default name
//   (see openAiAgentsHandoff), and links.ts requires a model request of that name to confirm it.
// - OpenLLMetry (Traceloop): llm.request.type chat or completion is an LLM call, embedding or rerank an other span;
//   traceloop.span.kind tool is a tool call named by traceloop.entity.name, agent and workflow are agent spans and task
//   an other span. unknown gives no kind. Source: opentelemetry-semantic-conventions-ai (semconv_ai) and the
//   traceloop-sdk decorators. A tool span's arguments are read from the two wrappers OpenLLMetry puts them in (see
//   unwrapTraceloopInput).
// Values match in any letter case. A span that none of these classifies, and that has no gen_ai.operation.name, is
// checked for signs of a call it would hide (see unclassifiedEvidence).

import type { SpanKind } from "../types.ts";
import { isRecord, nonEmptyString, readToolArgs, type JsonRecord, type ToolArgs } from "./json.ts";

/**
 * One attribute that may hold a tool call's arguments, and how to read them from its value (the span's other
 * attributes may say how). `read` gives undefined when the attribute does not hold the arguments.
 */
export interface ArgsSource {
  key: string;
  read: (value: unknown, attrs: JsonRecord) => ToolArgs | undefined;
}

/** Where a convention keeps a tool call's name, id, arguments and result. The result is left out when it has none. */
export interface ToolKeys {
  name: string;
  ids: readonly string[];
  /** The attributes that may hold the arguments, in the order they are read (see readArgsFrom). Empty when there are none. */
  args: readonly ArgsSource[];
  result?: string;
}

/** Arguments as the attribute holds them: unknown when it is text but not JSON (see readToolArgs), undefined when unset. */
function recorded(value: unknown): ToolArgs | undefined {
  return value === undefined || value === null ? undefined : readToolArgs(value);
}

/** The MIME type in an attribute, in lower case and without parameters, or undefined when it gives none. */
function mimeType(value: unknown): string | undefined {
  const text = nonEmptyString(value);
  const type = text?.split(";")[0]?.trim().toLowerCase();
  return type === "" ? undefined : type;
}

/**
 * An OpenInference TOOL span's input.value as arguments. With input.mime_type application/json it is read as JSON, and
 * text that is not JSON (cut off, or a Python dict written as text) is unknown. With no input.mime_type
 * it is the arguments only when it holds a JSON object (Pipecat sets no type). With any other type it is text, such as
 * the bare value LangChain records for a tool with one text argument, or the agent name of an openai-agents handoff, so
 * it is not the arguments.
 */
function openInferenceInput(value: unknown, attrs: JsonRecord): ToolArgs | undefined {
  const args = recorded(value);
  const mime = mimeType(attrs["input.mime_type"]);
  if (args === undefined || mime === "application/json") return args;
  return mime === undefined && args.known && isRecord(args.value) ? args : undefined;
}

/** True when an object has exactly these keys. */
function hasExactKeys(v: JsonRecord, keys: readonly string[]): boolean {
  return Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}

/**
 * The arguments inside one of the two wrappers OpenLLMetry records a tool call's input in, or undefined for any other
 * value (that is not read, since it may be anything: Agno sends the bare arguments, MCP {tool_name, arguments}):
 * - {args, kwargs}: the Python call's positional and keyword arguments (traceloop-sdk decorators/base.py
 *   _handle_span_input, for @tool; LlamaIndex utils.py process_request). With no positional arguments the keyword
 *   arguments are the call's arguments. Positional ones have no parameter names, so the arguments are unknown.
 * - {input_str, tags, metadata, inputs, kwargs}: LangChain's on_tool_start callback (opentelemetry-instrumentation-
 *   langchain callback_handler.py), whose inputs is the tool's input object, or null for a tool given text, which is
 *   unknown. Its kwargs are the callback's options, not the tool's arguments.
 * Source: github.com/traceloop/openllmetry.
 */
function unwrapTraceloopInput(v: unknown): ToolArgs | undefined {
  if (!isRecord(v)) return undefined;
  if (hasExactKeys(v, ["args", "kwargs"]) && Array.isArray(v.args) && isRecord(v.kwargs)) {
    if (v.args.length === 0) return { known: true, value: v.kwargs };
    return { known: false, reason: `holds ${v.args.length} positional argument${v.args.length === 1 ? "" : "s"}, whose parameter names are not recorded` };
  }
  if (hasExactKeys(v, ["input_str", "tags", "metadata", "inputs", "kwargs"])) {
    return isRecord(v.inputs) ? { known: true, value: v.inputs } : { known: false, reason: "holds LangChain's tool input as text (input_str) only" };
  }
  return undefined;
}

/** traceloop.entity.input as arguments: the arguments inside its wrapper (see unwrapTraceloopInput). */
function traceloopInput(value: unknown): ToolArgs | undefined {
  const args = recorded(value);
  return args === undefined || !args.known ? args : unwrapTraceloopInput(args.value);
}

/**
 * gen_ai.tool.call.arguments as arguments. OpenLLMetry's LangChain instrumentation (marked by traceloop.span.kind tool)
 * copies its whole callback wrapper there, so on such a span the wrapper is unwrapped (see unwrapTraceloopInput).
 */
function genAiArguments(value: unknown, attrs: JsonRecord): ToolArgs | undefined {
  const args = recorded(value);
  if (args === undefined || !args.known || nonEmptyString(attrs["traceloop.span.kind"])?.toLowerCase() !== "tool") return args;
  return unwrapTraceloopInput(args.value) ?? args;
}

/**
 * A tool call's arguments from the first of `sources` that gives readable ones. When none does, the first that gave
 * unreadable ones, with why (worded as "<attribute> <reason>"), or undefined when no source holds them.
 */
export function readArgsFrom(attrs: JsonRecord, sources: readonly ArgsSource[]): ToolArgs | undefined {
  let unread: string | undefined;
  for (const source of sources) {
    const args = source.read(attrs[source.key], attrs);
    if (args?.known === true) return args;
    if (args !== undefined) unread ??= `${source.key} ${args.reason}`;
  }
  return unread === undefined ? undefined : { known: false, reason: unread };
}

/** The OTel GenAI semconv tool attributes. */
export const GEN_AI_TOOL_KEYS: ToolKeys = { name: "gen_ai.tool.name", ids: ["gen_ai.tool.call.id"], args: [{ key: "gen_ai.tool.call.arguments", read: genAiArguments }], result: "gen_ai.tool.call.result" };

const VERCEL_TOOL_KEYS: ToolKeys = { name: "ai.toolCall.name", ids: ["ai.toolCall.id"], args: [{ key: "ai.toolCall.args", read: recorded }], result: "ai.toolCall.result" };
export const OPENINFERENCE_TOOL_KEYS: ToolKeys = {
  name: "tool.name",
  ids: ["tool_call.id", "tool.id"],
  args: [
    { key: "input.value", read: openInferenceInput },
    { key: "tool_call.function.arguments", read: recorded },
  ],
  result: "output.value",
};
/** An openai-agents handoff read from its OpenInference TOOL span: the agent it moved to and the tool name it counts as. */
export interface Handoff {
  toAgent: string;
  toolName: string;
}

/** The name openinference-instrumentation-openai-agents gives a handoff span whose target agent is known. Group 1 is the agent. */
const HANDOFF_SPAN_NAME = /^handoff to (.+)$/s;

/**
 * An openai-agents handoff, from a span named "handoff to <agent>" whose output.value is that same agent, or undefined
 * for any other span. Call it only for an OpenInference TOOL span with no tool name (see the source notes above).
 */
export function openAiAgentsHandoff(attrs: JsonRecord, spanName: string | undefined): Handoff | undefined {
  const toAgent = spanName === undefined ? undefined : HANDOFF_SPAN_NAME.exec(spanName)?.[1];
  if (toAgent === undefined || attrs["output.value"] !== toAgent) return undefined;
  return { toAgent, toolName: defaultHandoffToolName(toAgent) };
}

/**
 * The tool name openai-agents gives a handoff to an agent when the app sets none: "transfer_to_" and the agent name,
 * with every character other than an ASCII letter, digit or underscore made "_", then in lower case
 * (Handoff.default_tool_name and transform_string_function_style). The u flag makes a character outside the Basic
 * Multilingual Plane one "_", as Python's re does.
 */
export function defaultHandoffToolName(agentName: string): string {
  return `transfer_to_${agentName}`.replace(/[^A-Za-z0-9_]/gu, "_").toLowerCase();
}

const TRACELOOP_TOOL_KEYS: ToolKeys = { name: "traceloop.entity.name", ids: [], args: [{ key: "traceloop.entity.input", read: traceloopInput }] };

/** One convention's reading of a span: the kind, what gave it (worded for a message), and for a tool call its keys. */
export interface ConventionMark {
  kind: SpanKind;
  by: string;
  toolKeys?: ToolKeys;
}

/** A convention attribute (or the span name) and the kind each of its values marks, keyed by the value in lower case. */
interface Vocabulary {
  kinds: Record<string, SpanKind>;
  toolKeys?: ToolKeys;
}

const VERCEL: Vocabulary = {
  kinds: {
    "ai.generatetext.dogenerate": "llm",
    "ai.streamtext.dostream": "llm",
    "ai.generateobject.dogenerate": "llm",
    "ai.streamobject.dostream": "llm",
    "ai.toolcall": "tool",
    "ai.generatetext": "agent",
    "ai.streamtext": "agent",
    "ai.generateobject": "agent",
    "ai.streamobject": "agent",
    "ai.embed": "other",
    "ai.embed.doembed": "other",
    "ai.embedmany": "other",
    "ai.embedmany.doembed": "other",
  },
  toolKeys: VERCEL_TOOL_KEYS,
};

const OPENINFERENCE: Vocabulary = {
  kinds: { llm: "llm", tool: "tool", agent: "agent", chain: "other", retriever: "other", reranker: "other", embedding: "other", guardrail: "other", evaluator: "other", prompt: "other" },
  toolKeys: OPENINFERENCE_TOOL_KEYS,
};

const TRACELOOP_SPAN_KIND: Vocabulary = { kinds: { tool: "tool", agent: "agent", workflow: "agent", task: "other" }, toolKeys: TRACELOOP_TOOL_KEYS };
const LLM_REQUEST_TYPE: Vocabulary = { kinds: { chat: "llm", completion: "llm", embedding: "other", rerank: "other" } };

/** Longest value quoted in a message. */
const MAX_QUOTED = 100;

function quoted(v: string): string {
  return JSON.stringify(v.length > MAX_QUOTED ? `${v.slice(0, MAX_QUOTED)}...` : v);
}

/** The mark a value gives in a vocabulary, or undefined when it is not text or not one of its values. */
function markFrom(vocabulary: Vocabulary, value: unknown, by: (v: string) => string): ConventionMark | undefined {
  const text = nonEmptyString(value);
  if (text === undefined || !Object.hasOwn(vocabulary.kinds, text.toLowerCase())) return undefined;
  const kind = vocabulary.kinds[text.toLowerCase()] as SpanKind;
  const mark: ConventionMark = { kind, by: by(text) };
  if (kind === "tool" && vocabulary.toolKeys !== undefined) mark.toolKeys = vocabulary.toolKeys;
  return mark;
}

/** The first word of an attribute value, so "ai.toolCall my-function" gives "ai.toolCall". */
function firstWord(v: unknown): string | undefined {
  return typeof v === "string" ? v.trim().split(/\s+/)[0] : undefined;
}

/**
 * Every mark the conventions above give a span, in this order: Vercel AI SDK (ai.operationId, span name, operation.name),
 * OpenInference, then OpenLLMetry (traceloop.span.kind, llm.request.type). Empty when none applies.
 */
export function conventionMarks(attrs: JsonRecord, spanName: string | undefined): ConventionMark[] {
  const found = [
    markFrom(VERCEL, attrs["ai.operationId"], (v) => `ai.operationId ${quoted(v)}`),
    markFrom(VERCEL, spanName, (v) => `the span name ${quoted(v)}`),
    markFrom(VERCEL, firstWord(attrs["operation.name"]), (v) => `operation.name ${quoted(v)}`),
    markFrom(OPENINFERENCE, attrs["openinference.span.kind"], (v) => `openinference.span.kind ${quoted(v)}`),
    markFrom(TRACELOOP_SPAN_KIND, attrs["traceloop.span.kind"], (v) => `traceloop.span.kind ${quoted(v)}`),
    markFrom(LLM_REQUEST_TYPE, attrs["llm.request.type"], (v) => `llm.request.type ${quoted(v)}`),
  ];
  return found.filter((m): m is ConventionMark => m !== undefined);
}

/** "llm", "tool", or "none" for a kind that is neither: the part of a kind that the checks count. */
export function callClass(kind: SpanKind): "llm" | "tool" | "none" {
  return kind === "llm" || kind === "tool" ? kind : "none";
}

/** A kind as a message gives it: "an LLM call", "a tool call", or "neither an LLM call nor a tool call". */
export function kindText(kind: SpanKind): string {
  const c = callClass(kind);
  return c === "llm" ? "an LLM call" : c === "tool" ? "a tool call" : "neither an LLM call nor a tool call";
}

/** Attribute prefixes of token counts, in the conventions above and the OTel GenAI semconv. */
const TOKEN_PREFIXES = ["gen_ai.usage.", "ai.usage.", "llm.token_count.", "llm.usage."];
/** Attributes that name the model of an LLM call. */
const MODEL_KEYS = ["gen_ai.request.model", "gen_ai.response.model", "llm.model_name", "ai.model.id", "ai.response.model"];
/** Attributes that name a tool call or give its id (gen_ai.tool.name makes a tool call on its own, so it is not here). */
const TOOL_KEYS = ["ai.toolCall.name", "ai.toolCall.id", "tool.name", "tool_call.id", "tool_call.function.name", "gen_ai.tool.call.id"];
/**
 * Attribute prefixes that mark an ordinary span of the OTel semconv (HTTP, database, RPC, messaging), whose span name is
 * a route or a statement and so says nothing about tool calls.
 */
const ORDINARY_PREFIXES = ["http.", "url.", "db.", "rpc.", "messaging."];

/** The words of a span name in lower case, split at anything that is not a letter or digit and where camelCase turns. */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== "");
}

function isPresent(v: unknown): boolean {
  return v !== undefined && v !== null && v !== "";
}

/**
 * The signs of an LLM or tool call on a span that nothing classified, worded for a message, or [] when there are none:
 * a token count (any gen_ai.usage.*, ai.usage.*, llm.token_count.* or llm.usage.* attribute), a model name, a tool name
 * or call id attribute, or a span name with the word "tool" in it (as in ai.toolCall, run_tool or lookup.tool). The
 * span name is not read on a span with HTTP, URL, database, RPC or messaging attributes, whose name is a route such
 * as "GET /tool/{id}". At most three signs are given.
 */
export function unclassifiedEvidence(attrs: JsonRecord, spanName: string | undefined): string[] {
  const keys = Object.keys(attrs).filter((k) => isPresent(attrs[k]));
  const signs = [
    ...keys.filter((k) => TOKEN_PREFIXES.some((p) => k.startsWith(p))),
    ...MODEL_KEYS.filter((k) => keys.includes(k)),
    ...TOOL_KEYS.filter((k) => keys.includes(k)),
  ];
  const ordinary = keys.some((k) => ORDINARY_PREFIXES.some((p) => k.startsWith(p)));
  const toolName = spanName !== undefined && !ordinary && nameWords(spanName).includes("tool");
  const shown = signs.slice(0, toolName ? 2 : 3);
  if (toolName) shown.push(`the span name ${quoted(spanName)}`);
  return shown;
}
