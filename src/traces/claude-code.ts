// Claude Code session transcripts (~/.claude/projects/<project>/<session>.jsonl) and Agent SDK
// stream-json lines, normalised to TraceSpan. Assistant and user lines carry the spans. An Agent SDK result line with
// is_error: true gives an errored "agent" span (see #addFailedResult); any other result line, and every other line type
// (system, attachment, summary, queue-operation, cost-state, ...), is skipped.
//
// - Each distinct assistant message.id becomes one "llm" span. One API response can be split over
//   several lines that repeat the same usage, so the last line's usage for an id is used, never a sum.
// - Token counts follow OTel: input tokens include cache creation and cache read tokens. Those two are also kept
//   as cacheWriteTokens and cacheReadTokens, so cost estimates can price them at the cache rates.
// - Each tool_use block becomes a "tool" span, paired with the user line's tool_result by tool_use_id. A block whose
//   name is missing, blank or not text counts as a call to UNNAMED_TOOL, with a problem, so tool-not-called cannot pass.
// - server_tool_use and mcp_tool_use blocks (tools the API runs itself, such as web_search, and MCP connector tools)
//   are tool calls too, named by the block's name. They ran within the same response: their result is a block in the
//   same message (web_search_tool_result, mcp_tool_result, ...), paired by tool_use_id, and no user line repeats them.
// - Subagents: lines with an agentId (Claude Code subagent transcripts) or a parent_tool_use_id (Agent SDK) are read
//   like any other line, so the subagent's calls and tokens count for the run. A tool_result line whose toolUseResult
//   is a subagent rollup asks the load to read that subagent's lines too, and a subagent line asks for the call that
//   ran it (see links.ts). Every other assistant or user line belongs to a main session, which the collector names
//   (mainSessions), so a load can refuse a folder that would merge several sessions.
// - A tool_use input that is text is read as tool arguments sent as a JSON string (see readToolArgs in json.ts). Text
//   that does not hold them counts as not recorded.
// - Lines with model "<synthetic>" or isApiErrorMessage: true are written by Claude Code, not by the model, so they
//   give no "llm" span and no tokens. They should hold no tool_use block. If one does, the call is still counted (a
//   ban or a budget sees it) and a problem is recorded, because markscheme cannot tell whether the tool really ran.
//   A line that reports a failed API request (isApiErrorMessage: true, or a "<synthetic>" line whose text starts with
//   "API Error") gives an errored "other" span named api_error at its timestamp, so no-error-unhandled fails a run
//   that ends on one (see apiErrorText).
// - A continued Claude Code session: the file <session>.jsonl starts with lines copied from the earlier session, which
//   keep the earlier session's id and begin with a system compact_boundary line, before the lines of <session> itself.
//   Those copied lines are the earlier session's work, so they are not counted, with a note (see CopiedPrefix). Lines
//   of another session anywhere else in the file are read as usual, so a load still sees them as a second session.
// - Within a file, a line that repeats a message id is merged into the "llm" span with that id (its usage replaces the
//   earlier usage), so a re-sent line is never counted twice. A tool_use block that repeats an id keeps the first
//   copy. If the repeat has the same name and input it is dropped silently; if not, it is dropped with a problem, since
//   one of the two copies is wrong. The same span in two files (a copied transcript, say) is caught when the files are
//   loaded (dedupe.ts).

import type { TraceSpan } from "../types.ts";
import { addTokens, describeValue, isoToMs, isRecord, jsonFingerprint, MAX_TOKEN_COUNT, nonEmptyString, readToolArgs, readToolName, resultText, tokenCount, truncateText, UNNAMED_TOOL, type JsonRecord } from "./json.ts";
import type { SubagentMarks, TraceLinks } from "./links.ts";
import type { ParsedSpan } from "./otel.ts";

/** Content block types that are tool calls. */
const TOOL_USE_TYPES = new Set<unknown>(["tool_use", "server_tool_use", "mcp_tool_use"]);
/** Result blocks of server_tool_use and mcp_tool_use calls, found in the same assistant message. */
const SERVER_RESULT_TYPE = /_tool_result$/;

/** True when a parsed JSON line looks like a transcript or stream-json line. */
export function isTranscriptLine(v: JsonRecord): boolean {
  return typeof v.type === "string";
}

