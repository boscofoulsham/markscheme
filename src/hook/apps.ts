// One small adapter per app: it reads that app's stop-hook JSON and writes its answer. This file and src/setup/
// are the only places outside src/agents/ that know one app from another.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { Lab } from "../agents/types.ts";

export type AppId = "claude" | "codex" | "gemini";
export const APP_IDS: readonly AppId[] = ["claude", "codex", "gemini"];

export interface StopEvent {
  sessionId: string;
  cwd: string;
  finalMessage?: string;
  /** True when this turn exists only because a hook blocked the last one. */
  active: boolean;
  /** The user's request, where the app gives it. */
  prompt?: string;
  /** The app does show the request, and it was not found. */
  promptMissing?: boolean;
  /** Tells two requests in the same words apart, where the app allows it. */
  promptId?: string;
  /** The last run that the verify_done tool wrote for this request. */
  toolRunId?: string;
  model?: string;
  /** When the session began, in milliseconds, where its transcript shows it. */
  startedAt?: number;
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

interface TranscriptTurn {
  prompt?: string;
  promptId?: string;
  finalMessage?: string;
  toolRunId?: string;
}

interface Entry {
  type?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  uuid?: unknown;
  timestamp?: unknown;
  message?: { content?: unknown };
  attachment?: { type?: unknown; prompt?: unknown; origin?: { kind?: unknown } };
}
type Part = { type?: unknown; name?: unknown; id?: unknown; tool_use_id?: unknown };

/**
 * The last thing the person asked and the last thing the agent said, from a Claude Code transcript. It reads back to
 * the person's last message, past any summary that compacting the conversation put in between. Messages sent while the
 * agent was at work are added to the one it was working on.
 */
export function readTranscript(path: string): TranscriptTurn {
  const added: string[] = [];
  let promptId: string | undefined;
  let finalMessage: string | undefined;
  let toolRunId: string | undefined;
  /** Tool results that name a run, by the call they answer: read back to front, the result comes first. */
  const results = new Map<string, string>();
  for (const line of linesBackwards(path)) {
    let entry: Entry;
    try {
      entry = JSON.parse(line) as Entry;
    } catch {
      continue;
    }
    if (!entry || entry.isMeta || entry.isSidechain || entry.isCompactSummary) continue;
    const content = entry.message?.content;
    for (const part of Array.isArray(content) ? (content as Part[]) : []) {
      if (part?.type === "tool_result") {
        const run = /\brun_id\W{1,16}(run_[0-9a-f-]{36})\b/.exec(JSON.stringify(part))?.[1];
        if (run) results.set(String(part.tool_use_id), run);
      }
      // Only from markscheme's own tools: any file the agent reads could name a run.
      if (part?.type === "tool_use" && /markscheme.*__verify_(?:done|result)$/.test(String(part.name))) toolRunId ??= results.get(String(part.id));
    }
    const id = str(entry.uuid) ?? str(entry.timestamp);
    if (entry.attachment?.type === "queued_command" && entry.attachment.origin?.kind === "human") {
      const words = ownWords(textOf(entry.attachment.prompt));
      if (words) {
        added.unshift(words);
        promptId ??= id;
      }
      continue;
    }
    const text = textOf(content).trim();
    if (text === "") continue;
    if (entry.type === "assistant") finalMessage ??= text;
    const words = entry.type === "user" ? ownWords(text) : "";
    if (words === "") continue;
    promptId ??= id;
    const prompt = [words, ...added.map((more) => `The person added: ${more}`)].join("\n\n");
    return { prompt, ...(promptId ? { promptId } : {}), ...(toolRunId ? { toolRunId } : {}), ...(finalMessage ? { finalMessage } : {}) };
  }
  return finalMessage ? { finalMessage } : {};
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
      const seen = path ? readTranscript(path) : {};
      const event = common(raw, str(raw.last_assistant_message) ?? seen.finalMessage);
      // The app's own word for the last message comes first.
      return { ...seen, ...event, ...(path && seen.prompt === undefined ? { promptMissing: true } : {}) };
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
      return prompt ? { ...event, prompt } : event;
    },
    render: (answer) => ({
      decision: answer.block ? "deny" : "allow",
      ...(answer.block ? { reason: answer.block } : {}),
      ...(answer.message ? { systemMessage: answer.message } : {}),
    }),
  },
};
