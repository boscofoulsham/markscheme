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
//    for where each convention keeps them), and its input messages repeat earlier turns' calls (history). Neither is
//    counted as a call: a request is not proof that the tool ran (the app may not have run it, or ran it without a
//    span), and the same call is often listed more than once. Instead each request in a response must match a tool
//    span of the same load:
//    - by call id, when the request has one and a tool span has the same one;
//    - otherwise, for a call in a response, by name and order: a tool span of that name in the same trace that started
//      no earlier than the model call, that has no call id (or, for a request with no id, a call id that no request
//      has), and that no other request was matched to. A span or request with no start time is taken to be in order.
//    Matching keeps each tool span for one request, so N requests for a tool need N tool spans. A request in a response
//    that does not match is a trace error, so a ban or a budget cannot pass on a trace that shows the call only as a
//    request.
//    A call in history is never a call of this run and never a trace error. A case that evaluates a later turn of a
//    conversation passes the earlier turns as input, and their calls ran before this run, so no tool span can match
//    them. A history call that repeats a call of this run is matched to it: by id when it has one (a tool span or a
//    response request with that id), and with no id to the calls to the same tool in the responses of other spans of
//    the same trace that started no later (in each span, the repeats of a tool must be no more than those calls; a span
//    with no start time is taken to be in order). A history call that matches nothing is taken as conversation given
//    as input, with a note. This gives a forged trace nothing: moving a call from a response into history makes it no
//    call, which is what leaving out the request and its tool span does too, and a tool span is counted either way.
// 3. openai-agents handoffs. Their OpenInference span gives no tool name, so it is named transfer_to_<agent>, the
//    name openai-agents gives a handoff tool by default (see conventions.ts). An app can give the tool another name,
//    so a handoff span must be matched to a model request of that name, as in 2. If none is, it is a trace error:
//    the tool the model called is then not known.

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
  /** Set for an openai-agents handoff, whose name must be confirmed by a request (see rule 3 above). */
  handoff?: { file: string; spanId: string; toAgent: string };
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

/** A tool span that a request may match by name and order: its start (+Infinity when unknown), and the span. */
interface SpanSlot {
  at: number;
  span: ToolSpanSeen;
}

/** The requests and tool spans of one tool name in one trace, for matching by name and order. */
interface NameBucket {
  /** Requests with a call id that no tool span has. They may match only spans with no call id. */
  withId: FoundRequest[];
  /** Requests with no call id. */
  withoutId: FoundRequest[];
  /** Tool spans with no call id. */
  spansWithoutId: SpanSlot[];
  /** Tool spans whose call id no request has. */
  spansUnclaimed: SpanSlot[];
}

/** The calls to one tool with no id that one span's input messages repeat: the first found, and how many. */
interface HistoryGroup {
  first: FoundRequest & { name: string };
  count: number;
}

/**
 * What matching found: the requests in a response that match no tool span, the history calls with an id that match no
 * tool span or response request (`given`), and the tool spans that a request was matched to.
 */
interface Matching {
  unmatched: FoundRequest[];
  given: FoundRequest[];
  used: Set<ToolSpanSeen>;
}

