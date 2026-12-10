// LLM calls recorded twice by two instrumentation layers. A framework span (LangChain's ChatOpenAI, say) and the
// provider SDK's span inside it (OpenAI's ChatCompletion) describe one model call, so counting both would double LLM
// calls, tokens and cost.
//
// An LLM span's "LLM parent" is the nearest LLM span above it, found by following parentId within its trace through
// "other" spans only. A tool or agent span on the way means the inner call was made by a tool or a subagent, so it is a
// call of its own and has no LLM parent. An LLM span whose only LLM child is one span records the same call as that
// child, and the two are counted once:
// - the call keeps the inner span (its id, name, timing and error) and takes each count from the innermost span that
//   has it: input tokens with their cache parts, output tokens, model and provider. So the provider's own usage is used
//   when it was recorded, and the outer layer's usage when only it was. Counts are never added together.
// - a chain of such spans (three layers) folds into one call the same way.
// Spans are folded only when they cannot hide anything: an outer span is dropped only when it has exactly one LLM
// child, and only when every token count that both record is equal. So the calls counted are never fewer than the LLM
// spans with no LLM child, and each dropped span is a duplicate of the kept one in every count they both give. An LLM
// span with two or more LLM children is counted as a call too (it is not one of them). When the counts of an outer span
// and its only LLM child differ, both are counted, with a note: markscheme cannot tell which is right, and counting
// both can only make a budget stricter. An LLM span in a parentId cycle is counted on its own.

import type { Trace, TraceSpan } from "../types.ts";

/** The LLM calls of some traces, with how many spans were folded into another and how many could not be. */
export interface LlmCalls {
  /**
   * One span per LLM call, in trace order. A folded call is a copy of its innermost span, with the counts it lacks
   * filled in from the outer spans (see the notes at the top of this file).
   */
  calls: TraceSpan[];
  /** Outer LLM spans left out because they record the same call as the one LLM span inside them. */
  folded: number;
  /** Outer LLM spans counted as calls of their own because their token counts differ from the one LLM span inside them. */
  conflicting: number;
}

/** The LLM calls of each trace, one after another (see LlmCalls). */
export function llmCallsOf(traces: readonly Trace[]): LlmCalls {
  const all: LlmCalls = { calls: [], folded: 0, conflicting: 0 };
  for (const t of traces) {
    const one = llmCalls(t);
    for (const c of one.calls) all.calls.push(c);
    all.folded += one.folded;
    all.conflicting += one.conflicting;
  }
  return all;
}

/** The LLM calls of one trace: its LLM spans, with nested spans that record the same call counted once. */
export function llmCalls(trace: Trace): LlmCalls {
  const llm = trace.spans.filter((s) => s.kind === "llm");
  const parents = llmParents(trace.spans);
  const childCount = new Map<TraceSpan, number>();
  for (const s of llm) {
    const p = parents.get(s);
    if (p !== undefined) childCount.set(p, (childCount.get(p) ?? 0) + 1);
  }
  const hasOneChild = (p: TraceSpan): boolean => childCount.get(p) === 1;
  const callOf = new Map<TraceSpan, TraceSpan>();
  let folded = 0;
  let conflicting = 0;
  // A bottom is the innermost span of a call. The worklist grows when a fold stops at an outer span with other counts.
  const bottoms = llm.filter((s) => !hasOneChild(s));
  const isBottom = new Set(bottoms);
  for (let i = 0; i < bottoms.length; i++) {
    const bottom = bottoms[i] as TraceSpan;
    const call: TraceSpan = { ...bottom };
    callOf.set(bottom, call);
    let outer = parents.get(bottom);
    while (outer !== undefined && hasOneChild(outer) && !callOf.has(outer)) {
      if (!sameCounts(call, outer)) {
        conflicting++;
        bottoms.push(outer);
        isBottom.add(outer);
        break;
      }
      fillFrom(call, outer);
      callOf.set(outer, call);
      folded++;
      outer = parents.get(outer);
    }
  }
  const calls: TraceSpan[] = [];
  for (const s of llm) {
    const call = callOf.get(s);
    if (call === undefined) calls.push(s);
    else if (isBottom.has(s)) calls.push(call);
  }
  return { calls, folded, conflicting };
}

