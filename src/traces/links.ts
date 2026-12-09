// Links between spans that must hold, across every file of one load, before a trace can be taken as complete. Each
// broken link becomes a trace error, so checks that need a call to be absent or a count to be bounded fail closed.
//
// 1. Claude Code subagents. A Task or Agent tool call runs a subagent whose steps Claude Code writes to their own
//    transcript, <session>/subagents/agent-<agentId>.jsonl. The parent transcript holds only a rollup in the
//    tool_result line's toolUseResult (agentId, totalToolUseCount, totalTokens, ...), with no tool names. When a rollup
//    is read but no line of that subagent is (matched by the agentId on its lines, or by an Agent SDK line whose
//    parent_tool_use_id is the call's id), the subagent's tool calls and tokens are missing.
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

  /** Records a transcript line written by a subagent: its agentId, or the parent_tool_use_id of an Agent SDK line. */
  sawSubagentLine(agentId: string | undefined, parentToolUseId: string | undefined): void {
    if (agentId !== undefined) this.#agentIds.add(agentId);
    if (parentToolUseId !== undefined) this.#parentToolUseIds.add(parentToolUseId);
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
    const missing = this.#missingSubagents();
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
          `${which} (agentId ${quote(call.agentId)}), but no line of its transcript was read, so its tool calls and tokens are missing. Claude Code writes it to <session>/subagents/agent-<agentId>.jsonl, which is read when the trace path is the folder that holds <session>.jsonl`,
        );
      }
    }
    return out;
  }
}

function unmatchedMessage(call: FoundCall): string {
  const tool = call.name === undefined ? "a tool_call part with no readable name" : `a tool_call part for ${quote(call.name)}`;
  const why = call.callId === undefined ? "with no id, which no tool span can match" : `with id ${quote(call.callId)}, which matches no tool span's gen_ai.tool.call.id`;
  return `${call.file}: span ${quote(call.spanId)} has ${tool} in ${call.attribute} ${why}, so it was not counted as a tool call`;
}

function quote(text: string): string {
  return JSON.stringify(truncateText(text, 100));
}
