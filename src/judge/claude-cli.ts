// Judge that runs the Claude Code CLI headless ("claude -p"), so people with a Claude subscription
// and no API key can still use a judge. Meant for local use. Nothing untrusted goes on argv: the material
// goes in on stdin, and the system prompt (which can hold few-shot agent outputs) goes in a private file.
// Each call runs in a fresh temporary folder with no tools, no MCP servers, no settings files and no
// CLAUDE.md, and a timeout kills the whole process group.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { billedBy, claudeEnvironment } from "../agents/claude.ts";
import { allowsApiKeys, HOW_TO_ALLOW, PAID_VARIABLES } from "../agents/env.ts";
import { labProgram, launchPath, systemPath, type Program } from "../agents/program.ts";
import type { Judge, JudgeRequest, JudgeResponse, JudgeUsage } from "../types.ts";
import { onInterrupt } from "../util/interrupt.ts";
import { changesStart } from "../util/start-variables.ts";
import { buildSystemPrompt, validateAgainstSchema, wrapMaterial } from "./prompt.ts";

export const CLAUDE_BIN_ENV_VAR = "MARKSCHEME_CLAUDE_BIN";
export const CLAUDE_MAX_BUDGET_ENV_VAR = "MARKSCHEME_CLAUDE_MAX_BUDGET_USD";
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

/** The same lookup as the done check's: never a program from the current repository, and `programs:` in config.yml counts. */
const claudeProgram = (env: Env): Program => labProgram("claude CLI", "claude", CLAUDE_BIN_ENV_VAR, env);

/** True when the binary is an existing executable path, or can be found on PATH. Never spawns. */
export function claudeBinaryAvailable(env: Env = process.env): boolean {
  return claudeProgram(env).find() !== undefined;
}

/**
 * Argument array for the CLI, without the system prompt (the judge adds --system-prompt-file) and without the
 * material (it goes on stdin). The flags turn off tools, MCP servers (--strict-mcp-config with no --mcp-config),
 * settings files and their hooks (--setting-sources ""), CLAUDE.md, skills and plugins (--safe-mode) and slash
 * commands. Only the schema, which markscheme writes, is on argv.
 */
export function buildClaudeArgs(req: JudgeRequest, model: string | undefined, env: Env): string[] {
  const args = [
    "-p",
    "--output-format", "json",
    "--json-schema", JSON.stringify(req.schema),
    "--tools", "",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--safe-mode",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--permission-mode", "dontAsk",
  ];
  if (model) args.push("--model", model);
  const budget = env[CLAUDE_MAX_BUDGET_ENV_VAR]?.trim();
  if (budget) args.push("--max-budget-usd", budget);
  return args;
}

function notFound(program: Program): string {
  const { reason } = program.missing();
  return reason === "claude CLI is not installed" ? NOT_FOUND : reason;
}

/** Logins of the cloud accounts that a CLI set up for Bedrock, Vertex or Foundry uses. Passed on only when allowed. */
const CLOUD_VARIABLES = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "GOOGLE_APPLICATION_CREDENTIALS", "ANTHROPIC_FOUNDRY_API_KEY"];

/** Without the project's own folders on PATH, and without what changes how git or node starts. */
function judgeEnvironment(bin: string, program: Program, env: Env): NodeJS.ProcessEnv {
  const cloud = allowsApiKeys(env) ? CLOUD_VARIABLES.filter((name) => env[name] !== undefined) : [];
  const all = { ...claudeEnvironment(env, undefined), ...Object.fromEntries(cloud.map((name) => [name, env[name]])) };
  const child: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(all).filter(([name]) => !changesStart(name)));
  if (env.PATH !== undefined) child.PATH = launchPath(bin, { PATH: systemPath(env, program.avoid) }, program.avoid);
  return child;
}

/** Added when a key was held back, for someone who relied on it before v3. */
function heldBack(env: Env): string {
  const names = allowsApiKeys(env) ? [] : PAID_VARIABLES.filter((name) => /ANTHROPIC|CLAUDE/.test(name) && env[name]?.trim());
  return names.length === 0 ? "" : `. ${names.join(" and ")} ${names.length === 1 ? "is" : "are"} set but not passed on, as that bills by use; ${HOW_TO_ALLOW}`;
}

type RunResult =
  | { kind: "exited"; code: number | null; stdout: string }
  | { kind: "not-found" }
  | { kind: "timeout" }
  | { kind: "failed"; reason: string };

/** Kills the child and everything it started: the whole process group on POSIX, the child itself on Windows. */
function killGroup(child: ChildProcess): void {
  if (child.pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // The group is already gone; fall back to the direct child.
    }
  }
  child.kill("SIGKILL");
}

function startErrorResult(err: NodeJS.ErrnoException): RunResult {
  return err.code === "ENOENT" ? { kind: "not-found" } : { kind: "failed", reason: `claude CLI could not be started (${err.code ?? "unknown error"})` };
}

