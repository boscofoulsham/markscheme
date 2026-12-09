// Trace ingestion: OTel GenAI JSONL (flat lines or OTLP/JSON resourceSpans) and Claude Code / Agent SDK
// transcripts, normalised to Trace. The format is detected line by line, so one file may mix them.
// Trace content is untrusted data: it is parsed, never executed, and tool results are truncated.

import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { Trace } from "../types.ts";
import { TranscriptCollector, isTranscriptLine } from "./claude-code.ts";
import { isRecord, parseJson, truncateText } from "./json.ts";
import { groupTraces, mergeTraces, type TraceItem } from "./order.ts";
import { isFlatSpan, isOtlpEnvelope, spanFromRecord, spansFromEnvelope } from "./otel.ts";

/** Pinned OTel GenAI semantic conventions version (research findings, 9 Dec 2026). */
export const OTEL_SEMCONV_VERSION = "OTel GenAI semconv v0.1.0 (core semconv v1.45.0)";

/** Files over this size are not read. */
export const MAX_TRACE_FILE_BYTES = 50 * 1024 * 1024;
/** Lines over this size are skipped with an error. */
export const MAX_TRACE_LINE_BYTES = 5 * 1024 * 1024;

/** Spans read per file. Later spans are dropped with a problem message, so one file cannot exhaust memory. */
export const MAX_SPANS_PER_FILE = 100_000;
/** Problems reported per file; the rest are counted in one "and N more" line, so bad files cannot flood memory. */
export const MAX_ERRORS_PER_FILE = 20;

const TRACE_EXTENSIONS = /\.(jsonl|ndjson|json)$/i;

/** Collects one file's problems: the first MAX_ERRORS_PER_FILE in full, then only a count. */
class ProblemList {
  private readonly kept: string[] = [];
  private dropped = 0;
  private readonly label: string;
  constructor(label: string) {
    this.label = label;
  }
  add(message: string): void {
    if (this.kept.length < MAX_ERRORS_PER_FILE) this.kept.push(message);
    else this.dropped++;
  }
  list(): string[] {
    return this.dropped === 0 ? [...this.kept] : [...this.kept, `${this.label}: and ${this.dropped} more problem${this.dropped === 1 ? "" : "s"}`];
  }
}

export interface LoadedTraces {
  traces: Trace[];
  /** Files actually read. */
  files: string[];
  /** One message per unreadable file or line; loading never throws for bad content. */
  errors: string[];
}

interface JsonLine {
  lineNo: number;
  value: unknown;
}

/**
 * Parses one file's text, detecting the format per line. A file that is one JSON document spread over
 * several lines (for example a pretty-printed OTLP envelope) is read as a single record. Problems are
 * reported as "<file>:<line>: <message>", at most MAX_ERRORS_PER_FILE of them plus a count of the rest, and
 * at most MAX_SPANS_PER_FILE spans are kept. This function never throws for bad content.
 */
export function parseTraceText(text: string, file?: string): { traces: Trace[]; errors: string[] } {
  const label = file ?? "trace";
  const fallbackTraceId = file === undefined ? "trace" : basename(file);
  const problems = new ProblemList(label);
  const items: TraceItem[] = [];
  const transcripts = new TranscriptCollector(fallbackTraceId);
  let dropped = 0;
  const keep = (item: TraceItem): void => {
    if (items.length < MAX_SPANS_PER_FILE) items.push(item);
    else dropped++;
  };

  for (const { lineNo, value } of jsonLines(text, label, problems)) {
    const at = `${label}:${lineNo}`;
    if (!isRecord(value)) {
      problems.add(`${at}: expected a JSON object`);
    } else if (isOtlpEnvelope(value)) {
      const { spans, problems: found } = spansFromEnvelope(value, fallbackTraceId);
      for (const s of spans) keep({ ...s, format: "otel-genai" });
      for (const p of found) problems.add(`${at}: ${p}`);
    } else if (isFlatSpan(value)) {
      const found: string[] = [];
      keep({ ...spanFromRecord(value, fallbackTraceId, `${fallbackTraceId}:${lineNo}`, found), format: "otel-genai" });
      for (const p of found) problems.add(`${at}: ${p}`);
    } else if (isTranscriptLine(value)) {
      for (const p of transcripts.add(value)) problems.add(`${at}: ${p}`);
    } else {
      problems.add(`${at}: not an OTel span, an OTLP envelope or a Claude Code transcript line`);
    }
  }
  for (const s of transcripts.spans()) keep({ ...s, format: "claude-code" });
  if (dropped > 0) problems.add(`${label}: has more than ${MAX_SPANS_PER_FILE} spans, so ${dropped} later span${dropped === 1 ? " was" : "s were"} dropped`);
  const grouped: string[] = [];
  const traces = groupTraces(items, file, grouped);
  for (const g of grouped) problems.add(`${label}: ${g}`);
  return { traces, errors: problems.list() };
}

/** The lines of `text` with their 1-based numbers, without building an array of every line. */
function* splitLines(text: string): Generator<{ lineNo: number; line: string }> {
  let start = 0;
  let lineNo = 1;
  while (start <= text.length) {
    const end = text.indexOf("\n", start);
    const stop = end === -1 ? text.length : end;
    const line = text.slice(start, stop > start && text.charCodeAt(stop - 1) === 13 ? stop - 1 : stop);
    yield { lineNo, line };
    if (end === -1) return;
    start = end + 1;
    lineNo++;
  }
}

