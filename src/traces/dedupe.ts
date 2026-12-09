// Spans sent more than once. OTLP exporters retry a batch when they get no answer, so the same span can arrive twice,
// in one file or in two. Counting both copies would double LLM calls, tokens, cost and tool calls.
//
// A span is recognised by its format, trace id and span id, and only when the source gave it that span id (ids the
// reader makes up for spans without one are never matched). The first copy is kept. A later copy whose fields, as
// markscheme reads them, are the same is dropped and counted in a note: nothing was lost, so it is not a trace error.
// A later copy with the same ids but other content is dropped too, with a trace error, because one of the two copies
// is wrong and markscheme cannot tell which: checks that need the full trace then return an error (fail closed).

import { createHash } from "node:crypto";
import type { Trace, TraceSpan } from "../types.ts";
import { canonicalJson, nestedTooDeep, truncateText } from "./json.ts";

/** A span read from a trace file, before it is grouped into a trace. */
export interface SpanCopy {
  traceId: string;
  format: Trace["format"];
  span: TraceSpan;
  /** True when the source gave the span its id, so a re-sent copy can be recognised by it. */
  idFromSource?: boolean;
}

/** What one file added: a note about identical copies dropped, and a trace error about copies that differ. */
export interface DuplicateReport {
  note?: string;
  problem?: string;
}

/** Longest trace id or span id quoted in a message. */
const MAX_QUOTED_ID = 100;

/**
 * Keeps the first copy of each span. Use one instance for every file of a load, so copies in two files are caught,
 * and call fileReport after each file for that file's messages.
 */
export class SpanDeduper {
  /** Fingerprint of the first copy of each span, by key; null when the span cannot be compared safely. */
  readonly #firstCopies = new Map<string, string | null>();
  #identical = 0;
  #different = 0;
  #firstDifferent: SpanCopy | undefined;

  /** True when this is the first copy of the span (or the span has no source id), so it should be kept. */
  admit(copy: SpanCopy): boolean {
    if (copy.idFromSource !== true) return true;
    const key = `${copy.format}\u0000${copy.traceId}\u0000${copy.span.id}`;
    const print = fingerprint(copy);
    if (!this.#firstCopies.has(key)) {
      this.#firstCopies.set(key, print);
      return true;
    }
    const first = this.#firstCopies.get(key);
    if (print !== null && print === first) {
      this.#identical++;
    } else {
      this.#different++;
      this.#firstDifferent ??= copy;
    }
    return false;
  }

  /** Messages for the copies dropped since the last call, labelled with `label` (the file). Resets the counts. */
  fileReport(label: string): DuplicateReport {
    const report: DuplicateReport = {};
    if (this.#identical > 0) report.note = `${label}: ${plural(this.#identical, "repeated span")} with the same trace id, span id and content ${this.#identical === 1 ? "was" : "were"} dropped, so ${this.#identical === 1 ? "it was" : "they were"} counted once`;
    if (this.#firstDifferent !== undefined) {
      const { traceId, span } = this.#firstDifferent;
      const example = `first: trace ${quote(traceId)}, span ${quote(span.id)}`;
      report.problem = `${label}: ${plural(this.#different, "span")} ${this.#different === 1 ? "has" : "have"} the trace id and span id of an earlier span but different content (${example}), so only the first copy was kept`;
    }
    this.#identical = 0;
    this.#different = 0;
    this.#firstDifferent = undefined;
    return report;
  }
}

/**
 * A digest of every field markscheme reads from the span, so equal digests mean equal spans to every check. A span
 * nested too deep to compare in full (through its tool arguments) gives null, which never matches, so such a copy is
 * treated as different.
 */
function fingerprint({ traceId, format, span }: SpanCopy): string | null {
  const fields = { traceId, format, span };
  if (nestedTooDeep(fields)) return null;
  return createHash("sha256").update(canonicalJson(fields)).digest("base64");
}

function quote(id: string): string {
  return JSON.stringify(truncateText(id, MAX_QUOTED_ID));
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
