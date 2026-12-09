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
// 2. Tool calls named in model messages. An OTel chat span can list the tool calls the model asked for as tool_call
//    parts of gen_ai.output.messages (and earlier ones again in gen_ai.input.messages). They are not counted as calls:
//    a request is not proof that the tool ran, the input messages repeat every earlier turn, and the part's id is
//    optional, so it cannot always be matched to the execute_tool span of the same call. Instead every part must match
//    a tool span by call id (gen_ai.tool.call.id). A part that does not is a trace error, so a ban or a budget cannot
//    pass on a trace that shows the call only in a message.

import { truncateText } from "./json.ts";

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

/** A tool_call part found in a span's input or output messages. */
export interface MessageToolCall {
  /** The attribute that holds it: gen_ai.input.messages or gen_ai.output.messages. */
  attribute: string;
  /** The part's id, when it has one. */
  callId?: string;
  /** The part's tool name, when it can be read. */
  name?: string;
}

interface FoundCall extends MessageToolCall {
  file: string;
  spanId: string;
}

/** Collects the links of one load. Use one instance for every file of the load, then call problems() once. */
export class TraceLinks {
  readonly #subagentCalls: SubagentCall[] = [];
  readonly #agentIds = new Set<string>();
  readonly #parentToolUseIds = new Set<string>();
  /** Subagent lines, one entry per distinct agentId and parent_tool_use_id. */
  readonly #subagentLines = new Map<string, SubagentLines>();
  /** The first tool_call part with each call id: the input messages repeat earlier turns, so ids recur. */
  readonly #messageCalls = new Map<string, FoundCall>();
  /** The first MAX_LINK_PROBLEMS tool_call parts with no id; #unidentifiedCount counts them all. */
  readonly #unidentified: FoundCall[] = [];
  #unidentifiedCount = 0;
  readonly #toolCallIds = new Set<string>();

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

  /** Records the tool_call parts of span `spanId`, so each must match a tool span by call id. */
  expectToolSpans(file: string, spanId: string, calls: readonly MessageToolCall[]): void {
    for (const call of calls) {
      const found: FoundCall = { ...call, file, spanId };
      if (call.callId === undefined) {
        this.#unidentifiedCount++;
        if (this.#unidentified.length < MAX_LINK_PROBLEMS) this.#unidentified.push(found);
      } else if (!this.#messageCalls.has(call.callId)) {
        this.#messageCalls.set(call.callId, found);
      }
    }
  }

  /** Records the call id of a tool span. */
  sawToolSpan(callId: string): void {
    this.#toolCallIds.add(callId);
  }

  /** One message per broken link: at most MAX_LINK_PROBLEMS of them, then a count of the rest. */
  problems(): string[] {
    const missing = [...this.#missingSubagents(), ...this.#missingParents()];
    const unmatched = [...this.#messageCalls.values()].filter((c) => !this.#toolCallIds.has(c.callId ?? "")).map(unmatchedMessage);
    const all = [...missing, ...unmatched, ...this.#unidentified.map(unmatchedMessage)];
    const total = missing.length + unmatched.length + this.#unidentifiedCount;
    const shown = all.slice(0, MAX_LINK_PROBLEMS);
    const rest = total - shown.length;
    if (rest > 0) shown.push(`and ${rest} more tool ${rest === 1 ? "call" : "calls"} that could not be checked, for the reasons above`);
    return shown;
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

function unmatchedMessage(call: FoundCall): string {
  const tool = call.name === undefined ? "a tool_call part with no readable name" : `a tool_call part for ${quote(call.name)}`;
  const why = call.callId === undefined ? "with no id, which no tool span can match" : `with id ${quote(call.callId)}, which matches no tool span's gen_ai.tool.call.id`;
  return `${call.file}: span ${quote(call.spanId)} has ${tool} in ${call.attribute} ${why}, so it was not counted as a tool call`;
}

function quote(text: string): string {
  return JSON.stringify(truncateText(text, 100));
}
