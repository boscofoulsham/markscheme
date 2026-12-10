// Trace ingestion: OTel GenAI JSONL (flat lines, OTLP/JSON resourceSpans or the Python SDK's span JSON) and Claude
// Code / Agent SDK transcripts, normalised to Trace. The format is detected line by line, so one file may mix them.
// A load whose OTel spans hold no LLM call and no tool call is a problem: see noCallsProblem.
// A span sent twice (same format, trace id and span id) is counted once: see dedupe.ts. Links that must hold across the
// files of a load (a subagent's transcript and the parent call that ran it, the tool span of a tool call that a model
// asked for) are checked in links.ts. A folder in `traces:` that holds more than one Claude Code session is refused:
// see loadTraces.
// Trace content is untrusted data: it is parsed, never executed, and tool results are truncated.

import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { Trace, TraceSpan } from "../types.ts";
import { CopiedPrefix, TranscriptCollector, isTranscriptLine } from "./claude-code.ts";
import { SpanDeduper, type SpanCopy } from "./dedupe.ts";
import { isRecord, parseJson, truncateText, type JsonRecord } from "./json.ts";
import { TraceLinks, type ToolSpanSeen } from "./links.ts";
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
/** Most session files named when a folder is refused for holding several sessions. */
const MAX_NAMED_SESSIONS = 5;