/** The trace errors and notes of a load's links (see TraceLinks.report). */
export interface LinkReport {
  problems: string[];
  notes: string[];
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
  /** Calls with no id repeated from an earlier turn, by span and tool name. */
  readonly #historyWithoutId = new Map<string, HistoryGroup>();
  /** The first MAX_LINK_PROBLEMS repeated calls with no id and no readable name; #unnamedHistoryCount counts them all. */
  readonly #unnamedHistory: FoundRequest[] = [];
  #unnamedHistoryCount = 0;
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
        this.#addHistoryWithoutId(found);
      }
    }
  }

  /** Records a call with no id repeated from an earlier turn: counted by span and tool name, or kept to report when unnamed. */
  #addHistoryWithoutId(found: FoundRequest): void {
    const name = found.name;
    if (name === undefined) {
      this.#unnamedHistoryCount++;
      if (this.#unnamedHistory.length < MAX_LINK_PROBLEMS) this.#unnamedHistory.push(found);
      return;
    }
    const key = JSON.stringify([spanKey(found.from), name]);
    const group = this.#historyWithoutId.get(key);
    if (group === undefined) this.#historyWithoutId.set(key, { first: { ...found, name }, count: 1 });
    else group.count++;
  }

  /** Records a tool span. */
  sawToolSpan(span: ToolSpanSeen): void {
    if (span.callId !== undefined) this.#toolCallIds.add(span.callId);
    this.#toolSpans.push(span);
  }

  /**
   * The trace errors (one per broken link) and the notes (one per history call taken as given input), each at most
   * MAX_LINK_PROBLEMS of them, then a count of the rest.
   */
  report(): LinkReport {
    const missing = [...this.#missingSubagents(), ...this.#missingParents()];
    const { unmatched, given, used } = this.#matchRequests();
    const requests = unmatched.sort((a, b) => a.seq - b.seq).map(unmatchedMessage);
    const handoffs = this.#toolSpans.filter((span) => span.handoff !== undefined && !used.has(span)).map(unconfirmedHandoffMessage);
    const problems = capped([...missing, ...requests, ...handoffs], 0, (rest) => `and ${rest} more tool ${rest === 1 ? "call" : "calls"} that could not be checked, for the reasons above`);
    const history = [
      ...[...given, ...this.#unnamedHistory].map((request) => ({ seq: request.seq, message: givenHistoryMessage(request) })),
      ...this.#unconfirmedHistory().map(({ group, earlier }) => ({ seq: group.first.seq, message: unconfirmedHistoryMessage(group, earlier) })),
    ].sort((a, b) => a.seq - b.seq);
    const unlisted = this.#unnamedHistoryCount - this.#unnamedHistory.length;
    const notes = capped(
      history.map((h) => h.message),
      unlisted,
      (rest) => `and ${rest} more ${rest === 1 ? "call" : "calls"} from earlier turns taken as conversation given as input, for the reasons above`,
    );
    return { problems, notes };
  }

  /**
   * Matches the requests (other than history calls with no id) to tool spans: first by call id,
   * then by name and order within each trace (see the rules at the top of this file).
   */
  #matchRequests(): Matching {
    const unmatched: FoundRequest[] = [];
    const given: FoundRequest[] = [];
    const used = new Set<ToolSpanSeen>();
    const buckets = new Map<string, NameBucket>();
    for (const [callId, group] of this.#requestsById) {
      if (this.#toolCallIds.has(callId)) continue;
      const request = group.response;
      if (request === undefined) given.push(group.first);
      else if (request.name === undefined) unmatched.push(request);
      else bucketFor(buckets, request.from.traceId, request.name).withId.push(request);
    }
    for (const request of this.#unidentified) {
      if (request.name === undefined) unmatched.push(request);
      else bucketFor(buckets, request.from.traceId, request.name).withoutId.push(request);
    }
    for (const span of this.#toolSpans) {
      if (span.callId !== undefined && this.#requestsById.has(span.callId)) used.add(span);
      const found = buckets.get(bucketKey(span.traceId, span.name));
      const slot: SpanSlot = { at: span.startMs ?? Number.POSITIVE_INFINITY, span };
      if (span.callId === undefined) found?.spansWithoutId.push(slot);
      else if (!this.#requestsById.has(span.callId)) found?.spansUnclaimed.push(slot);
    }
    for (const found of buckets.values()) {
      const leftWithoutId: SpanSlot[] = [];
      unmatched.push(...matchInOrder(found.withId, found.spansWithoutId, leftWithoutId, used));
      unmatched.push(...matchInOrder(found.withoutId, [...found.spansUnclaimed, ...leftWithoutId], [], used));
    }
    return { unmatched, given, used };
  }

  /**
   * The groups of history calls with no id that are more than the calls to the same tool in earlier responses of the
   * same trace (see rule 2 at the top of this file), each with how many such responses there are. The extra ones are
   * taken as given input.
   */
  #unconfirmedHistory(): { group: HistoryGroup; earlier: number }[] {
    if (this.#historyWithoutId.size === 0) return [];
    const responses = this.#responsesByName();
    const out: { group: HistoryGroup; earlier: number }[] = [];
    for (const group of this.#historyWithoutId.values()) {
      const repeat = group.first;
      const sameTool = responses.get(bucketKey(repeat.from.traceId, repeat.name)) ?? [];
      const earlier = sameTool.filter((r) => spanKey(r.from) !== spanKey(repeat.from) && earliest(r) <= latest(repeat)).length;
      if (group.count > earlier) out.push({ group, earlier });
    }
    return out;
  }

  /**
   * Every named call in a model response, by trace and tool name (see bucketKey): one per call id (the first response
   * that gave it), and each one with no id.
   */
  #responsesByName(): Map<string, FoundRequest[]> {
    const withId = [...this.#requestsById.values()].flatMap((group) => (group.response === undefined ? [] : [group.response]));
    const byName = new Map<string, FoundRequest[]>();
    for (const request of [...withId, ...this.#unidentified]) {
      if (request.name === undefined) continue;
      const key = bucketKey(request.from.traceId, request.name);
      const list = byName.get(key);
      if (list === undefined) byName.set(key, [request]);
      else list.push(request);
    }
    return byName;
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

/** A key for the span that requests were read from. */
function spanKey(from: RequestingSpan): string {
  return JSON.stringify([from.file, from.traceId, from.spanId]);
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
 * left without one. The spans matched are added to `used`, and the ones left over to `unused`. Taking requests from
 * the earliest and giving each the earliest span it may have is optimal here: a later span suits every request that
 * an earlier one suits.
 */
function matchInOrder(requests: readonly FoundRequest[], slots: readonly SpanSlot[], unused: SpanSlot[], used: Set<ToolSpanSeen>): FoundRequest[] {
  const ordered = [...requests].sort((a, b) => earliest(a) - earliest(b) || a.seq - b.seq);
  const spans = [...slots].sort((a, b) => a.at - b.at);
  const unmatched: FoundRequest[] = [];
  let next = 0;
  for (const request of ordered) {
    while (next < spans.length && (spans[next] as SpanSlot).at < earliest(request)) unused.push(spans[next++] as SpanSlot);
    if (next < spans.length) used.add((spans[next++] as SpanSlot).span);
    else unmatched.push(request);
  }
  unused.push(...spans.slice(next));
  return unmatched;
}

/** The earliest start a tool span for this request may have: its span's start, or -Infinity when unknown. */
function earliest(request: FoundRequest): number {
  return request.from.startMs ?? Number.NEGATIVE_INFINITY;
}

/** The latest start an earlier response for this repeated call may have: its span's start, or +Infinity when unknown. */
function latest(request: FoundRequest): number {
  return request.from.startMs ?? Number.POSITIVE_INFINITY;
}

/** The problem for a request in a response that matches no tool span. */
function unmatchedMessage(request: FoundRequest): string {
  const tool = request.name === undefined ? "a call to a tool with no readable name" : `a call to ${quote(request.name)}`;
  return `${request.from.file}: span ${quote(request.from.spanId)} asks for ${tool} in ${request.attribute} ${unmatchedReason(request)}, so it was not counted as a tool call`;
}

/** Why a request in a response matches no tool span, worded to follow the request. */
function unmatchedReason(request: FoundRequest): string {
  const id = request.callId === undefined ? "with no id" : `with id ${quote(request.callId)}`;
  if (request.name === undefined) return request.callId === undefined ? `${id}, which no tool span can match` : `${id}, which matches no tool span's call id`;
  const free = "that started no earlier than this span and is not matched to another call";
  const none = `the same trace has no ${quote(request.name)} tool span`;
  return request.callId === undefined ? `${id}, and ${none} ${free}` : `${id}, which matches no tool span's call id, and ${none} with no call id ${free}`;
}

/** How a note ends for history calls that match no call of this run. */
const GIVEN = (one: boolean): string => `so ${one ? "it was" : "they were"} taken as conversation given as input, not as ${one ? "a call" : "calls"} of this run`;

/** The note for a history call with an id that no tool span or response has, or with no id and no readable name. */
function givenHistoryMessage(request: FoundRequest): string {
  const tool = request.name === undefined ? "a call to a tool with no readable name" : `a call to ${quote(request.name)}`;
  const which = request.callId === undefined ? "with no id" : `with id ${quote(request.callId)}, which no tool span or model response that was read has`;
  return `${request.from.file}: span ${quote(request.from.spanId)} repeats ${tool} in ${request.attribute} ${which}, ${GIVEN(true)}`;
}

/** The note for a span whose history repeats more calls to a tool with no id than earlier responses asked for. */
function unconfirmedHistoryMessage(group: HistoryGroup, earlier: number): string {
  const { first, count } = group;
  const tool = quote(first.name);
  const repeats = count === 1 ? `a call to ${tool}` : `${count} calls to ${tool}`;
  const responses = earlier === 0 ? "no model response asks" : earlier === 1 ? "only 1 model response asks" : `only ${earlier} model responses ask`;
  const extra = count - earlier;
  const outcome = count === 1 ? GIVEN(true) : `so ${extra} of them ${extra === 1 ? "was" : "were"} taken as conversation given as input, not as ${extra === 1 ? "a call" : "calls"} of this run`;
  return `${first.from.file}: span ${quote(first.from.spanId)} repeats ${repeats} in ${first.attribute} with no id, but ${responses} for ${tool} in other spans of the same trace that started no later, ${outcome}`;
}

/**
 * The first MAX_LINK_PROBLEMS messages, then one line from `more` for the rest: the messages past the cap and
 * `unlisted` more that were counted but not kept.
 */
function capped(messages: readonly string[], unlisted: number, more: (rest: number) => string): string[] {
  const shown = messages.slice(0, MAX_LINK_PROBLEMS);
  const rest = messages.length + unlisted - shown.length;
  if (rest > 0) shown.push(more(rest));
  return shown;
}

/** The problem for a handoff span that no model request of its default tool name was matched to. */
function unconfirmedHandoffMessage(span: ToolSpanSeen): string {
  const handoff = span.handoff as NonNullable<ToolSpanSeen["handoff"]>;
  return `${handoff.file}: span ${quote(handoff.spanId)} is an openai-agents handoff to ${quote(handoff.toAgent)}, counted as a call to ${quote(span.name)} (the tool name openai-agents gives it by default), but no model request for ${quote(span.name)} in the same trace was matched to it, so the tool the model called is not known (an app can give a handoff tool another name)`;
}

function quote(text: string): string {
  return JSON.stringify(truncateText(text, 100));
}
