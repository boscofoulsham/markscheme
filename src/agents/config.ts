// The user's own settings for agents, in ~/.markscheme/config.yml. A repo's files are never read here: the agent
// being checked can edit them, so they must not choose who checks it.
//
//   checker: codex:gpt-6.3-astra      # or auto, none, claude, gemini, antigravity, generic
//   generic:
//     command: my-agent --print --model={model}   # or a list of arguments; prompt on stdin, answer on stdout
//     lab: other                                  # anthropic, openai, google or other
//     pass_env: [MY_AGENT_TOKEN]                  # secret-named variables the command needs to sign in
//   pass_env: [DATABASE_URL]          # secrets that checkers and proofs may see; the checker's lab may see them too
//   programs:                         # when a CLI is not on PATH: full paths
//     claude: /opt/claude/bin/claude
//   runs_url: https://runs.example/mcp # send run state to this server, with MARKSCHEME_RUNS_TOKEN
//   hook_timeout: 600                 # seconds the stop hook may take; 300 when not set, 840 at most
//   allow_docker: true                # let a check use Docker; off by default, as a check could then change what is in it
//   allow_api_keys: true              # let a check use a paid API key or gateway; off by default
//
// On the command line MARKSCHEME_GENERIC_COMMAND, MARKSCHEME_CLAUDE_BIN (_CODEX_, _GEMINI_, _ANTIGRAVITY_),
// MARKSCHEME_RUNS_URL and MARKSCHEME_ALLOW_API_KEYS outrank the file. The stop hook and the MCP server ignore them (see trusted.ts).

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parse } from "yaml";
import { markschemeHome } from "../runstate/home.ts";
import type { Lab } from "./types.ts";
import { GENERIC_COMMAND_VARIABLE } from "./variables.ts";

type Env = Record<string, string | undefined>;

const MAX_CONFIG_BYTES = 64 * 1024;
/**
 * How long a person waits at most when a check hangs. Of the stored checks half took under 20 s, and the longest that
 * ended about 110 s. The checker itself gets some 70% of this, and the replays the rest.
 */
export const DEFAULT_HOOK_TIMEOUT_S = 300;
/** `markscheme setup` gives the app's own hook timeout a margin above this. */
export const MAX_HOOK_TIMEOUT_S = 840;
const LABS: readonly Lab[] = ["anthropic", "openai", "google", "other"];

const PROGRAM_IDS = ["claude", "codex", "gemini", "antigravity"] as const;
export type ProgramId = (typeof PROGRAM_IDS)[number];

export interface GenericConfig {
  /** Program and arguments, placeholders not yet filled. */
  command: string[];
  lab?: Lab;
  passEnv: string[];
}

export interface UserConfig {
  checker?: string;
  generic?: GenericConfig;
  allowApiKeys?: boolean;
  allowDocker?: boolean;
  /** Seconds. */
  hookTimeout?: number;
  /** Why `hook_timeout` was not used as it stands. */
  hookTimeoutError?: string;
  /** Secret-looking variables of the project that the checker and the proofs get. */
  passEnv?: string[];
  /** Kept even when it is not a usable address, so that posting fails with a warning. */
  runsUrl?: string;
  programs?: Partial<Record<ProgramId, string>>;
  /** Why `programs` could not be used. */
  programsError?: string;
  /** Why the file or the generic section could not be used. */
  error?: string;
}

/** Splits a command line into arguments: quotes and backslashes only, no variables, globs or shell operators. */
export function splitCommand(line: string): string[] | undefined {
  const args: string[] = [];
  let current: string | undefined;
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (quote) {
      if (char === quote) quote = "";
      else if (char === "\\" && quote === '"' && (line[i + 1] === '"' || line[i + 1] === "\\")) current += line[++i]!;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current ??= "";
    } else if (char === "\\" && i + 1 < line.length) {
      current = (current ?? "") + line[++i]!;
    } else if (/\s/.test(char)) {
      if (current !== undefined) args.push(current);
      current = undefined;
    } else {
      current = (current ?? "") + char;
    }
  }
  if (quote) return undefined;
  if (current !== undefined) args.push(current);
  return args;
}