function run(bin: string, args: string[], stdin: string, timeoutMs: number, env: NodeJS.ProcessEnv, cwd: string): Promise<RunResult> {
  return new Promise((resolve) => {
    let child: ChildProcess & { stdout: NonNullable<ChildProcess["stdout"]>; stdin: NonNullable<ChildProcess["stdin"]> };
    try {
      // detached gives the CLI its own process group, so a timeout can stop anything it started too.
      child = spawn(bin, args, { shell: false, cwd, env, stdio: ["pipe", "pipe", "ignore"], detached: process.platform !== "win32" });
    } catch (err) {
      // spawn throws synchronously for some failures (for example E2BIG); report them like any other start failure.
      resolve(startErrorResult(err as NodeJS.ErrnoException));
      return;
    }
    const forget = onInterrupt(() => killGroup(child));
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (result: RunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      forget();
      resolve(result);
    };
    const timer = setTimeout(() => {
      killGroup(child);
      finish({ kind: "timeout" });
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_STDOUT_BYTES) {
        killGroup(child);
        finish({ kind: "failed", reason: "claude CLI output was too large" });
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", (err: NodeJS.ErrnoException) => finish(startErrorResult(err)));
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

/** The model that wrote the most; the CLI can also use a small one for its own housekeeping. */
function modelOf(result: Record<string, unknown>, requested: string | undefined): string {
  const used = result.modelUsage && typeof result.modelUsage === "object" ? (result.modelUsage as Record<string, { outputTokens?: unknown } | null>) : {};
  const wrote = (name: string) => Number(used[name]?.outputTokens) || 0;
  return Object.keys(used).sort((a, b) => wrote(b) - wrote(a))[0] ?? requested ?? "claude-cli";
}

function interpret<T>(result: Record<string, unknown>, req: JudgeRequest, model: string | undefined, env: Env): JudgeResponse<T> {
  if (result.is_error === true) {
    const text = typeof result.result === "string" ? result.result : "";
    if (AUTH_PATTERN.test(text)) return { status: "skipped", reason: `${NOT_SIGNED_IN}${heldBack(env)}` };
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

/**
 * Runs one judgement in a fresh private folder (mode 0700 from mkdtemp) that holds the system prompt in a 0600
 * file. The CLI runs with that folder as its working directory, so no project settings or CLAUDE.md are found.
 * The folder is removed afterwards, whatever happened.
 */
async function runInPrivateFolder(program: Program, req: JudgeRequest, model: string | undefined, env: Env, timeoutMs: number): Promise<RunResult> {
  const bin = program.find();
  if (bin === undefined) return { kind: "not-found" };
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), "markscheme-judge-"));
  } catch (err) {
    return { kind: "failed", reason: `could not create a temporary folder for the claude CLI (${(err as NodeJS.ErrnoException).code ?? "unknown error"})` };
  }
  const forget = onInterrupt(() => rmSync(dir, { recursive: true, force: true }));
  try {
    const promptFile = join(dir, "system-prompt.txt");
    await writeFile(promptFile, buildSystemPrompt(req.rubric), { encoding: "utf8", mode: 0o600, flag: "wx" });
    const args = [...buildClaudeArgs(req, model, env), "--system-prompt-file", promptFile];
    return await run(bin, args, wrapMaterial(req.input, req.inputEscaped === true), timeoutMs, judgeEnvironment(bin, program, env), dir);
  } catch (err) {
    return { kind: "failed", reason: `could not prepare the claude CLI call (${(err as NodeJS.ErrnoException).code ?? "unknown error"})` };
  } finally {
    await rm(dir, { recursive: true, force: true });
    forget();
  }
}

/**
 * Judge backed by the Claude Code CLI. Its id is "claude-cli:<model>", or "claude-cli:default", which names no fixed
 * model, so the calibration gate refuses it (floatingModel in src/calibrate/gate.ts).
 */
export function createClaudeCliJudge(opts: ClaudeCliJudgeOptions = {}): Judge {
  const env = opts.env ?? process.env;
  const program = claudeProgram(env);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CLAUDE_CLI_TIMEOUT_MS;
  return {
    id: `claude-cli:${opts.model ?? "default"}`,
    available: () => program.find() !== undefined,
    async judge<T>(req: JudgeRequest): Promise<JudgeResponse<T>> {
      const billed = allowsApiKeys(env) ? undefined : billedBy(env);
      if (billed) return { status: "skipped", reason: `claude CLI is set by ${billed} to use an account billed by use, not a subscription; ${HOW_TO_ALLOW}` };
      const ran = await runInPrivateFolder(program, req, opts.model, env, timeoutMs);
      switch (ran.kind) {
        case "not-found": return { status: "skipped", reason: notFound(program) };
        case "timeout": return { status: "error", reason: `claude CLI timed out after ${Math.round(timeoutMs / 1000)} s` };
        case "failed": return { status: "error", reason: ran.reason };
        case "exited": {
          const result = parseObject(ran.stdout);
          // The CLI reports a signed-out state as JSON with a non-zero exit, so parse before judging the code.
          if (result) return interpret<T>(result, req, opts.model, env);
          if (ran.code !== 0) return { status: "error", reason: `claude CLI exited with code ${ran.code}` };
          return { status: "error", reason: "claude CLI output was not valid JSON" };
        }
      }
    },
  };
}
