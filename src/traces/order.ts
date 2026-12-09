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

/** Groups spans into traces by format and trace id, in order of first appearance. */
export function groupTraces(items: readonly TraceItem[], file?: string): Trace[] {
  const byKey = new Map<string, Trace>();
  for (const { traceId, format, span } of items) {
    const key = `${format}\u0000${traceId}`;
    let trace = byKey.get(key);
    if (trace === undefined) {
      trace = { id: traceId, format, spans: [] };
      if (file !== undefined) trace.file = file;
      byKey.set(key, trace);
    }
    trace.spans.push(span);
  }
  return [...byKey.values()].map((t) => ({ ...t, spans: orderSpans(t.spans) }));
}

/**
 * Merges traces with the same format and id (for example one OTel trace written to two files).
 * The merged trace keeps the first file name and its spans are put back in order.
 */
export function mergeTraces(traces: readonly Trace[]): Trace[] {
  const byKey = new Map<string, Trace>();
  for (const t of traces) {
    const key = `${t.format}\u0000${t.id}`;
    const seen = byKey.get(key);
    if (seen === undefined) byKey.set(key, { ...t, spans: [...t.spans] });
    else seen.spans.push(...t.spans);
  }
  return [...byKey.values()].map((t) => ({ ...t, spans: orderSpans(t.spans) }));
}