function commandOf(value: unknown): string[] | undefined {
  const args = typeof value === "string" ? splitCommand(value) : Array.isArray(value) && value.every((v) => typeof v === "string") ? value : undefined;
  return args?.[0] ? args : undefined;
}

/** The settings file, as a person would name it. */
export const configPath = (env: Env): string => (env.MARKSCHEME_HOME?.trim() ? join(markschemeHome(env), "config.yml") : "~/.markscheme/config.yml");

function readFile(env: Env): { data: Record<string, unknown> } | { error: string } {
  const path = join(markschemeHome(env), "config.yml");
  try {
    if (statSync(path).size > MAX_CONFIG_BYTES) return { error: `${path} is too large` };
    const data: unknown = parse(readFileSync(path, "utf8")) ?? {};
    if (typeof data !== "object" || Array.isArray(data)) return { error: `${path} is not a list of settings` };
    return { data: data as Record<string, unknown> };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { data: {} };
    const why = (err as Error).name === "YAMLParseError" ? "not valid YAML" : (code ?? "not valid YAML");
    return { error: `${path} could not be read (${why})` };
  }
}

function readPrograms(value: unknown, config: UserConfig): void {
  const entries = value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [["", undefined]];
  for (const [id, path] of entries as [string, unknown][]) {
    if (!PROGRAM_IDS.includes(id as ProgramId)) config.programsError = `programs in config.yml takes ${PROGRAM_IDS.join(", ")}`;
    // A bare or relative name would be looked up in places a repository can change.
    else if (typeof path !== "string" || !isAbsolute(path)) config.programsError = `programs.${id} in config.yml must be a full path`;
    else config.programs = { ...config.programs, [id]: path };
  }
}

export function loadUserConfig(env: Env): UserConfig {
  const file = readFile(env);
  const data = "data" in file ? file.data : {};
  const config: UserConfig = "error" in file ? { error: file.error } : {};
  if (typeof data.checker === "string" && data.checker.trim()) config.checker = data.checker.trim();
  if (typeof data.allow_api_keys === "boolean") config.allowApiKeys = data.allow_api_keys;
  else if (data.allow_api_keys !== undefined) config.error = "allow_api_keys must be true or false";
  if (typeof data.allow_docker === "boolean") config.allowDocker = data.allow_docker;
  else if (data.allow_docker !== undefined) config.error = "allow_docker must be true or false";
  if (data.hook_timeout !== undefined && data.hook_timeout !== null) {
    const seconds = data.hook_timeout;
    if (typeof seconds !== "number" || !(seconds > 0)) config.hookTimeoutError = `hook_timeout in config.yml must be a number of seconds, so the usual ${DEFAULT_HOOK_TIMEOUT_S} are used`;
    else {
      config.hookTimeout = Math.min(seconds, MAX_HOOK_TIMEOUT_S);
      if (seconds > MAX_HOOK_TIMEOUT_S) config.hookTimeoutError = `hook_timeout in config.yml is more than ${MAX_HOOK_TIMEOUT_S} seconds, when the app would stop the hook, so ${MAX_HOOK_TIMEOUT_S} are used`;
    }
  }
  if (data.runs_url !== undefined && data.runs_url !== null) config.runsUrl = String(data.runs_url).trim();
  if (Array.isArray(data.pass_env)) config.passEnv = data.pass_env.filter((n): n is string => typeof n === "string");
  if (data.programs !== undefined) readPrograms(data.programs, config);
  const section = (data.generic && typeof data.generic === "object" ? data.generic : {}) as Record<string, unknown>;
  const fromEnv = env[GENERIC_COMMAND_VARIABLE]?.trim();
  const given = fromEnv || section.command;
  if (given === undefined) return config;
  const command = commandOf(given);
  if (!command) return { ...config, error: "the generic command is empty or has an unclosed quote" };
  if (section.lab !== undefined && !LABS.includes(section.lab as Lab)) return { ...config, error: `generic.lab must be one of ${LABS.join(", ")}` };
  const passEnv = Array.isArray(section.pass_env) ? section.pass_env.filter((n): n is string => typeof n === "string") : [];
  config.generic = { command, ...(section.lab ? { lab: section.lab as Lab } : {}), passEnv };
  return config;
}
