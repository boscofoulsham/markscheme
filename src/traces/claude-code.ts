// Claude Code session transcripts (~/.claude/projects/<project>/<session>.jsonl) and Agent SDK
// stream-json lines, normalised to TraceSpan. Only assistant and user lines carry spans; every other
// line type (system, result, attachment, summary, queue-operation, cost-state, ...) is skipped.
//
// - Each distinct assistant message.id becomes one "llm" span. One API response can be split over
//   several lines that repeat the same usage, so the last line's usage for an id is used, never a sum.
// - Token counts follow OTel: input tokens include cache creation and cache read tokens. Those two are also kept
//   as cacheWriteTokens and cacheReadTokens, so cost estimates can price them at the cache rates.
// - Each tool_use block becomes a "tool" span, paired with the user line's tool_result by tool_use_id. A block whose
//   name is missing, blank or not text counts as a call to UNNAMED_TOOL, with a problem, so tool-not-called cannot pass.
// - Lines with model "<synthetic>" or isApiErrorMessage: true are written by Claude Code, not by the model, so they
//   give no "llm" span and no tokens. They should hold no tool_use block. If one does, the call is still counted (a
//   ban or a budget sees it) and a problem is recorded, because markscheme cannot tell whether the tool really ran.
// - Within a file, a line that repeats a message id is merged into the "llm" span with that id (its usage replaces the
//   earlier usage), so a re-sent line is never counted twice. A tool_use block that repeats an id keeps the first
//   copy. If the repeat has the same name and input it is dropped silently; if not, it is dropped with a problem, since
//   one of the two copies is wrong. The same span in two files (a copied transcript, say) is caught when the files are
//   loaded (dedupe.ts).

import type { TraceSpan } from "../types.ts";
import { addTokens, describeValue, isoToMs, isRecord, jsonFingerprint, MAX_TOKEN_COUNT, nonEmptyString, readToolName, resultText, tokenCount, truncateText, UNNAMED_TOOL, type JsonRecord } from "./json.ts";
import type { ParsedSpan } from "./otel.ts";

/** True when a parsed JSON line looks like a transcript or stream-json line. */
export function isTranscriptLine(v: JsonRecord): boolean {
  return typeof v.type === "string";
}

export class TranscriptCollector {
  readonly #fallbackTraceId: string;
  readonly #spans: ParsedSpan[] = [];
  readonly #llmById = new Map<string, TraceSpan>();
  readonly #toolById = new Map<string, TraceSpan>();
  /** Fingerprint of the first tool_use block with each id; null when it cannot be compared safely. */
  readonly #toolPrints = new Map<string, string | null>();
  #unnamed = 0;

  constructor(fallbackTraceId: string) {
    this.#fallbackTraceId = fallbackTraceId;
  }

  /** Spans in the order they first appeared. */
  spans(): ParsedSpan[] {
    return [...this.#spans];
  }

  /** Reads one line. Returns problems (empty when the line was used or skipped on purpose). */
  add(line: JsonRecord): string[] {
    if (line.type === "assistant") return this.#addAssistant(line);
    if (line.type === "user") return this.#addUser(line);
    return [];
  }

  #addAssistant(line: JsonRecord): string[] {
    const message = line.message;
    const notModel = notModelCall(line);
    if (!isRecord(message)) return notModel === undefined ? ["assistant line has no message object"] : [];
    const ts = isoToMs(line.timestamp);
    const toolUses = Array.isArray(message.content) ? message.content.filter((b): b is JsonRecord => isRecord(b) && b.type === "tool_use") : [];
    if (notModel !== undefined) return this.#addNotModelToolUses(notModel, toolUses, line, ts);
    const problems: string[] = [];
    const sourceId = nonEmptyString(message.id) ?? nonEmptyString(line.uuid);
    const messageId = sourceId ?? `message-${++this.#unnamed}`;
    const llm = this.#llmSpan(messageId, sourceId !== undefined, message, line, ts);
    if (isRecord(message.usage)) setUsage(llm, message.usage, problems);
    for (const block of toolUses) this.#addToolUse(block, messageId, line, ts, problems);
    return problems;
  }

