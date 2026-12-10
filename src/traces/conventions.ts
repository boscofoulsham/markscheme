// Span kinds from instrumentations that do not set gen_ai.operation.name. Each is read only from the attribute names
// and values its own docs or source define, so a span is classified on what it says, never on a guess:
// - Vercel AI SDK telemetry (the only format before AI SDK 7, and its LegacyOpenTelemetry format from 7 on), from
//   ai.operationId, the span name, or the first word of operation.name (which adds the functionId after a space):
//   ai.generateText.doGenerate, ai.streamText.doStream, ai.generateObject.doGenerate and ai.streamObject.doStream are LLM
//   calls; ai.toolCall is a tool call (ai.toolCall.name, .id, .args, .result); ai.generateText, ai.streamText,
//   ai.generateObject and ai.streamObject are the whole call, whose ai.usage.* repeats the usage of its steps, so they
//   are agent spans; the embedding spans are other spans. Source: ai-sdk.dev/v5/docs/ai-sdk-core/telemetry.
// - OpenInference: openinference.span.kind LLM is an LLM call, TOOL a tool call (tool.name, tool_call.id,
//   tool_call.function.arguments), AGENT an agent span, and CHAIN, RETRIEVER, RERANKER, EMBEDDING, GUARDRAIL, EVALUATOR
//   and PROMPT other spans. DECISION and UNKNOWN give no kind. Source: the OpenInferenceSpanKindValues and
//   SpanAttributes of openinference-semantic-conventions.
// - OpenLLMetry (Traceloop): llm.request.type chat or completion is an LLM call, embedding or rerank an other span;
//   traceloop.span.kind tool is a tool call named by traceloop.entity.name (its traceloop.entity.input wraps the
//   arguments in {args, kwargs}, so they count as not recorded), agent and workflow are agent spans and task an other
//   span. unknown gives no kind. Source: opentelemetry-semantic-conventions-ai (semconv_ai) and the traceloop-sdk
//   decorators.
// Values match in any letter case. A span that none of these classifies, and that has no gen_ai.operation.name, is
// checked for signs of a call it would hide (see unclassifiedEvidence).

import type { SpanKind } from "../types.ts";
import { nonEmptyString, type JsonRecord } from "./json.ts";

/** Where a convention keeps a tool call's name, id, arguments and result. Arguments and result are left out when it has none that can be read as such. */
export interface ToolKeys {
  name: string;
  ids: readonly string[];
  args?: string;
  result?: string;
}

/** The OTel GenAI semconv tool attributes. */
export const GEN_AI_TOOL_KEYS: ToolKeys = { name: "gen_ai.tool.name", ids: ["gen_ai.tool.call.id"], args: "gen_ai.tool.call.arguments", result: "gen_ai.tool.call.result" };

const VERCEL_TOOL_KEYS: ToolKeys = { name: "ai.toolCall.name", ids: ["ai.toolCall.id"], args: "ai.toolCall.args", result: "ai.toolCall.result" };
const OPENINFERENCE_TOOL_KEYS: ToolKeys = { name: "tool.name", ids: ["tool_call.id", "tool.id"], args: "tool_call.function.arguments", result: "output.value" };
const TRACELOOP_TOOL_KEYS: ToolKeys = { name: "traceloop.entity.name", ids: [] };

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
