// One small adapter per app: it reads that app's stop-hook JSON and writes its answer. This file and src/setup/
// are the only places outside src/agents/ that know one app from another.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { Lab } from "../agents/types.ts";
import type { SessionCommand } from "../verify/session-log.ts";
import { notShown } from "./request.ts";
import { sha } from "./state.ts";

export type AppId = "claude" | "codex" | "gemini";
export const APP_IDS: readonly AppId[] = ["claude", "codex", "gemini"];

/** One message from the person. */
export interface Message {
  id: string;
  text: string;
}

export interface Reading {
  /** Oldest first. */
  messages: Message[];
  /** Whether `seen` was found. If not, and there are no messages, what was asked is not known. */
  reached: boolean;
  finalMessage?: string;
  /** The last run that the verify_done tool wrote since then. */
  toolRunId?: string;
}

export interface StopEvent {
  sessionId: string;
  cwd: string;
  finalMessage?: string;
  /** True when this turn exists only because a hook blocked the last one. */
  active: boolean;
  /** What the person wrote after the message `seen`. Missing where the app does not show it (Codex). */
  read?: (seen?: string) => Reading;
  /** What the agent ran in the session, oldest first, and how much of it came before the message `since`. Missing where there is no transcript. */
  log?: (since?: string) => SessionRecord;
  model?: string;
  /** When the session began, in milliseconds, where its transcript shows it. */
  startedAt?: number;
}

export interface SessionRecord {
  commands: SessionCommand[];
  /** How many of `commands` came before the request. Missing when its first message was not found. */
  before?: number;
  /** How many of the oldest are not among them. */
  leftOut: number;
}

export interface HookAnswer {
  /** Present to stop the agent finishing; sent back to it as its next instruction. */
  block?: string;
  /** Shown to the person. */
  message?: string;
}