  /**
   * A line that is not a model call (`notModel` says why) gives no "llm" span. Its tool_use blocks, which it should not
   * have, are still counted so bans and budgets see them, with a problem because they may never have run.
   */
  #addNotModelToolUses(notModel: string, toolUses: readonly JsonRecord[], line: JsonRecord, ts: number | null): string[] {
    const problems: string[] = [];
    if (toolUses.length === 0) return problems;
    for (const block of toolUses) this.#addToolUse(block, undefined, line, ts, problems);
    const counted = toolUses.length === 1 ? "it was counted as a tool call" : "they were counted as tool calls";
    problems.push(`${notModel} holds ${plural(toolUses.length, "tool_use block")}, which only a model call should have, so ${counted} that may not have run`);
    return problems;
  }

  #llmSpan(messageId: string, idFromSource: boolean, message: JsonRecord, line: JsonRecord, ts: number | null): TraceSpan {
    const existing = this.#llmById.get(messageId);
    if (existing) {
      if (ts !== null) existing.endMs = ts;
      return existing;
    }
    const model = nonEmptyString(message.model);
    const span: TraceSpan = { id: messageId, kind: "llm", name: model ? `chat ${model}` : "chat", startMs: ts, endMs: ts, provider: "anthropic" };
    if (model !== undefined) span.model = model;
    this.#llmById.set(messageId, span);
    this.#spans.push({ traceId: this.#traceId(line), span, idFromSource });
    return span;
  }

  /**
   * Adds a tool span for a tool_use block. A block whose name cannot be read counts as a call to UNNAMED_TOOL, with a
   * problem naming its id. A block that repeats an earlier id is not counted again: silently when its name and input
   * match the first copy, with a problem when they do not. `messageId` is left out for a line that is not a model call.
   */
  #addToolUse(block: JsonRecord, messageId: string | undefined, line: JsonRecord, ts: number | null, problems: string[]): void {
    const sourceId = nonEmptyString(block.id);
    const id = sourceId ?? `tool-${++this.#unnamed}`;
    const print = toolUsePrint(block);
    if (this.#toolPrints.has(id)) {
      const first = this.#toolPrints.get(id);
      if (print === null || print !== first) problems.push(`tool_use ${quoteId(id)} repeats an earlier tool_use id with a different name or input, so only the first copy was kept`);
      return;
    }
    this.#toolPrints.set(id, print);
    const readable = readToolName(block.name);
    if (readable === undefined) {
      const got = block.name === undefined ? "none" : describeValue(block.name);
      problems.push(`tool_use ${quoteId(id)} has no readable name (got ${got}), so it was counted as a call to an unnamed tool`);
    }
    const name = readable ?? UNNAMED_TOOL;
    const tool: NonNullable<TraceSpan["tool"]> = { name, callId: id };
    if (block.input !== undefined) tool.args = block.input;
    const span: TraceSpan = { id, kind: "tool", name: `execute_tool ${name}`, startMs: ts, endMs: null, tool };
    if (messageId !== undefined) span.parentId = messageId;
    this.#toolById.set(id, span);
    this.#spans.push({ traceId: this.#traceId(line), span, idFromSource: sourceId !== undefined });
  }

  #addUser(line: JsonRecord): string[] {
    const content = isRecord(line.message) ? line.message.content : undefined;
    if (!Array.isArray(content)) return [];
    const ts = isoToMs(line.timestamp);
    const problems: string[] = [];
    for (const block of content) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      const id = nonEmptyString(block.tool_use_id);
      const span = id === undefined ? undefined : this.#toolById.get(id);
      if (span === undefined || span.tool === undefined) {
        problems.push(`tool_result for unknown tool_use id ${JSON.stringify(truncateText(id ?? "", 80))} was ignored`);
        continue;
      }
      if (ts !== null) span.endMs = ts;
      const text = contentText(block.content);
      span.tool.result = resultText(text);
      if (block.is_error === true) span.error = text === "" ? "tool error" : truncateText(text);
    }
    return problems;
  }

  #traceId(line: JsonRecord): string {
    return nonEmptyString(line.sessionId) ?? nonEmptyString(line.session_id) ?? this.#fallbackTraceId;
  }
}

/** What makes a line not a model call, worded to start a problem, or undefined for a model call. */
function notModelCall(line: JsonRecord): string | undefined {
  if (line.isApiErrorMessage === true) return "an API error line (isApiErrorMessage: true)";
  if (isRecord(line.message) && line.message.model === "<synthetic>") return 'a "<synthetic>" line';
  return undefined;
}

/**
 * A digest of a tool_use block's name and input, so equal digests mean the same call. Input nested too deep to compare
 * in full gives null, which never matches, so a repeat of it is treated as different (as in dedupe.ts).
 */
function toolUsePrint(block: JsonRecord): string | null {
  return jsonFingerprint({ name: block.name ?? null, input: block.input ?? null });
}

function quoteId(id: string): string {
  return JSON.stringify(truncateText(id, 100));
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/**
 * Messages API usage: input_tokens is uncached input only, so the cache counts are added to make the OTel total.
 * Counts that are not whole numbers from 0 to MAX_TOKEN_COUNT are left out, and a total over it is capped, each with a
 * message in `problems`.
 */
function setUsage(span: TraceSpan, usage: JsonRecord, problems: string[]): void {
  const input = tokenCount(usage.input_tokens, "usage.input_tokens", problems);
  const cacheWrite = tokenCount(usage.cache_creation_input_tokens, "usage.cache_creation_input_tokens", problems);
  const cacheRead = tokenCount(usage.cache_read_input_tokens, "usage.cache_read_input_tokens", problems);
  if (input !== undefined) {
    span.inputTokens = addTokens(addTokens(input, cacheWrite ?? 0), cacheRead ?? 0);
    if (span.inputTokens === MAX_TOKEN_COUNT) problems.push(`usage input tokens add up to ${MAX_TOKEN_COUNT} or more, so the count was capped there`);
    if (cacheRead !== undefined) span.cacheReadTokens = cacheRead;
    if (cacheWrite !== undefined) span.cacheWriteTokens = Math.min(cacheWrite, span.inputTokens - (span.cacheReadTokens ?? 0));
  }
  const output = tokenCount(usage.output_tokens, "usage.output_tokens", problems);
  if (output !== undefined) span.outputTokens = output;
}

/** tool_result content is a string or a list of blocks; text blocks are kept, others become "[type]". */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined || content === null ? "" : JSON.stringify(content);
  return content
    .map((b) => (isRecord(b) && b.type === "text" && typeof b.text === "string" ? b.text : `[${isRecord(b) && typeof b.type === "string" ? b.type : "block"}]`))
    .join("\n");
}
