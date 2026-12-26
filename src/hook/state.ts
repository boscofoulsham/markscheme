// What the hook remembers between turns, kept under the user's home and never in the repo, where the agent being
// checked could edit it. (It runs as the same user, so this is a fence, not a wall.)

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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

export interface SessionState {
  blocks: number;
  unprovenAsked: boolean;
  /** Set when the loop governor said stop: no more blocking in this session. */
  stopped: boolean;
  lastVerdict?: Verdict;
  /** The first claim the last check did not verify, until a later check clears it. */
  open?: { verdict: "refuted" | "unproven"; claim: string };
  claimsSeen: string[];
  task?: string;
  runId?: string;
  runFinished?: boolean;
  rounds: Round[];
}

export const emptyState = (): SessionState => ({ blocks: 0, unprovenAsked: false, stopped: false, claimsSeen: [], rounds: [] });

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

export function loadState(env: Record<string, string | undefined>, app: string, sessionId: string): SessionState {
  return { ...emptyState(), ...(readJson(join(dirOf(env), sessionFile(app, sessionId))) as Partial<SessionState> | undefined) };
}

export function saveState(env: Record<string, string | undefined>, app: string, sessionId: string, state: SessionState): void {
  state.rounds = state.rounds.slice(-20);
  state.claimsSeen = state.claimsSeen.slice(-100);
  writeJson(dirOf(env), sessionFile(app, sessionId), state);
}

const repoFile = (repo: string): string => `repo-${sha(repo).slice(0, 32)}.json`;

/** The handback file last checked for this repo, so an old one does not start a check in every new session. */
export function lastHandbackHash(env: Record<string, string | undefined>, repo: string): string | undefined {
  const hash = readJson(join(dirOf(env), repoFile(repo)))?.handback;
  return typeof hash === "string" ? hash : undefined;
}

export function saveHandbackHash(env: Record<string, string | undefined>, repo: string, hash: string): void {
  writeJson(dirOf(env), repoFile(repo), { handback: hash });
}
