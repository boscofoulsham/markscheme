// What the hook remembers between turns, kept under the user's home and never in the repo, where the agent being
// checked could edit it. (It runs as the same user, so this is a fence, not a wall.)

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { redactDeep, redactTyped, secretValues } from "../secrets.ts";
import { markschemeHome } from "../runstate/home.ts";
import type { Verdict } from "../verify/types.ts";
import type { Asks } from "./request.ts";

export interface Round {
  at: string;
  verdict: Verdict;
  /** Text of each claim that was refuted or unproven. */
  failures: string[];
  tokens: number;
  ms: number;
}

export interface Refused {
  text: string;
  verdict: "refuted" | "unproven";
  /** For the claim that the task itself was done: that task. */
  task?: string;
  /** The request it was made about (SessionState.promptHash). */
  request?: string;
}

/** Each one is checked again with every later claim, so the list is kept short. */
export const MAX_REFUSED = 10;

export interface SessionState {
  blocks: number;
  unprovenAsked: boolean;
  /** Set when the loop governor said stop: no more blocking in this session. */
  stopped: boolean;
  lastVerdict?: Verdict;
  /** Claims a check did not accept, oldest first. Each stays until a check verifies it or the agent withdraws it. */
  refused: Refused[];
  claimsSeen: string[];
  task?: string;
  /** True when `task` is only a question or the like: a later one takes its place. */
  taskIsChat?: boolean;
  /** Hash of the last prompt seen: a prompt can hold a key, so it is not kept. */
  promptHash?: string;
  /** Hash of the prompt that opened the current request. */
  request?: string;
  /** What the last prompt asked for. Missing where the app does not show it (Codex). */
  asks?: Asks;
  /** The question the agent last ended on, while the run waits for the answer. */
  asked?: string;
  /** The files as they were when a stop last had nothing left to check, and in which repository. */
  files?: { repo: string; state: string };
  /** Hashes of the handback files already checked in this session. */
  handbacks: string[];
  runId?: string;
  runFinished?: boolean;
  /** True while the run says that the agent was sent back. */
  sentBack?: boolean;
  rounds: Round[];
}

export const emptyState = (): SessionState => ({ blocks: 0, unprovenAsked: false, stopped: false, claimsSeen: [], refused: [], handbacks: [], rounds: [] });

export const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

export function homeOf(env: Record<string, string | undefined>): string {
  return env.HOME || env.USERPROFILE || homedir();
}

const dirOf = (env: Record<string, string | undefined>): string => join(markschemeHome(env), "sessions");

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function writeJson(dir: string, name: string, value: unknown): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  renameSync(temp, join(dir, name));
}

// The session id comes from outside, so it is hashed before it becomes a file name.
const sessionFile = (app: string, sessionId: string): string => `${app}-${sha(sessionId).slice(0, 32)}.json`;

/** Text without the keys and passwords in it. */
export const redacted = <T>(value: T, env: Record<string, string | undefined>): T => redactDeep(value, secretValues(env));

/** The same for what the person typed, which may name a password in plain words. */
export const redactedPrompt = (text: string, env: Record<string, string | undefined>): string => redactTyped(text, secretValues(env));

/** How a refused claim was kept before there was a list. */
type OldOpen = { verdict?: string; claim?: string; claims?: string[] };
/** As settle.ts words it. Repeated here because settle.ts is loaded only when a check runs. */
const TASK_CLAIM = "The task as stated is done";

export function loadState(env: Record<string, string | undefined>, app: string, sessionId: string): SessionState {
  const { open, prompt, ...stored } = (readJson(join(dirOf(env), sessionFile(app, sessionId))) ?? {}) as Partial<SessionState> & { open?: OldOpen; prompt?: string };
  const state: SessionState = { ...emptyState(), ...(prompt ? { promptHash: sha(prompt) } : {}), ...stored };
  // An older version may have kept it in clear.
  if (state.task) state.task = redactedPrompt(state.task, env);
  if (!Array.isArray(state.refused)) state.refused = [];
  state.refused = state.refused.map((r) => (r.task === undefined ? r : { ...r, task: redactedPrompt(r.task, env) }));
  if (open?.claim && !stored.refused) {
    const verdict = open.verdict === "refuted" ? "refuted" : "unproven";
    state.refused = [...new Set([...(open.claims ?? []), open.claim])].map((text) => ({ text, verdict, ...(text === TASK_CLAIM ? { task: state.task ?? "" } : {}) }));
  }
  return state;
}

export function saveState(env: Record<string, string | undefined>, app: string, sessionId: string, state: SessionState): void {
  state.rounds = state.rounds.slice(-20);
  state.claimsSeen = state.claimsSeen.slice(-100);
  state.handbacks = state.handbacks.slice(-50);
  // Text from the agent or a check. The rest is hashes and ids, which must stay as they are.
  const { task, asked, refused, rounds } = redacted({ task: state.task, asked: state.asked, refused: state.refused, rounds: state.rounds }, env);
  writeJson(dirOf(env), sessionFile(app, sessionId), { ...state, task, asked, refused, rounds });
}

/** The handback file that belongs to one session, so that no other session is judged by it. */
export const handbackName = (sessionId: string): string => `handback-${sha(sessionId).slice(0, 8)}.json`;
