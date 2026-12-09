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

const TRACE_EXTENSIONS = /\.(jsonl|ndjson|json)$/i;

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
 * reported as "<file>:<line>: <message>"; this function never throws for bad content.
 */
export function parseTraceText(text: string, file?: string): { traces: Trace[]; errors: string[] } {
  const label = file ?? "trace";
  const fallbackTraceId = file === undefined ? "trace" : basename(file);
  const errors: string[] = [];
  const items: TraceItem[] = [];
  const transcripts = new TranscriptCollector(fallbackTraceId);

  for (const { lineNo, value } of jsonLines(text, label, errors)) {
    const at = `${label}:${lineNo}`;
    if (!isRecord(value)) {
      errors.push(`${at}: expected a JSON object`);
    } else if (isOtlpEnvelope(value)) {
      const { spans, problems } = spansFromEnvelope(value, fallbackTraceId);
      for (const s of spans) items.push({ ...s, format: "otel-genai" });
      for (const p of problems) errors.push(`${at}: ${p}`);
    } else if (isFlatSpan(value)) {
      items.push({ ...spanFromRecord(value, fallbackTraceId, `${fallbackTraceId}:${lineNo}`), format: "otel-genai" });
    } else if (isTranscriptLine(value)) {
      for (const p of transcripts.add(value)) errors.push(`${at}: ${p}`);
    } else {
      errors.push(`${at}: not an OTel span, an OTLP envelope or a Claude Code transcript line`);
    }
  }
  for (const s of transcripts.spans()) items.push({ ...s, format: "claude-code" });
  return { traces: groupTraces(items, file), errors };
}

/** Splits text into parsed JSON lines, or one record when the whole text is a multi-line JSON document. */
function jsonLines(text: string, label: string, errors: string[]): JsonLine[] {
  const lines = text.split(/\r?\n/);
  const first = lines.findIndex((l) => l.trim() !== "");
  if (first === -1) return [];
  const firstLine = lines[first] as string;
  if (!tooLong(firstLine) && !parseJson(firstLine).ok) {
    const whole = parseJson(text);
    if (whole.ok) return [{ lineNo: first + 1, value: whole.value }];
  }
  const out: JsonLine[] = [];
  for (const [i, line] of lines.entries()) {
    if (line.trim() === "") continue;
    const at = `${label}:${i + 1}`;
    if (tooLong(line)) {
      errors.push(`${at}: line is over ${MAX_TRACE_LINE_BYTES / 1024 / 1024} MB, so it was skipped`);
      continue;
    }
    const parsed = parseJson(line);
    if (parsed.ok) out.push({ lineNo: i + 1, value: parsed.value });
    else errors.push(`${at}: not valid JSON (${truncateText(parsed.reason, 120)})`);
  }
  return out;
}

/** UTF-8 byte length over the line cap. A UTF-16 code unit takes at most 3 bytes, so short lines skip the count. */
function tooLong(line: string): boolean {
  if (line.length * 3 <= MAX_TRACE_LINE_BYTES) return false;
  return Buffer.byteLength(line, "utf8") > MAX_TRACE_LINE_BYTES;
}

interface TraceFile {
  /** As shown in results and errors: the configured path, or that directory joined with the file name. */
  display: string;
  absolute: string;
}

/**
 * Reads trace files. Each path is a file (.jsonl, .json, .ndjson) or a directory (its files with those
 * extensions, not recursive, sorted by name). Relative paths resolve against baseDir. A missing path
 * is reported in errors. Traces with the same format and id in several files are merged.
 */
export async function loadTraces(paths: readonly string[], baseDir: string): Promise<LoadedTraces> {
  const errors: string[] = [];
  const { files, problems } = await listTraceFiles(paths, baseDir);
  errors.push(...problems);
  const traces: Trace[] = [];
  const read: string[] = [];
  for (const f of files) {
    const text = await readTraceFile(f, errors);
    if (text === null) continue;
    const parsed = parseTraceText(text, f.display);
    traces.push(...parsed.traces);
    errors.push(...parsed.errors);
    read.push(f.display);
  }
  return { traces: mergeTraces(traces), files: read, errors };
}

async function listTraceFiles(paths: readonly string[], baseDir: string): Promise<{ files: TraceFile[]; problems: string[] }> {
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
    const info = await stat(absolute).catch(() => null);
    if (info === null) {
      problems.push(`${path}: trace path not found`);
    } else if (info.isDirectory()) {
      const names = (await readdir(absolute, { withFileTypes: true }))
        .filter((e) => !e.isDirectory() && TRACE_EXTENSIONS.test(e.name))
        .map((e) => e.name)
        .sort();
      for (const name of names) add({ display: join(path, name), absolute: join(absolute, name) });
    } else if (info.isFile()) {
      add({ display: path, absolute });
    } else {
      problems.push(`${path}: not a file or directory`);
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