/** Collects one file's problems (or notes): the first MAX_ERRORS_PER_FILE in full, then only a count. */
class ProblemList {
  private readonly kept: string[] = [];
  private dropped = 0;
  private readonly label: string;
  private readonly noun: string;
  constructor(label: string, noun = "problem") {
    this.label = label;
    this.noun = noun;
  }
  add(message: string): void {
    if (this.kept.length < MAX_ERRORS_PER_FILE) this.kept.push(message);
    else this.dropped++;
  }
  list(): string[] {
    return this.dropped === 0 ? [...this.kept] : [...this.kept, `${this.label}: and ${this.dropped} more ${this.noun}${this.dropped === 1 ? "" : "s"}`];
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

/** One file of a load, parsed: ParsedTraceText with the Claude Code sessions whose own (not subagent) lines it holds. */
interface ParsedFile extends ParsedTraceText {
  mainSessions: string[];
}

interface JsonLine {
  lineNo: number;
  value: unknown;
}

/**
 * Parses one file's text, detecting the format per line. A file that is one JSON document spread over
 * several lines (for example a pretty-printed OTLP envelope) is read as a single record, and a file of such objects
 * one after another (the Python SDK's ConsoleSpanExporter) as one record each. Problems are
 * reported as "<file>:<line>: <message>", at most MAX_ERRORS_PER_FILE of them plus a count of the rest, and
 * at most MAX_SPANS_PER_FILE spans are kept. A repeated span is kept once, with one note (identical copies) or one
 * problem (copies that differ) for the file. A tool call whose arguments are text but not JSON keeps no arguments, with
 * a note (see readToolArgs in json.ts). Links that do not hold within the text (a subagent whose lines are not in it,
 * subagent lines with no parent call, a requested tool call with no tool span: see links.ts) are problems too. This
 * function never throws for bad content. The text is taken as a whole load, so OTel spans with no LLM or tool call
 * among them are a problem too (see noCallsProblem).
 */
export function parseTraceText(text: string, file?: string): ParsedTraceText {
  const links = new TraceLinks();
  const parsed = parseFileText(text, file, new SpanDeduper(), links);
  const result: ParsedTraceText = { traces: parsed.traces, errors: [...parsed.errors, ...links.problems(), ...noCallsProblem(parsed.traces)] };
  if (parsed.notes !== undefined) result.notes = parsed.notes;
  return result;
}

/**
 * parseTraceText with a deduper and links shared by every file of a load, so a span repeated in a later file is caught
 * too, and a link can be made from one file to another.
 */
function parseFileText(text: string, file: string | undefined, deduper: SpanDeduper, links: TraceLinks): ParsedFile {
  const label = file ?? "trace";
  const fallbackTraceId = file === undefined ? "trace" : basename(file);
  const problems = new ProblemList(label);
  const argNotes = new ProblemList(label, "note");
  const items: SpanCopy[] = [];
  const transcripts = new TranscriptCollector(fallbackTraceId, label, links);
  const copied = new CopiedPrefix(sessionNamed(file));
  const readTranscript = (lines: Iterable<{ at: string; line: JsonRecord }>): void => {
    for (const { at, line } of lines) for (const p of transcripts.add(line)) problems.add(`${at}: ${p}`);
  };
  let dropped = 0;
  const keep = (parsed: ParsedSpan, format: SpanCopy["format"]): void => {
    const { requestedCalls, unreadArgs, handoffTo, ...rest } = parsed;
    const item: SpanCopy = { ...rest, format };
    if (!deduper.admit(item)) return;
    if (unreadArgs !== undefined) argNotes.add(unreadArgsNote(label, item.span, unreadArgs));
    if (item.span.tool !== undefined) links.sawToolSpan(toolSpanSeen(item, item.span.tool, label, handoffTo));
    if (requestedCalls !== undefined) links.expectToolSpans({ file: label, traceId: item.traceId, spanId: item.span.id, startMs: item.span.startMs }, requestedCalls);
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
      readTranscript(copied.take(at, value));
    } else if (!isSubagentManifest(value)) {
      problems.add(`${at}: not an OTel span, an OTLP envelope or a Claude Code transcript line`);
    }
  }
  readTranscript(copied.finish());
  for (const s of transcripts.spans()) keep(s, "claude-code");
  const duplicates = deduper.fileReport(label);
  if (duplicates.problem !== undefined) problems.add(duplicates.problem);
  if (dropped > 0) problems.add(`${label}: has more than ${MAX_SPANS_PER_FILE} spans, so ${dropped} later span${dropped === 1 ? " was" : "s were"} dropped`);
  const grouped: string[] = [];
  const traces = groupTraces(items, file, grouped);
  for (const g of grouped) problems.add(`${label}: ${g}`);
  const parsed: ParsedFile = { traces, errors: problems.list(), mainSessions: transcripts.mainSessions() };
  const copiedNote = copied.note(label);
  const notes = [...(duplicates.note === undefined ? [] : [duplicates.note]), ...(copiedNote === undefined ? [] : [copiedNote]), ...argNotes.list()];
  if (notes.length > 0) parsed.notes = notes;
  return parsed;
}

/** A tool span (whose tool is `tool`, read from `file`) as links.ts matches it. `handoffTo` is set for an openai-agents handoff. */
function toolSpanSeen(item: SpanCopy, tool: NonNullable<TraceSpan["tool"]>, file: string, handoffTo: string | undefined): ToolSpanSeen {
  const seen: ToolSpanSeen = { traceId: item.traceId, name: tool.name, startMs: item.span.startMs };
  if (tool.callId !== undefined) seen.callId = tool.callId;
  if (handoffTo !== undefined) seen.handoff = { file, spanId: item.span.id, toAgent: handoffTo };
  return seen;
}

/** The session a file is named after: <session>.jsonl gives <session>. Undefined for any other name or no file. */
function sessionNamed(file: string | undefined): string | undefined {
  if (file === undefined) return undefined;
  const match = /^(.+)\.jsonl$/i.exec(basename(file));
  return match?.[1];
}

/** The note for a tool call whose arguments could not be read (`why`), so they count as not recorded. */
function unreadArgsNote(label: string, span: TraceSpan, why: string): string {
  const name = span.tool === undefined ? "" : ` to ${JSON.stringify(truncateText(span.tool.name, 100))}`;
  return `${label}: tool call ${JSON.stringify(truncateText(span.id, 100))}${name}: ${why}, so its arguments count as not recorded`;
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
    const documents = jsonDocuments(text);
    if (documents !== undefined) {
      yield* documents;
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
    else problems.add(`${at}: not valid JSON (${jsonErrorClass(parsed.reason, line)})`);
  }
}

/**
 * Why a trace line is not JSON, as one of three fixed reasons, so the problem never repeats any of the line's text:
 * Node's own message quotes the start of the line, and a suite's `traces:` path can point at any file, a .env file
 * included. "cut off before the value ends" when the line ends inside a value (it may have hit a length limit), "text
 * after the value" when more follows a whole value, and "unexpected character" for anything else.
 */
function jsonErrorClass(reason: string, line: string): string {
  const position = /at position (\d+)/.exec(reason)?.[1];
  const endsEarly = /Unexpected end of JSON input|Unterminated string/.test(reason) || (position !== undefined && Number(position) >= line.trimEnd().length);
  if (endsEarly) return "cut off before the value ends";
  if (/after JSON/.test(reason)) return "text after the value";
  return "unexpected character";
}

/**
 * The JSON objects of a text that holds several of them one after another, each spread over several lines, as the
 * Python SDK's ConsoleSpanExporter writes them (span.to_json() with an indent of 4, then a line break). Each is given
 * with the number of the line it starts on. Undefined unless the whole text is such objects with only white space
 * between them, and each parses, so a broken file is still reported line by line.
 */
function jsonDocuments(text: string): JsonLine[] | undefined {
  const found: JsonLine[] = [];
  let lineNo = 1;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "\n") lineNo++;
    if (c === " " || c === "\t" || c === "\r" || c === "\n") {
      i++;
      continue;
    }
    if (c !== "{") return undefined;
    const end = objectEnd(text, i);
    if (end === undefined) return undefined;
    const parsed = parseJson(text.slice(i, end));
    if (!parsed.ok) return undefined;
    found.push({ lineNo, value: parsed.value });
    for (let j = i; j < end; j++) if (text.charCodeAt(j) === 10) lineNo++;
    i = end;
  }
  return found.length > 1 ? found : undefined;
}