/** Parsed JSON lines, one at a time, or one record when the whole text is a multi-line JSON document. */
function* jsonLines(text: string, label: string, problems: ProblemList): Generator<JsonLine> {
  let first: { lineNo: number; line: string } | undefined;
  for (const l of splitLines(text)) {
    if (l.line.trim() !== "") {
      first = l;
      break;
    }
  }
  if (first === undefined) return;
  if (!tooLong(first.line) && !parseJson(first.line).ok) {
    const whole = parseJson(text);
    if (whole.ok) {
      yield { lineNo: first.lineNo, value: whole.value };
      return;
    }
  }
  for (const { lineNo, line } of splitLines(text)) {
    if (line.trim() === "") continue;
    const at = `${label}:${lineNo}`;
    if (tooLong(line)) {
      problems.add(`${at}: line is over ${MAX_TRACE_LINE_BYTES / 1024 / 1024} MB, so it was skipped`);
      continue;
    }
    const parsed = parseJson(line);
    if (parsed.ok) yield { lineNo, value: parsed.value };
    else problems.add(`${at}: not valid JSON (${truncateText(parsed.reason, 120)})`);
  }
}

/** UTF-8 byte length over the line cap. A UTF-16 code unit takes at most 3 bytes, so short lines skip the count. */
function tooLong(line: string): boolean {
  if (line.length * 3 <= MAX_TRACE_LINE_BYTES) return false;
  return Buffer.byteLength(line, "utf8") > MAX_TRACE_LINE_BYTES;
}

interface TraceFile {
  /** As shown in results and errors: see TracePathDisplay. */
  display: string;
  absolute: string;
}

/**
 * How a trace path is shown in `files` and in error messages, given its absolute form and the path as configured.
 * The default shows the configured path (a directory's files as that directory joined with the file name).
 * The runner passes one that never shows an absolute path, because results.json can be published.
 */
export type TracePathDisplay = (absolute: string, configured: string) => string;

const showConfigured: TracePathDisplay = (_absolute, configured) => configured;

/**
 * Reads trace files. Each path is a file (.jsonl, .json, .ndjson) or a directory (its files with those
 * extensions, not recursive, sorted by name). Relative paths resolve against baseDir. A missing path
 * is reported in errors. Traces with the same format and id in several files are merged. Never throws:
 * every problem, including an unreadable directory, is reported in errors.
 */
export async function loadTraces(paths: readonly string[], baseDir: string, show: TracePathDisplay = showConfigured): Promise<LoadedTraces> {
  const errors: string[] = [];
  const { files, problems } = await listTraceFiles(paths, baseDir, show);
  for (const p of problems) errors.push(p);
  const traces: Trace[] = [];
  const read: string[] = [];
  for (const f of files) {
    const text = await readTraceFile(f, errors);
    if (text === null) continue;
    let parsed: { traces: Trace[]; errors: string[] };
    try {
      parsed = parseTraceText(text, f.display);
    } catch (err) {
      errors.push(`${f.display}: could not be parsed (${(err as Error).message})`);
      continue;
    }
    for (const t of parsed.traces) traces.push(t);
    for (const e of parsed.errors) errors.push(e);
    read.push(f.display);
  }
  const merged = mergeTraces(traces, errors);
  return { traces: merged, files: read, errors };
}

async function listTraceFiles(paths: readonly string[], baseDir: string, show: TracePathDisplay): Promise<{ files: TraceFile[]; problems: string[] }> {
  const files: TraceFile[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  const add = (f: TraceFile) => {
    if (seen.has(f.absolute)) return;
    seen.add(f.absolute);
    files.push(f);
  };
  for (const path of paths) {
    const absolute = resolve(baseDir, path);
    const shown = show(absolute, path);
    const info = await stat(absolute).catch(() => null);
    if (info === null) {
      problems.push(`${shown}: trace path not found`);
    } else if (info.isDirectory()) {
      const entries = await readdir(absolute, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        problems.push(`${shown}: directory could not be read (${err.code ?? err.message})`);
        return [];
      });
      const names = entries
        .filter((e) => !e.isDirectory() && TRACE_EXTENSIONS.test(e.name))
        .map((e) => e.name)
        .sort();
      for (const name of names) add({ display: show(join(absolute, name), join(path, name)), absolute: join(absolute, name) });
    } else if (info.isFile()) {
      add({ display: shown, absolute });
    } else {
      problems.push(`${shown}: not a file or directory`);
    }
  }
  return { files, problems };
}

async function readTraceFile(f: TraceFile, errors: string[]): Promise<string | null> {
  try {
    const info = await stat(f.absolute);
    if (!info.isFile()) {
      errors.push(`${f.display}: not a file`);
      return null;
    }
    if (info.size > MAX_TRACE_FILE_BYTES) {
      errors.push(`${f.display}: file is over ${MAX_TRACE_FILE_BYTES / 1024 / 1024} MB, so it was not read`);
      return null;
    }
    return await readFile(f.absolute, "utf8");
  } catch (err) {
    errors.push(`${f.display}: could not be read (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
    return null;
  }
}
