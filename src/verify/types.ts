// Contract B (the done check) and the pieces that make it up. Owner: lead.
// The field names in HandbackInput, VerifyResult and ClaimResult are shared with commonplace, longrun and
// home-base: extra fields may be added, but none may be renamed or removed.

import type { AgentAdapter, Lab } from "../agents/types.ts";

/** Same values as contract A. */
export type Verdict = "verified" | "refuted" | "unproven" | "skipped";

export interface ClaimInput {
  text: string;
  evidence?: string;
  /** Refused earlier in the session and brought along by the hook. It counts only if the builder says it again. */
  carried?: boolean;
}

export interface CommandRun {
  command: string;
  /** What the agent says happened. Never trusted. */
  result?: string;
}

/** A handback after normalising (contract B input, or a markscheme.handback/v1 record). */
export interface HandbackInput {
  /** May hold several messages from the person, oldest first. */
  task: string;
  /** What was asked and answered before the task. It is there to be understood, and is not judged. */
  background?: string;
  claims: ClaimInput[];
  files_changed: string[];
  commands_run: CommandRun[];
  /** The folder the builder worked in, from the top of the repository. Left out when it is the top. */
  workdir?: string;
  /** Used only to choose a checker from another lab. */
  builder?: { agent?: string; model?: string; lab?: Lab };
  run_id?: string;
  id?: string;
}

/** A command the checker ran, which markscheme runs again itself in a fresh copy of the repo. */
export interface Proof {
  command: string;
  /** Exit code the checker saw. */
  exit_code: number;
  /** A short piece of the output that decides the claim, exactly as printed. May be empty. */
  output_contains: string;
}

export interface ReplayedProof extends Proof {
  /** What markscheme saw when it ran the command itself. */
  replay: "reproduced" | "different" | "timeout" | "not_run";
  replay_exit_code?: number;
  replay_output?: string;
}

/** What a checker says about one claim, before replay. */
export interface CheckerFinding {
  /** 0-based index into the claims it was given. */
  claim: number;
  verdict: "verified" | "refuted" | "unproven";
  reason: string;
  proofs: Proof[];
  /** With "unproven": nothing here could settle it, the session log included. */
  cannot_check?: boolean;
}

export interface ClaimResult {
  text: string;
  verdict: Verdict;
  evidence: string;
  checker: string;
  proofs: ReplayedProof[];
  /** True for the check that the task itself was done, which the handback did not state as a claim. */
  implicit?: boolean;
  /** Secret-looking variables that were not passed on and that the finding rests on. The verdict is then unproven. */
  withheld?: string[];
  /** Nothing the checker had could settle it, so it is not held against the builder. The verdict is then unproven. */
  cannot_check?: boolean;
}

/** A carried claim the final message did not repeat. It is reported, and has no part in the verdict. */
export interface CarriedClaim extends ClaimResult {
  /** The message took it back. It was not checked again. */
  withdrawn?: boolean;
}

export interface CheckerInfo {
  id: string;
  lab: Lab;
  model: string | null;
  independence: "other-lab" | "same-lab-fresh-session" | "self-reported" | "none";
}

export interface VerifyResult {
  schema: "markscheme.verify/v1";
  /** refuted when any claim is; else unproven when any is unproven or skipped; else verified. skipped: no check ran. */
  verdict: Verdict;
  claims: ClaimResult[];
  summary: string;
  checker: CheckerInfo;
  usage: { ms: number; input_tokens: number; output_tokens: number };
  /** Identifies the claims plus the exact repo state, so an unchanged handback is not checked (and paid for) twice. */
  fingerprint: string;
  warnings: string[];
  /** Whether the whole task is done, kept apart from whether each claim is true. Missing when no check ran. */
  task_check?: TaskCheck;
  /** Claims refused earlier and not repeated now. Left out when there are none. */
  carried?: CarriedClaim[];
}

export interface TaskCheck {
  state: "done" | "not_done" | "unknown";
  /** True when the builder said the whole task is done; false when it said that part is left, or asked something. */
  claimed_whole: boolean;
  /** Set when the gap could only be shown with something that is closed to checks, so state is unknown and `doubt` is not the builder's to answer. */
  cannot_check?: boolean;
  /** The part of the task that the builder's message itself says is not done, or needs an answer for. */
  left?: string;
  /** What is missing, when state is not_done. */
  gap?: string;
  /** Set when the checker said the task is not done and no proof of that held, so state is unknown. Its words. */
  doubt?: string;
  /** Set when the gap rested on variables that were withheld, so state is unknown. */
  withheld?: string[];
}

export interface VerifyOptions {
  repo: string;
  checker: AgentAdapter;
  model?: string;
  effort?: string;
  /** Whole check, checker and replays together. Default 10 minutes. */
  timeoutMs?: number;
  signal?: AbortSignal;
}