export class TranscriptCollector {
  readonly #fallbackTraceId: string;
  /** The file, as shown in messages. */
  readonly #label: string;
  readonly #links: TraceLinks;
  readonly #spans: ParsedSpan[] = [];
  readonly #llmById = new Map<string, TraceSpan>();
  readonly #toolById = new Map<string, TraceSpan>();
  /** Ids of the spans made for API error lines and failed result lines. */
  readonly #errorLineIds = new Set<string>();
  /** Fingerprint of the first tool_use block with each id; null when it cannot be compared safely. */
  readonly #toolPrints = new Map<string, string | null>();
  /** The trace ids (session ids) of the lines that are not a subagent's. */
  readonly #mainSessions = new Set<string>();
  #unnamed = 0;

  constructor(fallbackTraceId: string, label: string, links: TraceLinks) {
    this.#fallbackTraceId = fallbackTraceId;
    this.#label = label;
    this.#links = links;
  }

  /** Spans in the order they first appeared. */
  spans(): ParsedSpan[] {
    return [...this.#spans];
  }

  /** The session ids of the assistant and user lines that are not a subagent's, in the order first seen. */
  mainSessions(): string[] {
    return [...this.#mainSessions];
  }

  /** Reads one line. Returns problems (empty when the line was used or skipped on purpose). */
  add(line: JsonRecord): string[] {
    if (line.type === "result") {
      this.#addFailedResult(line);
      return [];
    }
    if (line.type !== "assistant" && line.type !== "user") return [];
    const marks: SubagentMarks = {};
    const agentId = nonEmptyString(line.agentId);
    const parentToolUseId = nonEmptyString(line.parent_tool_use_id);
    if (agentId !== undefined) marks.agentId = agentId;
    if (parentToolUseId !== undefined) marks.parentToolUseId = parentToolUseId;
    if (agentId === undefined && parentToolUseId === undefined && line.isSidechain !== true) this.#mainSessions.add(this.#traceId(line));
    else this.#links.sawSubagentLine(this.#label, marks);
    return line.type === "assistant" ? this.#addAssistant(line) : this.#addUser(line);
  }

  #addAssistant(line: JsonRecord): string[] {
    const message = isRecord(line.message) ? line.message : undefined;
    const notModel = notModelCall(line);
    const ts = isoToMs(line.timestamp);
    const blocks = Array.isArray(message?.content) ? message.content.filter(isRecord) : [];
    const apiError = apiErrorText(line);
    if (apiError !== undefined) this.#addApiError(apiError, line, ts);
    if (message === undefined) return notModel === undefined ? ["assistant line has no message object"] : [];
    const toolUses = blocks.filter((b) => TOOL_USE_TYPES.has(b.type));
    if (notModel !== undefined) return this.#addNotModelToolUses(notModel, toolUses, line, ts);
    const problems: string[] = [];
    const sourceId = nonEmptyString(message.id) ?? nonEmptyString(line.uuid);
    const messageId = sourceId ?? `message-${++this.#unnamed}`;
    const llm = this.#llmSpan(messageId, sourceId !== undefined, message, line, ts);
    if (isRecord(message.usage)) setUsage(llm, message.usage, problems);
    for (const block of toolUses) this.#addToolUse(block, messageId, line, ts, problems);
    for (const block of blocks) if (typeof block.type === "string" && SERVER_RESULT_TYPE.test(block.type)) this.#addServerResult(block, ts, problems);
    return problems;
  }

  /** Pairs a server tool's result block (in the assistant message) with its server_tool_use or mcp_tool_use call. */
  #addServerResult(block: JsonRecord, ts: number | null, problems: string[]): void {
    const id = nonEmptyString(block.tool_use_id);
    const span = id === undefined ? undefined : this.#toolById.get(id);
    if (span === undefined || span.tool === undefined) {
      problems.push(`${String(block.type)} for unknown tool_use id ${JSON.stringify(truncateText(id ?? "", 80))} was ignored`);
      return;
    }
    if (ts !== null) span.endMs = ts;
    const text = contentText(block.content);
    span.tool.result = resultText(text);
    const failed = serverToolError(block);
    if (failed !== undefined) span.error = failed;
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

  /**
   * Adds an errored "other" span at the time of an API error line, so no-error-unhandled sees a run that ended on one.
   * A line repeated with the same id adds no second span.
   */
  #addApiError(text: string, line: JsonRecord, ts: number | null): void {
    const sourceId = nonEmptyString(line.uuid) ?? (isRecord(line.message) ? nonEmptyString(line.message.id) : undefined);
    const id = `api-error:${sourceId ?? `${++this.#unnamed}`}`;
    if (this.#errorLineIds.has(id)) return;
    this.#errorLineIds.add(id);
    const span: TraceSpan = { id, kind: "other", name: "api_error", startMs: ts, endMs: ts, error: text };
    this.#spans.push({ traceId: this.#traceId(line), span, idFromSource: sourceId !== undefined });
  }

  /**
   * Adds an errored "agent" span for an Agent SDK result line with is_error: true (the SDK reports the run as failed,
   * as with subtype error_max_turns or error_during_execution), so no-error-unhandled fails a run that ends on one. The
   * line has no timestamp, so the span has no timing and keeps its place in the file. Other result lines add nothing.
   * A line repeated with the same uuid adds no second span.
   */
  #addFailedResult(line: JsonRecord): void {
    if (line.is_error !== true) return;
    const sourceId = nonEmptyString(line.uuid);
    const id = `result:${sourceId ?? `${++this.#unnamed}`}`;
    if (this.#errorLineIds.has(id)) return;
    this.#errorLineIds.add(id);
    const span: TraceSpan = { id, kind: "agent", name: "agent_result", startMs: null, endMs: null, error: failedResultText(line) };
    this.#spans.push({ traceId: this.#traceId(line), span, idFromSource: sourceId !== undefined });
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
    const args = block.input === undefined ? undefined : readToolArgs(block.input);
    if (args?.known === true) tool.args = args.value;
    const span: TraceSpan = { id, kind: "tool", name: `execute_tool ${name}`, startMs: ts, endMs: null, tool };
    if (messageId !== undefined) span.parentId = messageId;
    this.#toolById.set(id, span);
    const parsed: ParsedSpan = { traceId: this.#traceId(line), span, idFromSource: sourceId !== undefined };
    if (args?.known === false) parsed.unreadArgs = `the tool_use input ${args.reason}`;
    this.#spans.push(parsed);
  }

  #addUser(line: JsonRecord): string[] {
    const content = isRecord(line.message) ? line.message.content : undefined;
    if (!Array.isArray(content)) return [];
    const ts = isoToMs(line.timestamp);
    const problems: string[] = [];
    const rollup = subagentRollup(line.toolUseResult ?? line.tool_use_result);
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
      if (rollup !== undefined) this.#links.expectSubagent({ file: this.#label, toolUseId: span.tool.callId ?? span.id, toolName: span.tool.name, ...rollup });
    }
    return problems;
  }

  #traceId(line: JsonRecord): string {
    return nonEmptyString(line.sessionId) ?? nonEmptyString(line.session_id) ?? this.#fallbackTraceId;
  }
}

/**
 * The agentId of a subagent rollup (the toolUseResult of a Task or Agent call), or undefined when `v` is not one. A
 * rollup is an object with an agentId, a totalToolUseCount or a totalTokens. The agentId may be missing.
 */
function subagentRollup(v: unknown): { agentId?: string } | undefined {
  if (!isRecord(v)) return undefined;
  const agentId = nonEmptyString(v.agentId);
  if (agentId !== undefined) return { agentId };
  return typeof v.totalToolUseCount === "number" || typeof v.totalTokens === "number" ? {} : undefined;
}

/** The error of a server tool's result block: is_error, or a content object whose type ends in "_error". */
function serverToolError(block: JsonRecord): string | undefined {
  const content = block.content;
  const contentType = isRecord(content) ? nonEmptyString(content.type) : undefined;
  if (isRecord(content) && contentType?.endsWith("_error") === true) return nonEmptyString(content.error_code) ?? contentType;
  if (block.is_error !== true) return undefined;
  const text = contentText(content);
  return text === "" ? "tool error" : truncateText(text);
}

/** What makes a line not a model call, worded to start a problem, or undefined for a model call. */
function notModelCall(line: JsonRecord): string | undefined {
  if (line.isApiErrorMessage === true) return "an API error line (isApiErrorMessage: true)";
  if (isRecord(line.message) && line.message.model === "<synthetic>") return 'a "<synthetic>" line';
  return undefined;
}

/**
 * The error text of a failed result line: its subtype (unless it is "success", which the SDK also gives a run that ended
 * on an API error), then the first of its result text or its errors list. "agent run failed" when it has none of these.
 */
function failedResultText(line: JsonRecord): string {
  const subtype = nonEmptyString(line.subtype);
  const errors = Array.isArray(line.errors) ? line.errors : [];
  const detail = nonEmptyString(line.result) ?? errors.map(nonEmptyString).find((e) => e !== undefined);
  const parts = [subtype === "success" ? undefined : subtype, detail].filter((p): p is string => p !== undefined);
  return parts.length === 0 ? "agent run failed" : truncateText(parts.join(": "));
}

/** Text that starts the message of a Claude Code API error line, as in "API Error: 529 Overloaded". */
const API_ERROR_PREFIX = "API Error";

/**
 * The error text of a line that reports a failed API request, or undefined for any other line. Claude Code marks such a
 * line isApiErrorMessage: true. A "<synthetic>" line counts too when its text starts with API_ERROR_PREFIX, in case the
 * mark is missing. The text is the message content (text or its text blocks), or "API error" when it has none.
 */
function apiErrorText(line: JsonRecord): string | undefined {
  const message = isRecord(line.message) ? line.message : undefined;
  const content = message?.content;
  const blocks = Array.isArray(content) ? content.filter(isRecord) : [];
  const text = (typeof content === "string" ? content : blocks.flatMap((b) => (b.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("\n")).trim();
  const synthetic = message?.model === "<synthetic>";
  if (line.isApiErrorMessage !== true && !(synthetic && text.startsWith(API_ERROR_PREFIX))) return undefined;
  return text === "" ? "API error" : truncateText(text);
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

/** A transcript line held back by CopiedPrefix, with its place in the file as problems give it. */
export interface PlacedLine {
  at: string;
  line: JsonRecord;
}

/** The session id of a transcript line (sessionId in Claude Code, session_id in Agent SDK stream-json), if any. */
function sessionOf(line: JsonRecord): string | undefined {
  return nonEmptyString(line.sessionId) ?? nonEmptyString(line.session_id);
}

/**
 * Finds the lines that a continued Claude Code session copied from the earlier session (see the notes at the top of this
 * file). It only applies to a file named after a session (`ownSession`, from <session>.jsonl). Lines pass through take()
 * in file order:
 * - before any line of the own session, a system compact_boundary line of another session starts a copied prefix, and
 *   the lines of that same session after it are held back;
 * - a line of the own session ends the prefix: the held lines are dropped as copied, and note() reports them;
 * - anything else ends it too, and the held lines are read as usual (another session, or an assistant or user line with
 *   no session id), as are all held lines when the file ends without a line of the own session (finish()).
 * Lines with no session id that are neither assistant nor user lines (such as summary lines) pass through at once.
 */
export class CopiedPrefix {
  readonly #own: string | undefined;
  #from: string | undefined;
  #held: PlacedLine[] = [];
  #settled: boolean;
  #dropped = 0;

  constructor(ownSession: string | undefined) {
    this.#own = ownSession;
    this.#settled = ownSession === undefined;
  }

  /** The lines to read now, in order: none while `line` is held back. */
  take(at: string, line: JsonRecord): PlacedLine[] {
    if (this.#settled) return [{ at, line }];
    const session = sessionOf(line);
    if (session === undefined && line.type !== "assistant" && line.type !== "user") return [{ at, line }];
    if (session === this.#own) {
      this.#dropped = this.#held.length;
      this.#held = [];
      return this.#settle([{ at, line }]);
    }
    if (this.#from === undefined && session !== undefined && isCompactBoundary(line)) {
      this.#from = session;
      this.#held.push({ at, line });
      return [];
    }
    if (this.#from !== undefined && session === this.#from) {
      this.#held.push({ at, line });
      return [];
    }
    return this.#settle([...this.#held, { at, line }]);
  }

  /** The lines still held back when the file ends, to be read as usual. */
  finish(): PlacedLine[] {
    return this.#settled ? [] : this.#settle([...this.#held]);
  }

  /** The note for the copied lines that were dropped, if any. */
  note(label: string): string | undefined {
    if (this.#dropped === 0) return undefined;
    const lines = this.#dropped === 1 ? "line" : "lines";
    return `${label}: the first ${this.#dropped} transcript ${lines} (a compact_boundary line and what follows it) carry session ${quoteId(this.#from ?? "")}, not ${quoteId(this.#own ?? "")} that the file is named after, so they were read as copied from the earlier session (Claude Code copies them when it continues a session) and not counted`;
  }

  #settle(lines: PlacedLine[]): PlacedLine[] {
    this.#settled = true;
    this.#held = [];
    return lines;
  }
}

function isCompactBoundary(line: JsonRecord): boolean {
  return line.type === "system" && line.subtype === "compact_boundary";
}