/** The index just past the JSON object that starts at `start`, found by matching braces outside strings, or undefined. */
function objectEnd(text: string, start: number): number | undefined {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
    } else if (c === "{" || c === "[") {
      depth++;
    } else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return undefined;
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
  /** The `traces:` folder that listed it, when a folder did (see loadTraces). */
  folder?: SourceFolder;
}

/** A folder given as a trace path, as shown in messages. Its absolute path tells it apart from other folders. */
interface SourceFolder {
  absolute: string;
  shown: string;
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
 * Reads trace files. Each source is a file (.jsonl, .json, .ndjson) or a folder. A folder gives, in this order: the
 * file beside it named after it with .jsonl added, when there is one (Claude Code writes a session's own transcript to
 * <project>/<session>.jsonl, beside the <session> folder that holds only its subagents); its own files with those
 * extensions, sorted by name; and Claude Code's subagent transcripts, the files in its `subagents` folder and in the
 * `subagents` folder of each of its subfolders (<project>/<session>/subagents/agent-<agentId>.jsonl). Its other
 * subfolders are not read, since Claude Code keeps other data there (tool-results, mcp-tasks, memory). A source
 * `{ path, allSubfolders: true }` is read with every subfolder instead, up to MAX_TRACE_FOLDER_DEPTH levels down (the
 * runner uses it for the folder an agent writes its traces to). Links to folders are never followed. At most
 * MAX_TRACE_FILES files are read; the rest are counted in a problem. Relative paths resolve against baseDir. A missing
 * path is reported in errors. Traces with the same format and id in several files are merged, and a span already read
 * from an earlier file is not counted again (see parseTraceText).
 * A folder source whose files hold the own lines of more than one Claude Code session (a live project folder holds
 * every session run there) is refused: none of its files is read, and an error names the session files. Merged, the
 * sessions would make one trajectory, so a check could pass on another session's calls. The lines a continued session
 * copied from the earlier one are not counted, so they do not make a second session (see CopiedPrefix). Never throws: every problem,
 * including an unreadable folder, is reported in errors.
 */
export async function loadTraces(paths: readonly TraceSource[], baseDir: string, show: TracePathDisplay = showConfigured): Promise<LoadedTraces> {
  const { files, problems } = await listTraceFiles(paths, baseDir, show);
  const first = await readTraceFiles(files);
  const refused = foldersWithSeveralSessions(first.sessions);
  const loaded = refused.size === 0 ? first : await readTraceFiles(files.filter((f) => f.folder === undefined || !refused.has(f.folder.absolute)));
  return { traces: loaded.traces, files: loaded.files, errors: [...problems, ...refused.values(), ...loaded.errors, ...noCallsProblem(loaded.traces)], notes: loaded.notes };
}

/**
 * A problem when the OTel spans of a load hold no LLM call and no tool call while some span was read: the spans may
 * come from an instrumentation whose attributes markscheme does not read, so a check that needs a call to be absent
 * or within a budget must not pass on them. Empty when a call was recognised or no OTel span was read.
 */
export function noCallsProblem(traces: readonly Trace[]): string[] {
  const otel = traces.filter((t) => t.format === "otel-genai").reduce((n, t) => n + t.spans.length, 0);
  if (otel === 0 || traces.some((t) => t.spans.some((s) => s.kind === "llm" || s.kind === "tool"))) return [];
  const subject = otel === 1 ? "the 1 OTel span read is not" : `none of the ${otel} OTel spans read is`;
  const source = otel === 1 ? "it may come" : "they may come";
  return [`${subject} an LLM call or a tool call that markscheme recognises, so ${source} from an instrumentation whose attributes markscheme does not read (see the trace format in the README)`];
}

/** The Claude Code sessions found in the files of one folder source: each session id with the first file that holds it. */
interface FolderSessions {
  folder: SourceFolder;
  sessions: Map<string, string>;
}

/** LoadedTraces without the listing problems, and the sessions found in the files of each folder source. */
interface ReadResult extends LoadedTraces {
  /** By the folder's absolute path. */
  sessions: Map<string, FolderSessions>;
}

/** Reads and parses `files` in order, with one deduper and one set of links (see loadTraces). */
async function readTraceFiles(files: readonly TraceFile[]): Promise<ReadResult> {
  const errors: string[] = [];
  const notes: string[] = [];
  const traces: Trace[] = [];
  const read: string[] = [];
  const sessions = new Map<string, FolderSessions>();
  const deduper = new SpanDeduper();
  const links = new TraceLinks();
  for (const f of files) {
    const text = await readTraceFile(f, errors);
    if (text === null) continue;
    let parsed: ParsedFile;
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
    if (f.folder !== undefined) noteSessions(sessions, f.folder, parsed.mainSessions, f.display);
    read.push(f.display);
  }
  for (const p of links.problems()) errors.push(p);
  const merged = mergeTraces(traces, errors);
  return { traces: merged, files: read, errors, notes, sessions };
}

function noteSessions(all: Map<string, FolderSessions>, folder: SourceFolder, found: readonly string[], file: string): void {
  if (found.length === 0) return;
  let entry = all.get(folder.absolute);
  if (entry === undefined) {
    entry = { folder, sessions: new Map() };
    all.set(folder.absolute, entry);
  }
  for (const id of found) if (!entry.sessions.has(id)) entry.sessions.set(id, file);
}

/** The folder sources whose files hold more than one Claude Code session, each with the error that refuses it. */
function foldersWithSeveralSessions(all: ReadonlyMap<string, FolderSessions>): Map<string, string> {
  const refused = new Map<string, string>();
  for (const [key, { folder, sessions }] of all) {
    if (sessions.size < 2) continue;
    const files = [...new Set(sessions.values())];
    const named = files.slice(0, MAX_NAMED_SESSIONS).join(", ") + (files.length > MAX_NAMED_SESSIONS ? ` and ${files.length - MAX_NAMED_SESSIONS} more` : "");
    refused.set(
      key,
      `${folder.shown}: holds ${sessions.size} Claude Code sessions (${named}), so it was not read, because they would be merged into one trajectory. Point traces: at one session: its <session>.jsonl file, or its <session> folder, which reads the <session>.jsonl beside it too`,
    );
  }
  return refused;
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

  /** Adds a file once, with the folder source that listed it, if any. */
  add(file: Folder, source?: SourceFolder): void {
    if (this.#seen.has(file.absolute)) return;
    this.#seen.add(file.absolute);
    if (this.files.length >= MAX_TRACE_FILES) {
      this.#overflow++;
      return;
    }
    const entry: TraceFile = { display: this.shown(file), absolute: file.absolute };
    if (source !== undefined) entry.folder = source;
    this.files.push(entry);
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
function addTraceFiles(list: FileList, folder: Folder, entries: readonly Dirent[], source?: SourceFolder): string[] {
  for (const name of entries.filter((e) => !e.isDirectory() && TRACE_EXTENSIONS.test(e.name)).map((e) => e.name).sort()) list.add(list.child(folder, name), source);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

/**
 * A folder source: the <name>.jsonl beside it, its own trace files, then those of its `subagents` folder and of each
 * subfolder's `subagents` folder. Each file is listed with the folder as its source (see loadTraces).
 */
async function addFolderWithSubagents(list: FileList, folder: Folder): Promise<void> {
  const source: SourceFolder = { absolute: folder.absolute, shown: list.shown(folder) };
  await addSessionTranscript(list, folder, source);
  const entries = await list.entries(folder);
  if (entries === null) return;
  const subfolders = addTraceFiles(list, folder, entries, source);
  if (subfolders.includes(SUBAGENTS_FOLDER)) await addSubagents(list, list.child(folder, SUBAGENTS_FOLDER), source);
  for (const name of subfolders) {
    if (name === SUBAGENTS_FOLDER) continue;
    const subagents = list.child(list.child(folder, name), SUBAGENTS_FOLDER);
    const info = await lstat(subagents.absolute).catch((err: NodeJS.ErrnoException) => err);
    if (info instanceof Error) {
      if (info.code !== "ENOENT" && info.code !== "ENOTDIR") list.problems.push(`${list.shown(subagents)}: could not be checked for subagent transcripts (${info.code ?? info.message})`);
    } else if (info.isDirectory()) {
      await addSubagents(list, subagents, source);
    }
  }
}

/**
 * Adds the file beside `folder` named after it with .jsonl added, when it is a file. For a Claude Code session folder
 * (<project>/<session>/) that is the session's own transcript, which the folder does not hold.
 */
async function addSessionTranscript(list: FileList, folder: Folder, source: SourceFolder): Promise<void> {
  const name = `${basename(folder.absolute)}.jsonl`;
  const file: Folder = { absolute: join(folder.absolute, "..", name), configured: join(folder.configured, "..", name) };
  const info = await stat(file.absolute).catch((err: NodeJS.ErrnoException) => err);
  if (info instanceof Error) {
    if (info.code !== "ENOENT" && info.code !== "ENOTDIR") list.problems.push(`${list.shown(file)}: could not be checked for a session transcript (${info.code ?? info.message})`);
  } else if (info.isFile()) {
    list.add(file, source);
  }
}

/** The trace files of a `subagents` folder (its own subfolders are not read: Claude Code keeps every level here). */
async function addSubagents(list: FileList, folder: Folder, source: SourceFolder): Promise<void> {
  const entries = await list.entries(folder);
  if (entries !== null) addTraceFiles(list, folder, entries, source);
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
