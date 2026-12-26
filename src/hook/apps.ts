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

/** How much of the end of a transcript is read: enough for the last turn, however long the session. */
const TRANSCRIPT_TAIL = 512 * 1024;

function tailLines(path: string): string[] {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const info = fstatSync(fd);
    if (!info.isFile()) return [];
    const length = Math.min(info.size, TRANSCRIPT_TAIL);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, info.size - length);
    return buffer.toString("utf8").split("\n");
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: { type?: unknown; text?: unknown }) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n");
}

/** The last thing the person asked and the last thing the agent said, from a Claude Code transcript. */
export function readTranscript(path: string): { prompt?: string; finalMessage?: string } {
  let prompt: string | undefined;
  let finalMessage: string | undefined;
  for (const line of tailLines(path)) {
    let entry: { type?: string; isMeta?: boolean; isSidechain?: boolean; message?: { content?: unknown } };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || entry.isMeta || entry.isSidechain) continue;
    const text = textOf(entry.message?.content).trim();
    if (text === "") continue;
    if (entry.type === "user" && !/^(<|Stop hook|\[markscheme\]|\[Request interrupted)/.test(text)) prompt = text;
    if (entry.type === "assistant") finalMessage = text;
  }
  return { ...(prompt ? { prompt } : {}), ...(finalMessage ? { finalMessage } : {}) };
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
      return seen.prompt ? { ...event, prompt: seen.prompt } : event;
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
