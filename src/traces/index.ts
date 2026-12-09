// Trace ingestion: OTel GenAI JSONL (flat lines or OTLP/JSON resourceSpans) and Claude Code / Agent SDK
// transcripts, normalised to Trace. CONTRACT stub by the lead; the traces builder implements it.
// Trace content is untrusted data: it is parsed, never executed, and tool results are truncated.

import type { Trace } from "../types.ts";

/** Pinned OTel GenAI semantic conventions version (set by the traces builder from research). */
export const OTEL_SEMCONV_VERSION = "unpinned";

export interface LoadedTraces {
  traces: Trace[];
  /** Files actually read. */
  files: string[];
  /** One message per unreadable file or line; loading never throws for bad content. */
  errors: string[];
}

/** Parses one file's text, detecting the format per line. */
export function parseTraceText(text: string, file?: string): { traces: Trace[]; errors: string[] } {
  void text;
  void file;
  throw new Error("not implemented");
}

/**
 * Reads trace files. Each path is a file (.jsonl, .json, .ndjson) or a directory (its files with those
 * extensions, not recursive, sorted by name). Relative paths resolve against baseDir. A missing path
 * is reported in errors.
 */
export async function loadTraces(paths: readonly string[], baseDir: string): Promise<LoadedTraces> {
  void paths;
  void baseDir;
  throw new Error("not implemented");
}
