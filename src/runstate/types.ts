// Contract A, live run state, exactly as in the shared brief. Owned by commonplace v3; mirrored here.
import type { Verdict } from "../verify/types.ts";

export type RunStatus = "queued" | "running" | "needs_you" | "checking" | "done" | "failed";
export type EventKind = "progress" | "decision" | "check" | "handback" | "error";

export interface RunNeeds {
  question: string;
  options: string[];
  url: string | null;
}

export interface Run {
  id: string;
  title: string;
  repo: string | null;
  chat_url: string | null;
  agent: string;
  parent_id: string | null;
  status: RunStatus;
  started_at: string;
  updated_at: string;
  needs: RunNeeds | null;
  result: string | null;
}

export interface CheckData {
  claim: string;
  verdict: Verdict;
  evidence: string;
  checker: string;
}

export interface RunEvent {
  run_id: string;
  at: string;
  kind: EventKind;
  text: string;
  data: CheckData | Record<string, unknown> | null;
}

export type NewRun = Pick<Run, "title" | "agent"> & Partial<Pick<Run, "id" | "repo" | "chat_url" | "parent_id" | "status">>;

export interface RunUpdate {
  id: string;
  status?: RunStatus;
  /** Changed only when an answer to the agent's question adds to the request. */
  title?: string;
  needs?: RunNeeds | null;
  event?: Omit<RunEvent, "run_id" | "at">;
}

/** Where run state goes. Posting must never change a verdict: a failure is reported as a warning. */
export interface RunStore {
  /** e.g. "local:/home/me/.markscheme/runs" or "commonplace:https://...". */
  readonly id: string;
  start(run: NewRun): Promise<Run>;
  update(update: RunUpdate): Promise<void>;
  finish(id: string, status: "done" | "failed", result: string): Promise<void>;
  list(): Promise<Run[]>;
  events(id: string): Promise<RunEvent[]>;
}
