// Trace ingestion: OTel GenAI JSONL (flat lines or OTLP/JSON resourceSpans) and Claude Code / Agent SDK
// transcripts, normalised to Trace. The format is detected line by line, so one file may mix them.
// A span sent twice (same format, trace id and span id) is counted once: see dedupe.ts. Links that must hold across the
// files of a load (a subagent's transcript, the tool span of a tool_call in a message) are checked in links.ts.
// Trace content is untrusted data: it is parsed, never executed, and tool results are truncated.

import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { Trace } from "../types.ts";
import { TranscriptCollector, isTranscriptLine } from "./claude-code.ts";
import { SpanDeduper, type SpanCopy } from "./dedupe.ts";
import { isRecord, parseJson, truncateText, type JsonRecord } from "./json.ts";
import { TraceLinks } from "./links.ts";
import { groupTraces, mergeTraces } from "./order.ts";
import { isFlatSpan, isOtlpEnvelope, spanFromRecord, spansFromEnvelope, type ParsedSpan } from "./otel.ts";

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

/** Trace files read per load, counting every path and every folder. Later files are not read, with a problem. */
export const MAX_TRACE_FILES = 1000;
/** How many levels of subfolders a folder read with all its subfolders is walked; deeper ones are reported. */
export const MAX_TRACE_FOLDER_DEPTH = 5;

const TRACE_EXTENSIONS = /\.(jsonl|ndjson|json)$/i;
/** The folder in which Claude Code writes a session's subagent transcripts: <project>/<session>/subagents/. */
const SUBAGENTS_FOLDER = "subagents";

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
  /**
   * Messages about content that was skipped without losing anything, such as repeated copies of a span. Unlike
   * errors, they do not stop a check that needs the full trace from passing.
   */
  notes: string[];
}

/** One file's traces, with its problems (see LoadedTraces.errors) and notes (see LoadedTraces.notes). */
export interface ParsedTraceText {
  traces: Trace[];
  errors: string[];
  /** Left out when there are none. */
  notes?: string[];
}

interface JsonLine {
  lineNo: number;
  value: unknown;
}

/**
 * Parses one file's text, detecting the format per line. A file that is one JSON document spread over
 * several lines (for example a pretty-printed OTLP envelope) is read as a single record. Problems are
 * reported as "<file>:<line>: <message>", at most MAX_ERRORS_PER_FILE of them plus a count of the rest, and
 * at most MAX_SPANS_PER_FILE spans are kept. A repeated span is kept once, with one note (identical copies) or one
 * problem (copies that differ) for the file. Links that do not hold within the text (a subagent whose lines are not
 * in it, a tool_call part with no tool span: see links.ts) are problems too. This function never throws for bad content.
 */
export function parseTraceText(text: string, file?: string): ParsedTraceText {
  const links = new TraceLinks();
  const parsed = parseFileText(text, file, new SpanDeduper(), links);
  return { ...parsed, errors: [...parsed.errors, ...links.problems()] };
}

/**
 * parseTraceText with a deduper and links shared by every file of a load, so a span repeated in a later file is caught
 * too, and a link can be made from one file to another.
 */
function parseFileText(text: string, file: string | undefined, deduper: SpanDeduper, links: TraceLinks): ParsedTraceText {
  const label = file ?? "trace";
  const fallbackTraceId = file === undefined ? "trace" : basename(file);
  const problems = new ProblemList(label);
  const items: SpanCopy[] = [];
  const transcripts = new TranscriptCollector(fallbackTraceId, label, links);
  let dropped = 0;
  const keep = (parsed: ParsedSpan, format: SpanCopy["format"]): void => {
    const { messageToolCalls, ...rest } = parsed;
    const item: SpanCopy = { ...rest, format };
    if (!deduper.admit(item)) return;
    if (item.span.tool?.callId !== undefined) links.sawToolSpan(item.span.tool.callId);
    if (messageToolCalls !== undefined) links.expectToolSpans(label, item.span.id, messageToolCalls);
    if (items.length < MAX_SPANS_PER_FILE) items.push(item);
    else dropped++;
  };

  for (const { lineNo, value } of jsonLines(text, label, problems)) {
    const at = `${label}:${lineNo}`;
    if (!isRecord(value)) {
      problems.add(`${at}: expected a JSON object`);
    } else if (isOtlpEnvelope(value)) {
      const { spans, problems: found } = spansFromEnvelope(value, fallbackTraceId);
      for (const s of spans) keep(s, "otel-genai");
      for (const p of found) problems.add(`${at}: ${p}`);
    } else if (isFlatSpan(value)) {
      const found: string[] = [];
      keep(spanFromRecord(value, fallbackTraceId, `${fallbackTraceId}:${lineNo}`, found), "otel-genai");
      for (const p of found) problems.add(`${at}: ${p}`);
    } else if (isTranscriptLine(value)) {
      for (const p of transcripts.add(value)) problems.add(`${at}: ${p}`);
    } else if (!isSubagentManifest(value)) {
      problems.add(`${at}: not an OTel span, an OTLP envelope or a Claude Code transcript line`);
    }
  }
  for (const s of transcripts.spans()) keep(s, "claude-code");
  const duplicates = deduper.fileReport(label);
  if (duplicates.problem !== undefined) problems.add(duplicates.problem);
  if (dropped > 0) problems.add(`${label}: has more than ${MAX_SPANS_PER_FILE} spans, so ${dropped} later span${dropped === 1 ? " was" : "s were"} dropped`);
  const grouped: string[] = [];
  const traces = groupTraces(items, file, grouped);
  for (const g of grouped) problems.add(`${label}: ${g}`);
  const parsed: ParsedTraceText = { traces, errors: problems.list() };
  if (duplicates.note !== undefined) parsed.notes = [duplicates.note];
  return parsed;
}

