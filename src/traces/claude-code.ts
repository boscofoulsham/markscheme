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
// - Lines with model "<synthetic>" or isApiErrorMessage: true are not model calls and are skipped.
// - Within a file, a line that repeats a message id or tool_use id is merged into the span with that id, so a re-sent
//   line is never counted twice. The same span in two files (a copied transcript, say) is caught when the files are loaded (dedupe.ts).

import type { TraceSpan } from "../types.ts";
import { addTokens, describeValue, isoToMs, isRecord, MAX_TOKEN_COUNT, nonEmptyString, readToolName, resultText, tokenCount, truncateText, UNNAMED_TOOL, type JsonRecord } from "./json.ts";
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
    if (line.isApiErrorMessage === true) return [];
    const message = line.message;
    if (!isRecord(message)) return ["assistant line has no message object"];
    if (message.model === "<synthetic>") return [];
    const ts = isoToMs(line.timestamp);
    const sourceId = nonEmptyString(message.id) ?? nonEmptyString(line.uuid);
    const messageId = sourceId ?? `message-${++this.#unnamed}`;
    const llm = this.#llmSpan(messageId, sourceId !== undefined, message, line, ts);
    const problems: string[] = [];
    if (isRecord(message.usage)) setUsage(llm, message.usage, problems);
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (isRecord(block) && block.type === "tool_use") this.#addToolUse(block, messageId, line, ts, problems);
      }
    }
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

  /** A tool_use block whose name cannot be read counts as a call to UNNAMED_TOOL, with a problem naming its id. */
  #addToolUse(block: JsonRecord, messageId: string, line: JsonRecord, ts: number | null, problems: string[]): void {
    const sourceId = nonEmptyString(block.id);
    const id = sourceId ?? `tool-${++this.#unnamed}`;
    if (this.#toolById.has(id)) return;
    const readable = readToolName(block.name);
    if (readable === undefined) {
      const got = block.name === undefined ? "none" : describeValue(block.name);
      problems.push(`tool_use ${JSON.stringify(truncateText(id, 100))} has no readable name (got ${got}), so it was counted as a call to an unnamed tool`);
    }
    const name = readable ?? UNNAMED_TOOL;
    const tool: NonNullable<TraceSpan["tool"]> = { name, callId: id };
    if (block.input !== undefined) tool.args = block.input;
    const span: TraceSpan = { id, parentId: messageId, kind: "tool", name: `execute_tool ${name}`, startMs: ts, endMs: null, tool };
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
