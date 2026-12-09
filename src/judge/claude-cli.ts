// Judge that runs the Claude Code CLI headless ("claude -p"), so people with a Claude subscription
// and no API key can still use a judge. Meant for local use. The material goes in on stdin, never argv.

import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { Judge, JudgeRequest, JudgeResponse, JudgeUsage } from "../types.ts";
import { buildSystemPrompt, validateAgainstSchema, wrapMaterial } from "./prompt.ts";

export const CLAUDE_BIN_ENV_VAR = "MARKSCHEME_CLAUDE_BIN";
export const CLAUDE_MAX_BUDGET_ENV_VAR = "MARKSCHEME_CLAUDE_MAX_BUDGET_USD";
export const DEFAULT_CLAUDE_BIN = "claude";
export const DEFAULT_CLAUDE_CLI_TIMEOUT_MS = 120_000;
/** Stdout beyond this size is treated as a failure rather than buffered without limit. */
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;

const NOT_SIGNED_IN = "claude CLI is not signed in";
const NOT_FOUND = "claude CLI not found; install Claude Code or set MARKSCHEME_CLAUDE_BIN";
const AUTH_PATTERN = /authenticat|not signed in|not logged in|\blogin\b|\/login|log in/i;

type Env = Record<string, string | undefined>;

export interface ClaudeCliJudgeOptions {
  /** Model passed to --model. When omitted the CLI chooses its own default. */
  model?: string;
  env?: Env;
  /** Kill the process after this many milliseconds. Default 120 s. */
  timeoutMs?: number;
}

function binaryName(env: Env): string {
  return env[CLAUDE_BIN_ENV_VAR]?.trim() || DEFAULT_CLAUDE_BIN;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** True when the binary is an existing executable path, or can be found on PATH. Never spawns. */
export function claudeBinaryAvailable(env: Env = process.env): boolean {
  const bin = binaryName(env);
  if (bin.includes("/") || bin.includes("\\")) return isExecutableFile(bin);
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  const extensions = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD").split(";") : [""];
  return dirs.some((dir) => extensions.some((ext) => isExecutableFile(join(dir, bin + ext))));
}

/** Argument array for the CLI. The untrusted material is deliberately absent: it goes on stdin. */
export function buildClaudeArgs(req: JudgeRequest, model: string | undefined, env: Env): string[] {
  const args = [
    "-p",
    "--output-format", "json",
    "--json-schema", JSON.stringify(req.schema),
    "--system-prompt", buildSystemPrompt(req.rubric),
    "--tools", "",
    "--no-session-persistence",
    "--permission-mode", "dontAsk",
  ];
  if (model) args.push("--model", model);
  const budget = env[CLAUDE_MAX_BUDGET_ENV_VAR]?.trim();
  if (budget) args.push("--max-budget-usd", budget);
  return args;
}

type RunResult =
  | { kind: "exited"; code: number | null; stdout: string }
  | { kind: "not-found" }
  | { kind: "timeout" }
  | { kind: "failed"; reason: string };

function definedOnly(env: Env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined));
}

function run(bin: string, args: string[], stdin: string, timeoutMs: number, env: Env): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { shell: false, env: definedOnly(env), stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (result: RunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ kind: "timeout" });
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_STDOUT_BYTES) {
        child.kill("SIGKILL");
        finish({ kind: "failed", reason: "claude CLI output was too large" });
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      finish(err.code === "ENOENT" ? { kind: "not-found" } : { kind: "failed", reason: `claude CLI could not be started (${err.code ?? "unknown error"})` });
    });
    child.on("close", (code) => finish({ kind: "exited", code, stdout: Buffer.concat(chunks).toString("utf8") }));
    // A process that exits early closes stdin; that surfaces through the exit code, not here.
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text.trim());
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function usageOf(result: Record<string, unknown>): JudgeUsage | undefined {
  const usage = result.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage.input_tokens !== "number" || typeof usage.output_tokens !== "number") return undefined;
  return { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens };
}

function modelOf(result: Record<string, unknown>, requested: string | undefined): string {
  const used = result.modelUsage;
  if (used && typeof used === "object") {
    const first = Object.keys(used)[0];
    if (first) return first;
  }
  return requested ?? "claude-cli";
}

function interpret<T>(result: Record<string, unknown>, req: JudgeRequest, model: string | undefined): JudgeResponse<T> {
  if (result.is_error === true) {
    const text = typeof result.result === "string" ? result.result : "";
    if (AUTH_PATTERN.test(text)) return { status: "skipped", reason: NOT_SIGNED_IN };
    return { status: "error", reason: "claude CLI reported an error" };
  }
  const output = result.structured_output;
  if (!output || typeof output !== "object") {
    return { status: "error", reason: "claude CLI returned no structured output" };
  }
  const checked = validateAgainstSchema(output, req.schema);
  if (!checked.ok) return { status: "error", reason: checked.reason };
  const usage = usageOf(result);
  return { status: "ok", output: checked.value as T, model: modelOf(result, model), cached: false, ...(usage ? { usage } : {}) };
}

/** Judge backed by the Claude Code CLI. Its id is "claude-cli:<model>", or "claude-cli:default". */
export function createClaudeCliJudge(opts: ClaudeCliJudgeOptions = {}): Judge {
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CLAUDE_CLI_TIMEOUT_MS;
  return {
    id: `claude-cli:${opts.model ?? "default"}`,
    available: () => claudeBinaryAvailable(env),
    async judge<T>(req: JudgeRequest): Promise<JudgeResponse<T>> {
      const ran = await run(binaryName(env), buildClaudeArgs(req, opts.model, env), wrapMaterial(req.input), timeoutMs, env);
      switch (ran.kind) {
        case "not-found": return { status: "skipped", reason: NOT_FOUND };
        case "timeout": return { status: "error", reason: `claude CLI timed out after ${Math.round(timeoutMs / 1000)} s` };
        case "failed": return { status: "error", reason: ran.reason };
        case "exited": {
          const result = parseObject(ran.stdout);
          // The CLI reports a signed-out state as JSON with a non-zero exit, so parse before judging the code.
          if (result) return interpret<T>(result, req, opts.model);
          if (ran.code !== 0) return { status: "error", reason: `claude CLI exited with code ${ran.code}` };
          return { status: "error", reason: "claude CLI output was not valid JSON" };
        }
      }
    },
  };
}
