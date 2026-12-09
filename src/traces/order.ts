// Grouping spans into traces and putting them in order.

import type { Trace, TraceSpan } from "../types.ts";

/**
 * Sorts spans by start time; input order breaks ties. A span with no start time keeps its place after
 * the timed span before it in input order (or at the front when no timed span comes before it), so
 * the order is total and stable.
 */
export function orderSpans(spans: readonly TraceSpan[]): TraceSpan[] {
  let lastStart = -Infinity;
  const keyed = spans.map((span, index) => {
    if (span.startMs !== null) lastStart = span.startMs;
    return { span, index, key: span.startMs ?? lastStart };
  });
  keyed.sort((a, b) => (a.key === b.key ? a.index - b.index : a.key - b.key));
  return keyed.map((k) => k.span);
}

export interface TraceItem {
  traceId: string;
  format: Trace["format"];
  span: TraceSpan;
}

/** Spans kept per trace. Later spans are dropped with a problem message, so a huge trace cannot exhaust memory. */
export const MAX_SPANS_PER_TRACE = 100_000;

/** Adds a span unless the trace is full. Returns false when it was dropped. */
function addSpan(trace: Trace, span: TraceSpan): boolean {
  if (trace.spans.length >= MAX_SPANS_PER_TRACE) return false;
  trace.spans.push(span);
  return true;
}

function reportDropped(dropped: Map<string, number>, problems: string[] | undefined): void {
  for (const [id, n] of dropped) {
    problems?.push(`trace ${id} has more than ${MAX_SPANS_PER_TRACE} spans, so ${n} later span${n === 1 ? " was" : "s were"} dropped`);
  }
}

/**
 * Groups spans into traces by format and trace id, in order of first appearance. At most MAX_SPANS_PER_TRACE
 * spans are kept per trace; when spans are dropped a message goes into `problems`.
 */
export function groupTraces(items: readonly TraceItem[], file?: string, problems?: string[]): Trace[] {
  const byKey = new Map<string, Trace>();
  const dropped = new Map<string, number>();
  for (const { traceId, format, span } of items) {
    const key = `${format}\u0000${traceId}`;
    let trace = byKey.get(key);
    if (trace === undefined) {
      trace = { id: traceId, format, spans: [] };
      if (file !== undefined) trace.file = file;
      byKey.set(key, trace);
    }
    if (!addSpan(trace, span)) dropped.set(traceId, (dropped.get(traceId) ?? 0) + 1);
  }
  reportDropped(dropped, problems);
  return [...byKey.values()].map((t) => ({ ...t, spans: orderSpans(t.spans) }));
}

/**
 * Merges traces with the same format and id (for example one OTel trace written to two files).
 * The merged trace keeps the first file name and its spans are put back in order. At most
 * MAX_SPANS_PER_TRACE spans are kept per merged trace; when spans are dropped a message goes into `problems`.
 */
export function mergeTraces(traces: readonly Trace[], problems?: string[]): Trace[] {
  const byKey = new Map<string, Trace>();
  const dropped = new Map<string, number>();
  for (const t of traces) {
    const key = `${t.format}\u0000${t.id}`;
    let merged = byKey.get(key);
    if (merged === undefined) {
      merged = { ...t, spans: [] };
      byKey.set(key, merged);
    }
    for (const span of t.spans) if (!addSpan(merged, span)) dropped.set(t.id, (dropped.get(t.id) ?? 0) + 1);
  }
  reportDropped(dropped, problems);
  return [...byKey.values()].map((t) => ({ ...t, spans: orderSpans(t.spans) }));
}
