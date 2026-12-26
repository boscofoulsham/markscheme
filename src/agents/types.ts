// Contract for the agent adapters: one way to run any lab's agent CLI on the user's own sign-in.
// Owner: lead. verify, evals, improve and bench use only this interface, never a lab's CLI directly.

export type Lab = "anthropic" | "openai" | "google" | "other";
export type AdapterId = "claude" | "codex" | "gemini" | "antigravity" | "generic" | "fake";

/**
 * What the agent may do. "none": answer only. "read": read files under cwd. "run": read and run shell commands
 * under cwd (always a disposable copy). "write": also edit files under cwd.
 */
export type ToolLevel = "none" | "read" | "run" | "write";

export interface AgentRequest {
  /** Everything the agent is told. Passed on stdin or in a private file, never on argv. */
  prompt: string;
  cwd: string;
  tools: ToolLevel;
  model?: string;
  /** The adapter maps it to the CLI's own setting. When a CLI has none, the result says so in `notes`. */
  effort?: string;
  /** JSON Schema of the final answer. The adapter returns the parsed answer in `json`. */
  schema?: Record<string, unknown>;
  timeoutMs?: number;
  /** A program that takes a command line and runs it, or refuses to. Used where a CLI can start its commands with one. */
  shellGuard?: string;
  signal?: AbortSignal;
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}

export type AgentResult =
  /** `notApplied`: what the program said about a model or effort it was asked for and did not use. */
  | { status: "ok"; text: string; json?: unknown; model: string; ms: number; usage?: AgentUsage; notes: string[]; notApplied?: string[] }
  /** Not installed, not signed in, or a usage limit reached. Never counts as a pass or a fail. */
  | { status: "skipped"; reason: string }
  | { status: "error"; reason: string; ms: number };

export type SignIn = { state: "ready" } | { state: "not_installed" | "not_signed_in" | "unknown"; reason: string };

export interface AgentAdapter {
  readonly id: AdapterId;
  readonly lab: Lab;
  /** False when `lab` is only a guess, as for a command whose config does not say. */
  readonly labKnown?: boolean;
  /** False until this adapter has completed a live run in this project; shown as "not run live". */
  readonly provenLive: boolean;
  /** The model to check with when the user names none: the cheapest that did as well as the rest on evals/done-check. */
  readonly checkerModel?: string;
  signIn(): Promise<SignIn>;
  run(req: AgentRequest): Promise<AgentResult>;
}