export interface AppAdapter {
  id: AppId;
  /** Used to prefer a checker from another lab. */
  lab: Lab;
  parse(raw: Record<string, unknown>): StopEvent;
  render(answer: HookAnswer): Record<string, unknown>;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

const CHUNK = 512 * 1024;
/** Far more than one turn. Beyond it the request is not known, which is said. */
const MAX_TRANSCRIPT = 512 * 1024 * 1024;

/** The lines of a file, last first, read only as far back as the caller goes. */
function* linesBackwards(path: string): Generator<string> {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const info = fstatSync(fd);
    if (!info.isFile()) return;
    const stopAt = Math.max(0, info.size - MAX_TRANSCRIPT);
    // The start of a line whose end has been read, in pieces, last first.
    let rest: Buffer[] = [];
    for (let end = info.size; end > stopAt; ) {
      const start = Math.max(stopAt, end - CHUNK);
      const chunk = Buffer.alloc(end - start);
      readSync(fd, chunk, 0, chunk.length, start);
      end = start;
      let to = chunk.length;
      for (let at = chunk.lastIndexOf(10); at >= 0; at = at === 0 ? -1 : chunk.lastIndexOf(10, at - 1)) {
        yield Buffer.concat([chunk.subarray(at + 1, to), ...rest.reverse()]).toString("utf8");
        rest = [];
        to = at;
      }
      rest.push(chunk.subarray(0, to));
    }
    yield Buffer.concat(rest.reverse()).toString("utf8");
  } catch {
    // Not there, or not readable: the caller has what was read so far.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: { type?: unknown; text?: unknown }) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n");
}

/** A line for each image or document in a message, which only the agent was shown. */
const attached = (content: unknown): string[] =>
  Array.isArray(content) ? content.flatMap((part: { type?: unknown }) => (part?.type === "image" || part?.type === "document" ? [notShown(part.type)] : [])) : [];

/** What Claude Code itself puts in a person's message. Any other tag is the person's own text. */
const WRAPPER = /^\s*<(system-reminder|ide_[a-z_]+|command-[a-z]+|local-command-[a-z]+|bash-(?:input|stdout|stderr)|task-notification|teammate-message|channel|user-prompt-submit-hook|user-memory-input)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/;

/** The person's own words in a message, or "" when there are none. A slash command counts as they typed it. */
function ownWords(text: string): string {
  let rest = text;
  const command: Record<string, string> = {};
  for (let match = WRAPPER.exec(rest); match; match = WRAPPER.exec(rest)) {
    command[match[1]!] = match[2]!.trim();
    rest = rest.slice(match[0].length);
  }
  rest = rest.trim();
  if (/^(?:Stop hook|\[markscheme\]|\[Request interrupted)/.test(rest)) return "";
  return rest || [command["command-name"], command["command-args"]].filter(Boolean).join(" ");
}

interface Entry {
  type?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  uuid?: unknown;
  parentUuid?: unknown;
  timestamp?: unknown;
  cwd?: unknown;
  message?: { content?: unknown; stop_reason?: unknown };
  attachment?: { type?: unknown; prompt?: unknown; isMeta?: unknown; commandMode?: unknown; origin?: { kind?: unknown } };
}
type Part = { type?: unknown; name?: unknown; id?: unknown; input?: Record<string, unknown>; tool_use_id?: unknown; is_error?: unknown; content?: unknown };

/** Typed while the agent worked. Other sessions and finished background tasks use the same entry. */
const typedMeanwhile = ({ attachment: a }: Entry): boolean =>
  a?.type === "queued_command" && !a.isMeta && (a.origin === undefined ? a.commandMode === "prompt" : a.origin.kind === "human");

/**
 * What the person and the agent wrote, last first, each row once. Claude Code keeps other rows in the same file, some of
 * them with the same messages and tool calls again.
 */
function* conversation(path: string): Generator<{ id: string; entry: Entry; queued: boolean }> {
  const had = new Set<string>();
  for (const line of linesBackwards(path)) {
    let entry: Entry;
    try {
      entry = JSON.parse(line) as Entry;
    } catch {
      continue;
    }
    if (!entry || entry.isSidechain) continue;
    const queued = typedMeanwhile(entry);
    if (!queued && entry.type !== "user" && entry.type !== "assistant") continue;
    const uuid = str(entry.uuid);
    if (uuid !== undefined && had.has(uuid)) continue;
    if (uuid !== undefined) had.add(uuid);
    yield { id: uuid ?? str(entry.timestamp) ?? sha(line), entry, queued };
  }
}

/**
 * What the person wrote after the message `seen`, from a Claude Code transcript, and the last thing the agent said. It
 * reads past any summary that compacting the conversation put in between. In a session this hook meets half way there is
 * no `seen`, so it goes back to the last turn that ended.
 *
 * Limit: what the person says inside a dialogue of the app (a choice, a reason for refusing a command) is not read.
 */
export function readTranscript(path: string, seen?: string): Reading {
  /** Last first. */
  const found: (Message & { parent?: unknown })[] = [];
  let reached = false;
  let finalMessage: string | undefined;
  let toolRunId: string | undefined;
  let answeredByApp = false;
  /** How many were found when a turn was first seen to have ended before them. */
  let ended: number | undefined;
  /** Tool results that name a run, by the call they answer: read back to front, the result comes first. */
  const results = new Map<string, string>();
  for (const { id, entry, queued } of conversation(path)) {
    if (entry.isMeta || entry.isCompactSummary) continue;
    if (seen !== undefined && id === seen) {
      reached = true;
      break;
    }
    if (entry.type === "assistant" && entry.message?.stop_reason === "end_turn" && found.length > 0) {
      ended ??= found.length;
      if (seen === undefined) break;
    }
    const content = entry.message?.content;
    for (const part of Array.isArray(content) ? (content as Part[]) : []) {
      if (part?.type === "tool_result") {
        const run = /\brun_id\W{1,16}(run_[0-9a-f-]{36})\b/.exec(JSON.stringify(part))?.[1];
        if (run) results.set(String(part.tool_use_id), run);
      }
      // Only from markscheme's own tools: any file the agent reads could name a run.
      if (part?.type === "tool_use" && /markscheme.*__verify_(?:done|result)$/.test(String(part.name))) toolRunId ??= results.get(String(part.id));
    }
    const given = queued ? entry.attachment?.prompt : content;
    const text = textOf(given).trim();
    const unseen = attached(given);
    if (text === "" && unseen.length === 0) continue;
    if (entry.type === "assistant") finalMessage ??= text;
    if (!queued && entry.type !== "user") continue;
    const words = [ownWords(text), ...unseen].filter(Boolean).join("\n");
    if (words === "") {
      if (/<local-command-(?:stdout|stderr)>/.test(text)) answeredByApp = true;
      continue;
    }
    // "/model" and the like: the app answered it and the agent never saw it.
    const forApp = answeredByApp && text.includes("<command-name>");
    answeredByApp = false;
    if (forApp) continue;
    // Two messages that follow the same entry: the person went back and wrote this one again.
    const again = entry.parentUuid === undefined ? -1 : found.findIndex((m) => m.parent === entry.parentUuid);
    if (again >= 0) found.splice(again + 1);
    else found.push({ id, text: words, parent: entry.parentUuid });
  }
  // `seen` is not in this file, so it is as if there were none.
  const messages = (reached ? found : found.slice(0, ended)).map((m) => ({ id: m.id, text: m.text })).reverse();
  return { messages, reached, ...(toolRunId ? { toolRunId } : {}), ...(finalMessage ? { finalMessage } : {}) };
}

/** The newest commands are kept as they are up to this size in all, then with less of their output. */
const MAX_LOG_WHOLE = 60_000;
const MAX_LOG = 120_000;
/** The most of one command, and of its output. */
const NEW = { input: 3000, output: 12_000, file: 300 };
const OLD = { input: 600, output: 400, file: 100 };
/** Tools that only look at files, or that keep the agent's own notes. */
const NOT_LOGGED = /^(?:Read|Glob|Grep|LS|NotebookRead|TodoWrite|TodoRead|ToolSearch|Skill|Task(?:Create|Update|List|Get)|ExitPlanMode|EnterPlanMode)$/;

const cutMiddle = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max / 2)}\n[${text.length - max} characters left out]\n${text.slice(-max / 2)}`);

/**
 * The commands and other tools the agent ran in the session, oldest first, and how many came before the message
 * `since`. When there are too many, old output is shortened first and then the oldest are left out.
 *
 * Limits: what a subagent ran is in a file of its own, so only its answer is here.
 */
export function sessionLog(path: string, since?: string): SessionRecord {
  const results = new Map<string, { failed: boolean; output: string; ended?: number }>();
  /** Newest first. */
  const commands: SessionCommand[] = [];
  const counted = new Set<string>();
  let limit = NEW;
  let size = 0;
  let leftOut = 0;
  /** How many of `commands` came after the request began. */
  let after: number | undefined;
  for (const { id, entry } of conversation(path)) {
    const content = entry.message?.content;
    const time = Date.parse(str(entry.timestamp) ?? "") || undefined;
    for (const part of Array.isArray(content) ? (content as Part[]).toReversed() : []) {
      if (part?.type === "tool_result") results.set(String(part.tool_use_id), { failed: part.is_error === true, output: textOf(part.content), ...(time === undefined ? {} : { ended: time }) });
      if (part?.type !== "tool_use" || NOT_LOGGED.test(String(part.name)) || counted.has(String(part.id))) continue;
      if (part.id !== undefined) counted.add(String(part.id));
      const result = results.get(String(part.id));
      const input = part.input ?? {};
      const command = str(input.command);
      const file = str(input.file_path);
      // An earlier check is no evidence for this one, so it shows only that it was asked for.
      const own = /markscheme/.test(String(part.name));
      const [old, now] = [str(input.old_string), str(input.new_string) ?? str(input.content)];
      const edit = `${old === undefined ? "" : `\nold:\n${old}`}${now === undefined ? "" : `\nnew:\n${now}`}`;
      const code = /^Exit code (\d+)\b/.exec(result?.output ?? "")?.[1];
      // One in the background has not ended when its result is written.
      const running = input.run_in_background === true || /^Command (?:is |was )?[^\n]{0,60}\bbackground\b/i.test(result?.output ?? "");
      const logged = (): SessionCommand => ({
        // Any other tool is shown as its name and what it was given.
        command: cutMiddle(command ?? `[tool ${String(part.name)}] ${own ? "" : file ? file + edit : JSON.stringify(input)}`.trimEnd(), limit.input),
        exit: !result ? null : result.failed ? (code ? Number(code) : null) : command && !running ? 0 : null,
        output: own ? "(its result is left out)" : !result ? "(no result recorded)" : `${result.failed && !code ? "(the tool reported a failure)\n" : ""}${cutMiddle(result.output, file ? limit.file : limit.output)}`,
        ...(command && str(entry.cwd) ? { cwd: str(entry.cwd)! } : {}),
        ...(command && time !== undefined ? { at: time } : {}),
        ...(command && result?.ended !== undefined ? { ended: result.ended } : {}),
      });
      let kept = logged();
      if (limit === NEW && size + kept.command.length + kept.output.length > MAX_LOG_WHOLE) {
        limit = OLD;
        kept = logged();
      }
      const length = kept.command.length + kept.output.length;
      if (leftOut > 0 || size + length > MAX_LOG) leftOut++;
      else {
        commands.push(kept);
        size += length;
      }
    }
    if (id === since) after = commands.length;
  }
  return { commands: commands.reverse(), leftOut, ...(after === undefined ? {} : { before: commands.length - after }) };
}

/** All three apps name a transcript. Its first time stamp, or else the file's own age, is when the session began. */
function startOf(path: string | undefined): number | undefined {
  if (!path) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const info = fstatSync(fd);
    if (!info.isFile()) return undefined;
    const buffer = Buffer.alloc(Math.min(info.size, 64 * 1024));
    readSync(fd, buffer, 0, buffer.length, 0);
    const stamp = /"(?:timestamp|startTime)"\s*:\s*"([^"]{10,40})"/.exec(buffer.toString("utf8"))?.[1];
    const time = stamp ? Date.parse(stamp) : NaN;
    return Number.isFinite(time) ? time : info.birthtimeMs || undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function common(raw: Record<string, unknown>, finalMessage: string | undefined): StopEvent {
  const startedAt = startOf(str(raw.transcript_path));
  return {
    sessionId: str(raw.session_id) ?? "",
    cwd: str(raw.cwd) ?? "",
    active: raw.stop_hook_active === true,
    ...(finalMessage ? { finalMessage } : {}),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(str(raw.model) ? { model: str(raw.model) } : {}),
  };
}

/** Claude Code and Codex take the same answer shape. */
function blockShape(answer: HookAnswer): Record<string, unknown> {
  return {
    ...(answer.block ? { decision: "block", reason: answer.block } : {}),
    ...(answer.message ? { systemMessage: answer.message } : {}),
  };
}

export const APPS: Record<AppId, AppAdapter> = {
  claude: {
    id: "claude",
    lab: "anthropic",
    parse(raw) {
      const path = str(raw.transcript_path);
      const event = common(raw, str(raw.last_assistant_message) ?? (path ? readTranscript(path).finalMessage : undefined));
      return path ? { ...event, read: (seen) => readTranscript(path, seen), log: (since) => sessionLog(path, since) } : event;
    },
    render: blockShape,
  },
  codex: {
    id: "codex",
    lab: "openai",
    // Codex keeps its transcript in its own format, so only the field it documents is used.
    parse: (raw) => common(raw, str(raw.last_assistant_message)),
    render: blockShape,
  },
  gemini: {
    id: "gemini",
    lab: "google",
    parse(raw) {
      const event = common(raw, str(raw.prompt_response));
      const prompt = str(raw.prompt);
      if (!prompt) return event;
      // The prompt of a turn that exists because the last was sent back is our own reason.
      const messages = event.active || prompt.startsWith("[markscheme]") ? [] : [{ id: sha(prompt), text: prompt }];
      return { ...event, read: () => ({ messages, reached: true }) };
    },
    render: (answer) => ({
      decision: answer.block ? "deny" : "allow",
      ...(answer.block ? { reason: answer.block } : {}),
      ...(answer.message ? { systemMessage: answer.message } : {}),
    }),
  },
};
