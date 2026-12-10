// Links between spans that must hold, across every file of one load, before a trace can be taken as complete. Each
// broken link becomes a trace error, so checks that need a call to be absent or a count to be bounded fail closed.
//
// 1. Claude Code subagents. A Task or Agent tool call runs a subagent whose steps Claude Code writes to their own
//    transcript, <session>/subagents/agent-<agentId>.jsonl. The parent transcript holds only a rollup in the
//    tool_result line's toolUseResult (agentId, totalToolUseCount, totalTokens, ...), with no tool names. When a rollup
//    is read but no line of that subagent is (matched by the agentId on its lines, or by an Agent SDK line whose
//    parent_tool_use_id is the call's id), the subagent's tool calls and tokens are missing. The other way round, a
//    subagent line (with an agentId, a parent_tool_use_id or isSidechain: true) needs the call that ran it: a rollup
//    that names its agentId, or a tool call whose id is its parent_tool_use_id. Without it, the parent transcript was
//    not read, so the parent's own tool calls and tokens are missing. This happens when the trace path is a session's
//    folder and its <session>.jsonl, beside the folder, is not read.
// 2. Tool calls that a model asked for. A model call's span can list the tool calls in its response (see requests.ts
//    for where each convention keeps them), and OTel GenAI input messages repeat earlier turns' calls. They are not
//    counted as calls: a request is not proof that the tool ran (the app may not have run it, or ran it without a
//    span), and the same call is often listed more than once. Instead each must match a tool span of the same load:
//    - by call id, when the request has one and a tool span has the same one;
//    - otherwise, for a call in a response, by name and order: a tool span of that name in the same trace that started
//      no earlier than the model call, that has no call id (or, for a request with no id, a call id that no request
//      has), and that no other request was matched to. A span or request with no start time is taken to be in order.
//    A call repeated from an earlier turn is matched by id only, as its turn is not known. Matching keeps each tool
//    span for one request, so N requests for a tool need N tool spans. A request that does not match is a trace
//    error, so a ban or a budget cannot pass on a trace that shows the call only as a request.

import { truncateText } from "./json.ts";
import type { RequestedCall } from "./requests.ts";

/** Most broken links listed one by one; the rest are counted in one line. */
export const MAX_LINK_PROBLEMS = 20;

/** A tool call whose result carries a subagent rollup. */
export interface SubagentCall {
  /** The file that holds the parent transcript, as shown in messages. */
  file: string;
  toolUseId: string;
  toolName: string;
  /** toolUseResult.agentId, when the rollup gives it. */
  agentId?: string;
}

/** How a subagent's transcript line names the call that ran it. Both are missing on a line marked only isSidechain: true. */
export interface SubagentMarks {
  agentId?: string;
  /** The Agent SDK's parent_tool_use_id: the id of the call that ran the subagent. */
  parentToolUseId?: string;
}

/** The subagent lines with the same marks: the first file that held one. */
interface SubagentLines extends SubagentMarks {
  file: string;
}

/** The span a model's tool calls were read from. */
export interface RequestingSpan {
  /** The file that holds it, as shown in messages. */
  file: string;
  traceId: string;
  spanId: string;
  startMs: number | null;
}

/** A tool span, as matching needs it. */
export interface ToolSpanSeen {
  traceId: string;
  name: string;
  startMs: number | null;
  callId?: string;
}

/** A requested call and the span it was read from, numbered in the order found so problems keep the files' order. */
interface FoundRequest extends RequestedCall {
  from: RequestingSpan;
  seq: number;
}

/** The requests with one call id: the first found, and the first found in a response (rather than in history). */
interface IdGroup {
  first: FoundRequest;
  response?: FoundRequest;
}

/** The requests and tool spans of one tool name in one trace, for matching by name and order. */
interface NameBucket {
  /** Requests with a call id that no tool span has. They may match only spans with no call id. */
  withId: FoundRequest[];
  /** Requests with no call id. */
  withoutId: FoundRequest[];
  /** Starts of tool spans with no call id (+Infinity when unknown). */
  spansWithoutId: number[];
  /** Starts of tool spans whose call id no request has (+Infinity when unknown). */
  spansUnclaimed: number[];
}

/** Collects the links of one load. Use one instance for every file of the load, then call problems() once. */
export class TraceLinks {
  readonly #subagentCalls: SubagentCall[] = [];
  readonly #agentIds = new Set<string>();
  readonly #parentToolUseIds = new Set<string>();
  /** Subagent lines, one entry per distinct agentId and parent_tool_use_id. */
  readonly #subagentLines = new Map<string, SubagentLines>();
  /** Requests by call id: the input messages repeat earlier turns, and Vercel's outer span the last step, so ids recur. */
  readonly #requestsById = new Map<string, IdGroup>();
  /** Requests with no call id in a response, matched by name and order. */
  readonly #unidentified: FoundRequest[] = [];
  /** The first MAX_LINK_PROBLEMS calls with no id repeated from an earlier turn; #unidentifiedHistoryCount counts them all. */
  readonly #unidentifiedHistory: FoundRequest[] = [];
  #unidentifiedHistoryCount = 0;
  #requestCount = 0;
  readonly #toolCallIds = new Set<string>();
  readonly #toolSpans: ToolSpanSeen[] = [];

