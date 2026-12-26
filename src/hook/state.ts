// What the hook remembers between turns, kept under the user's home and never in the repo, where the agent being
// checked could edit it. (It runs as the same user, so this is a fence, not a wall.)

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { redactDeep, redactTyped, secretValues } from "../secrets.ts";
import { markschemeHome } from "../runstate/home.ts";
import type { Verdict } from "../verify/types.ts";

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
}

/** Each one is checked again with every later claim, so the list is kept short. */
export const MAX_REFUSED = 10;

export interface SessionState {
  blocks: number;
  unprovenAsked: boolean;
  /** Set when the loop governor said stop: no more blocking for this request. */
  stopped: boolean;
  lastVerdict?: Verdict;
  /** Claims about this request that a check did not accept, oldest first. Each stays until it is verified or withdrawn. */
  refused: Refused[];
  claimsSeen: string[];
  /** The last message read from the person: its id, or a hash of it. */
  seen?: string;
  /** The request: every message of it, and the agent's questions between them. */
  messages?: string[];
  /** The id of its first message. */
  since?: string;
  /** The request's loop in the governor. */
  loop?: string;
  /** The request before, for the checker to read and not to judge. */
  background?: string;
  /** True from the start of a check until the agent is let stop: its request is then still to be answered. */
  open?: boolean;
  /** True when the last turn answered only chat, which leaves the request as it was. */
  chat?: boolean;
  /** What the next message is to be read with, when the agent ended on a question. */
  waiting?: string[];
  /** True when that question was about the request, so the answer goes on with its run. */
  waitingRun?: boolean;
  /** What the agent told the person in this request before it was sent back. */
  told?: string;
  /** True when the last check of the request found something false or a part left, and not only a proof missing. */
  unfinished?: boolean;
  /** The end of the agent's last message. */
  said?: string;
  /** The files as they were when a stop last had nothing left to check, and in which repository. */
  files?: { repo: string; state: string };
  /** Hashes of the handback files already checked in this session. */
  handbacks: string[];
  runId?: string;
  runFinished?: boolean;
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
  // `task` is how an older version kept the request. It may have kept it in clear.
  const { open, task, ...stored } = (readJson(join(dirOf(env), sessionFile(app, sessionId))) ?? {}) as Partial<Omit<SessionState, "open">> & { open?: OldOpen | boolean; task?: string };
  const state: SessionState = { ...emptyState(), ...(task ? { messages: [redactedPrompt(task, env)] } : {}), ...stored, ...(typeof open === "boolean" ? { open } : {}) };
  if (!Array.isArray(state.refused)) state.refused = [];
  state.refused = state.refused.map((r) => (r.task === undefined ? r : { ...r, task: redactedPrompt(r.task, env) }));
  if (typeof open === "object" && open?.claim && !stored.refused) {
    const verdict = open.verdict === "refuted" ? "refuted" : "unproven";
    state.refused = [...new Set([...(open.claims ?? []), open.claim])].map((text) => ({ text, verdict, ...(text === TASK_CLAIM ? { task: state.messages?.[0] ?? "" } : {}) }));
  }
  if (state.refused.length > 0) state.loop ??= "earlier";
  return state;
}

export function saveState(env: Record<string, string | undefined>, app: string, sessionId: string, state: SessionState): void {
  state.rounds = state.rounds.slice(-20);
  state.claimsSeen = state.claimsSeen.slice(-100);
  state.handbacks = state.handbacks.slice(-50);
  // Text from the agent or a check. The rest is hashes and ids, which must stay as they are.
  const { messages, background, waiting, told, said, refused, rounds } = redacted({ messages: state.messages, background: state.background, waiting: state.waiting, told: state.told, said: state.said, refused: state.refused, rounds: state.rounds }, env);
  writeJson(dirOf(env), sessionFile(app, sessionId), { ...state, messages, background, waiting, told, said, refused, rounds });
}

/** The handback file that belongs to one session, so that no other session is judged by it. */
export const handbackName = (sessionId: string): string => `handback-${sha(sessionId).slice(0, 8)}.json`;