/** Trace notes for the LLM spans folded or counted on their own (see LlmCalls). Empty when there are none. */
export function nestedLlmNotes(traces: readonly Trace[]): string[] {
  const { folded, conflicting } = llmCallsOf(traces);
  const notes: string[] = [];
  if (folded > 0) {
    const spans = folded === 1 ? "1 LLM span holds one LLM span" : `${folded} LLM spans each hold one LLM span`;
    const once = folded === 1 ? "the call was counted once" : "each such call was counted once";
    notes.push(`${spans} that records the same call (two instrumentation layers, such as a framework and the provider SDK), so ${once}`);
  }
  if (conflicting > 0) {
    const spans = conflicting === 1 ? "1 LLM span holds one LLM span" : `${conflicting} LLM spans each hold one LLM span`;
    notes.push(`${spans} with different token counts, so markscheme cannot tell whether they record the same call, and both were counted`);
  }
  return notes;
}

/**
 * The LLM parent of each LLM span that has one: the nearest LLM span above it through "other" spans only (see the
 * notes at the top of this file). Each span's walk is cached, so the work is linear in the number of spans, and a
 * parentId cycle ends the walk with no parent.
 */
function llmParents(spans: readonly TraceSpan[]): Map<TraceSpan, TraceSpan> {
  const byId = new Map<string, TraceSpan>();
  for (const s of spans) if (!byId.has(s.id)) byId.set(s.id, s);
  /** For a span id: the LLM span reached by walking up from it (itself, if it is one), or null. */
  const reached = new Map<string, TraceSpan | null>();
  const walk = (start: string | undefined): TraceSpan | null => {
    const path = new Set<string>();
    let id = start;
    let found: TraceSpan | null = null;
    while (id !== undefined) {
      const known = reached.get(id);
      if (known !== undefined) {
        found = known;
        break;
      }
      const span = byId.get(id);
      if (span === undefined || span.kind === "tool" || span.kind === "agent" || path.has(id)) break;
      if (span.kind === "llm") {
        found = span;
        break;
      }
      path.add(id);
      id = span.parentId;
    }
    for (const p of path) reached.set(p, found);
    return found;
  };
  const parents = new Map<TraceSpan, TraceSpan>();
  for (const s of spans) {
    if (s.kind !== "llm") continue;
    const p = walk(s.parentId);
    if (p !== null && p !== s) parents.set(s, p);
  }
  return parents;
}

/** True when every token count that both spans record is equal. */
function sameCounts(a: TraceSpan, b: TraceSpan): boolean {
  const agrees = (x: number | undefined, y: number | undefined): boolean => x === undefined || y === undefined || x === y;
  return agrees(a.inputTokens, b.inputTokens) && agrees(a.outputTokens, b.outputTokens);
}

/**
 * Fills in what `call` lacks from the outer span `outer`: the input count with its cache parts (taken together, so
 * they stay consistent), the output count, the model and the provider. Nothing is added together.
 */
function fillFrom(call: TraceSpan, outer: TraceSpan): void {
  if (call.inputTokens === undefined && outer.inputTokens !== undefined) {
    call.inputTokens = outer.inputTokens;
    delete call.cacheReadTokens;
    delete call.cacheWriteTokens;
    if (outer.cacheReadTokens !== undefined) call.cacheReadTokens = outer.cacheReadTokens;
    if (outer.cacheWriteTokens !== undefined) call.cacheWriteTokens = outer.cacheWriteTokens;
  }
  if (call.outputTokens === undefined && outer.outputTokens !== undefined) call.outputTokens = outer.outputTokens;
  if (call.model === undefined && outer.model !== undefined) call.model = outer.model;
  if (call.provider === undefined && outer.provider !== undefined) call.provider = outer.provider;
}