  /** Records a tool call whose result is a subagent rollup, so its transcript must be read too. */
  expectSubagent(call: SubagentCall): void {
    this.#subagentCalls.push(call);
  }

  /** Records a transcript line in `file` written by a subagent, so the call that ran it must be read too. */
  sawSubagentLine(file: string, marks: SubagentMarks): void {
    if (marks.agentId !== undefined) this.#agentIds.add(marks.agentId);
    if (marks.parentToolUseId !== undefined) this.#parentToolUseIds.add(marks.parentToolUseId);
    const key = JSON.stringify([marks.agentId ?? null, marks.parentToolUseId ?? null]);
    if (!this.#subagentLines.has(key)) this.#subagentLines.set(key, { ...marks, file });
  }

  /** Records the tool calls that span `from` says a model asked for, so each must match a tool span. */
  expectToolSpans(from: RequestingSpan, calls: readonly RequestedCall[]): void {
    for (const call of calls) {
      const found: FoundRequest = { ...call, from, seq: this.#requestCount++ };
      if (call.callId !== undefined) {
        const group = this.#requestsById.get(call.callId);
        if (group === undefined) this.#requestsById.set(call.callId, call.history === true ? { first: found } : { first: found, response: found });
        else if (group.response === undefined && call.history !== true) group.response = found;
      } else if (call.history !== true) {
        this.#unidentified.push(found);
      } else {
        this.#unidentifiedHistoryCount++;
        if (this.#unidentifiedHistory.length < MAX_LINK_PROBLEMS) this.#unidentifiedHistory.push(found);
      }
    }
  }

  /** Records a tool span. */
  sawToolSpan(span: ToolSpanSeen): void {
    if (span.callId !== undefined) this.#toolCallIds.add(span.callId);
    this.#toolSpans.push(span);
  }

  /** One message per broken link: at most MAX_LINK_PROBLEMS of them, then a count of the rest. */
  problems(): string[] {
    const missing = [...this.#missingSubagents(), ...this.#missingParents()];
    const unmatched = [...this.#unmatchedRequests(), ...this.#unidentifiedHistory].sort((a, b) => a.seq - b.seq);
    const all = [...missing, ...unmatched.map(unmatchedMessage)];
    const total = all.length + this.#unidentifiedHistoryCount - this.#unidentifiedHistory.length;
    const shown = all.slice(0, MAX_LINK_PROBLEMS);
    const rest = total - shown.length;
    if (rest > 0) shown.push(`and ${rest} more tool ${rest === 1 ? "call" : "calls"} that could not be checked, for the reasons above`);
    return shown;
  }

  /**
   * The requests (other than calls with no id repeated from an earlier turn) that match no tool span: first by call id,
   * then by name and order within each trace (see the rules at the top of this file).
   */
  #unmatchedRequests(): FoundRequest[] {
    const unmatched: FoundRequest[] = [];
    const buckets = new Map<string, NameBucket>();
    for (const [callId, group] of this.#requestsById) {
      if (this.#toolCallIds.has(callId)) continue;
      const request = group.response;
      if (request === undefined || request.name === undefined) unmatched.push(request ?? group.first);
      else bucketFor(buckets, request.from.traceId, request.name).withId.push(request);
    }
    for (const request of this.#unidentified) {
      if (request.name === undefined) unmatched.push(request);
      else bucketFor(buckets, request.from.traceId, request.name).withoutId.push(request);
    }
    for (const span of this.#toolSpans) {
      const found = buckets.get(bucketKey(span.traceId, span.name));
      const at = span.startMs ?? Number.POSITIVE_INFINITY;
      if (span.callId === undefined) found?.spansWithoutId.push(at);
      else if (!this.#requestsById.has(span.callId)) found?.spansUnclaimed.push(at);
    }
    for (const found of buckets.values()) {
      const leftWithoutId: number[] = [];
      unmatched.push(...matchInOrder(found.withId, found.spansWithoutId, leftWithoutId));
      unmatched.push(...matchInOrder(found.withoutId, [...found.spansUnclaimed, ...leftWithoutId], []));
    }
    return unmatched;
  }

  #missingSubagents(): string[] {
    const out: string[] = [];
    for (const call of this.#subagentCalls) {
      if (this.#parentToolUseIds.has(call.toolUseId)) continue;
      if (call.agentId !== undefined && this.#agentIds.has(call.agentId)) continue;
      const which = `${call.file}: the ${quote(call.toolName)} call ${quote(call.toolUseId)} ran a subagent`;
      if (call.agentId === undefined) {
        out.push(`${which}, but its result gives no agentId, so its transcript cannot be matched and its tool calls and tokens may be missing`);
      } else {
        out.push(
          `${which} (agentId ${quote(call.agentId)}), but no line of its transcript was read, so its tool calls and tokens are missing. Claude Code writes it to <session>/subagents/agent-<agentId>.jsonl: point traces: at the <session> folder, which reads it and the <session>.jsonl beside it`,
        );
      }
    }
    return out;
  }

  /** Subagent lines whose parent call was not read: no rollup names their agentId, and no tool call has their parent_tool_use_id. */
  #missingParents(): string[] {
    const named = new Set(this.#subagentCalls.flatMap((c) => (c.agentId === undefined ? [] : [c.agentId])));
    const out: string[] = [];
    for (const lines of this.#subagentLines.values()) {
      if (lines.agentId !== undefined && named.has(lines.agentId)) continue;
      if (lines.parentToolUseId !== undefined && this.#toolCallIds.has(lines.parentToolUseId)) continue;
      out.push(`${lines.file}: ${subagentLinesText(lines)}, ${PARENT_ADVICE}`);
    }
    return out;
  }
}

/** What the lines are and why no call matches them, worded to start a problem after the file name. */
function subagentLinesText(lines: SubagentMarks): string {
  if (lines.agentId !== undefined) return `has lines of subagent ${quote(lines.agentId)}, but no Task or Agent call that was read gives that agentId`;
  if (lines.parentToolUseId !== undefined) return `has subagent lines with parent_tool_use_id ${quote(lines.parentToolUseId)}, but no tool call that was read has that id`;
  return "has subagent lines (isSidechain: true) with no agentId, so no Task or Agent call can be matched to them";
}

const PARENT_ADVICE =
  "so the parent transcript was not read and its own tool calls and tokens are missing. Claude Code writes it to <project>/<session>.jsonl, beside the <session> folder: point traces: at that file or at the <session> folder, which reads both";

function bucketKey(traceId: string, name: string): string {
  return JSON.stringify([traceId, name]);
}

/** The bucket of one tool name in one trace, made empty when it is new. */
function bucketFor(buckets: Map<string, NameBucket>, traceId: string, name: string): NameBucket {
  const key = bucketKey(traceId, name);
  let found = buckets.get(key);
  if (found === undefined) {
    found = { withId: [], withoutId: [], spansWithoutId: [], spansUnclaimed: [] };
    buckets.set(key, found);
  }
  return found;
}

/**
 * Matches each request to its own tool span that started no earlier than the request's span, and returns the requests
 * left without one. `spanStarts` are the candidate spans' starts (+Infinity when unknown); the ones left unused are
 * added to `unused`. Taking requests from the earliest and giving each the earliest span it may have is optimal here:
 * a later span suits every request that an earlier one suits.
 */
function matchInOrder(requests: readonly FoundRequest[], spanStarts: readonly number[], unused: number[]): FoundRequest[] {
  const ordered = [...requests].sort((a, b) => earliest(a) - earliest(b) || a.seq - b.seq);
  const starts = [...spanStarts].sort((a, b) => a - b);
  const unmatched: FoundRequest[] = [];
  let next = 0;
  for (const request of ordered) {
    while (next < starts.length && (starts[next] as number) < earliest(request)) unused.push(starts[next++] as number);
    if (next < starts.length) next++;
    else unmatched.push(request);
  }
  unused.push(...starts.slice(next));
  return unmatched;
}

/** The earliest start a tool span for this request may have: its span's start, or -Infinity when unknown. */
function earliest(request: FoundRequest): number {
  return request.from.startMs ?? Number.NEGATIVE_INFINITY;
}

/** The problem for a request that matches no tool span. */
function unmatchedMessage(request: FoundRequest): string {
  const verb = request.history === true ? "repeats" : "asks for";
  const tool = request.name === undefined ? "a call to a tool with no readable name" : `a call to ${quote(request.name)}`;
  return `${request.from.file}: span ${quote(request.from.spanId)} ${verb} ${tool} in ${request.attribute} ${unmatchedReason(request)}, so it was not counted as a tool call`;
}

/** Why a request matches no tool span, worded to follow the request. */
function unmatchedReason(request: FoundRequest): string {
  const id = request.callId === undefined ? "with no id" : `with id ${quote(request.callId)}`;
  if (request.history === true) {
    return request.callId === undefined ? `${id}, which no tool span can match, since a call from an earlier turn is matched by id only` : `${id}, which matches no tool span's call id`;
  }
  if (request.name === undefined) return request.callId === undefined ? `${id}, which no tool span can match` : `${id}, which matches no tool span's call id`;
  const free = "that started no earlier than this span and is not matched to another call";
  const none = `the same trace has no ${quote(request.name)} tool span`;
  return request.callId === undefined ? `${id}, and ${none} ${free}` : `${id}, which matches no tool span's call id, and ${none} with no call id ${free}`;
}

function quote(text: string): string {
  return JSON.stringify(truncateText(text, 100));
}