/**
 * True for the manifest Claude Code writes beside a subagent transcript (agent-<agentId>.meta.json: agentType,
 * description, toolUseId, ...). It holds no spans, so it is skipped without a problem.
 */
function isSubagentManifest(v: JsonRecord): boolean {
  return typeof v.agentType === "string" && v.type === undefined;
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

/** A trace path: a file or a folder, read as loadTraces says, or a folder to read with all its subfolders. */
export type TraceSource = string | { path: string; allSubfolders: true };

/**
 * Reads trace files. Each source is a file (.jsonl, .json, .ndjson) or a folder. A folder gives its files with those
 * extensions, sorted by name, and then Claude Code's subagent transcripts: the files in its `subagents` folder and in
 * the `subagents` folder of each of its subfolders (<project>/<session>/subagents/agent-<agentId>.jsonl). Its other
 * subfolders are not read, since Claude Code keeps other data there (tool-results, mcp-tasks, memory). A source
 * `{ path, allSubfolders: true }` is read with every subfolder instead, up to MAX_TRACE_FOLDER_DEPTH levels down (the
 * runner uses it for the folder an agent writes its traces to). Links to folders are never followed. At most
 * MAX_TRACE_FILES files are read; the rest are counted in a problem. Relative paths resolve against baseDir. A missing
 * path is reported in errors. Traces with the same format and id in several files are merged, and a span already read
 * from an earlier file is not counted again (see parseTraceText). Never throws: every problem, including an unreadable
 * folder, is reported in errors.
 */
export async function loadTraces(paths: readonly TraceSource[], baseDir: string, show: TracePathDisplay = showConfigured): Promise<LoadedTraces> {
  const errors: string[] = [];
  const notes: string[] = [];
  const { files, problems } = await listTraceFiles(paths, baseDir, show);
  for (const p of problems) errors.push(p);
  const traces: Trace[] = [];
  const read: string[] = [];
  const deduper = new SpanDeduper();
  const links = new TraceLinks();
  for (const f of files) {
    const text = await readTraceFile(f, errors);
    if (text === null) continue;
    let parsed: ParsedTraceText;
    try {
      parsed = parseFileText(text, f.display, deduper, links);
    } catch (err) {
      errors.push(`${f.display}: could not be parsed (${(err as Error).message})`);
      // Clears this file's duplicate counts, so they are not reported against the next file.
      deduper.fileReport(f.display);
      continue;
    }
    for (const t of parsed.traces) traces.push(t);
    for (const e of parsed.errors) errors.push(e);
    for (const n of parsed.notes ?? []) notes.push(n);
    read.push(f.display);
  }
  for (const p of links.problems()) errors.push(p);
  const merged = mergeTraces(traces, errors);
  return { traces: merged, files: read, errors, notes };
}

/** A folder to list: its absolute path and the path shown for it (see TracePathDisplay). */
interface Folder {
  absolute: string;
  configured: string;
}

/** The files found so far, each once, at most MAX_TRACE_FILES, with the problems met on the way. */
class FileList {
  readonly files: TraceFile[] = [];
  readonly problems: string[] = [];
  readonly #seen = new Set<string>();
  #overflow = 0;
  #foldersRead = 0;
  readonly #show: TracePathDisplay;

  constructor(show: TracePathDisplay) {
    this.#show = show;
  }

  /** The folder `name` inside `folder`. */
  child(folder: Folder, name: string): Folder {
    return { absolute: join(folder.absolute, name), configured: join(folder.configured, name) };
  }

  shown(folder: Folder): string {
    return this.#show(folder.absolute, folder.configured);
  }

  add(file: Folder): void {
    if (this.#seen.has(file.absolute)) return;
    this.#seen.add(file.absolute);
    if (this.files.length < MAX_TRACE_FILES) this.files.push({ display: this.shown(file), absolute: file.absolute });
    else this.#overflow++;
  }

  /** The folder's entries, or null (with a problem) when it cannot be read or too many folders were read already. */
  async entries(folder: Folder): Promise<Dirent[] | null> {
    if (this.#foldersRead >= MAX_TRACE_FILES) {
      this.problems.push(`${this.shown(folder)}: more than ${MAX_TRACE_FILES} folders were listed, so it was not read`);
      return null;
    }
    this.#foldersRead++;
    try {
      return await readdir(folder.absolute, { withFileTypes: true });
    } catch (err) {
      this.problems.push(`${this.shown(folder)}: directory could not be read (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
      return null;
    }
  }

  /** Every problem, with one more for the files past MAX_TRACE_FILES. */
  allProblems(): string[] {
    if (this.#overflow === 0) return [...this.problems];
    const files = this.#overflow === 1 ? "1 more trace file was" : `${this.#overflow} more trace files were`;
    return [...this.problems, `${files} found but not read, since at most ${MAX_TRACE_FILES} are read at a time`];
  }
}

async function listTraceFiles(sources: readonly TraceSource[], baseDir: string, show: TracePathDisplay): Promise<{ files: TraceFile[]; problems: string[] }> {
  const list = new FileList(show);
  for (const source of sources) {
    const path = typeof source === "string" ? source : source.path;
    const target: Folder = { absolute: resolve(baseDir, path), configured: path };
    const info = await stat(target.absolute).catch(() => null);
    if (info === null) {
      list.problems.push(`${list.shown(target)}: trace path not found`);
    } else if (info.isDirectory()) {
      if (typeof source === "string") await addFolderWithSubagents(list, target);
      else await addFolderTree(list, target, 0);
    } else if (info.isFile()) {
      list.add(target);
    } else {
      list.problems.push(`${list.shown(target)}: not a file or directory`);
    }
  }
  return { files: list.files, problems: list.allProblems() };
}

/** Adds a folder's trace files in name order, and returns its real subfolders (not links) in name order. */
function addTraceFiles(list: FileList, folder: Folder, entries: readonly Dirent[]): string[] {
  for (const name of entries.filter((e) => !e.isDirectory() && TRACE_EXTENSIONS.test(e.name)).map((e) => e.name).sort()) list.add(list.child(folder, name));
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

/** A folder's trace files, then those of its `subagents` folder and of each subfolder's `subagents` folder. */
async function addFolderWithSubagents(list: FileList, folder: Folder): Promise<void> {
  const entries = await list.entries(folder);
  if (entries === null) return;
  const subfolders = addTraceFiles(list, folder, entries);
  if (subfolders.includes(SUBAGENTS_FOLDER)) await addSubagents(list, list.child(folder, SUBAGENTS_FOLDER));
  for (const name of subfolders) {
    if (name === SUBAGENTS_FOLDER) continue;
    const subagents = list.child(list.child(folder, name), SUBAGENTS_FOLDER);
    const info = await lstat(subagents.absolute).catch((err: NodeJS.ErrnoException) => err);
    if (info instanceof Error) {
      if (info.code !== "ENOENT" && info.code !== "ENOTDIR") list.problems.push(`${list.shown(subagents)}: could not be checked for subagent transcripts (${info.code ?? info.message})`);
    } else if (info.isDirectory()) {
      await addSubagents(list, subagents);
    }
  }
}

/** The trace files of a `subagents` folder (its own subfolders are not read: Claude Code keeps every level here). */
async function addSubagents(list: FileList, folder: Folder): Promise<void> {
  const entries = await list.entries(folder);
  if (entries !== null) addTraceFiles(list, folder, entries);
}

/** A folder's trace files, then each subfolder's, in name order, up to MAX_TRACE_FOLDER_DEPTH levels down. */
async function addFolderTree(list: FileList, folder: Folder, depth: number): Promise<void> {
  const entries = await list.entries(folder);
  if (entries === null) return;
  for (const link of entries.filter((e) => e.isSymbolicLink() && !TRACE_EXTENSIONS.test(e.name))) {
    list.problems.push(`${list.shown(list.child(folder, link.name))}: is a symbolic link, so it was not followed`);
  }
  for (const name of addTraceFiles(list, folder, entries)) {
    const child = list.child(folder, name);
    if (depth >= MAX_TRACE_FOLDER_DEPTH) list.problems.push(`${list.shown(child)}: is more than ${MAX_TRACE_FOLDER_DEPTH} folders deep, so it was not read`);
    else await addFolderTree(list, child, depth + 1);
  }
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
