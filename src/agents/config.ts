// The user's own settings for agents, in ~/.markscheme/config.yml. A repo's files are never read here: the agent
// being checked can edit them, so they must not choose who checks it.
//
//   checker: codex:gpt-6.3-astra      # or auto, none, claude, gemini, generic
//   generic:
//     command: my-agent --print --model={model}   # or a list of arguments; prompt on stdin, answer on stdout
//     lab: other                                  # anthropic, openai, google or other
//     pass_env: [MY_AGENT_TOKEN]                  # secret-named variables the command needs to sign in
//
// MARKSCHEME_GENERIC_COMMAND replaces generic.command.

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { markschemeHome } from "../runstate/home.ts";
import type { Lab } from "./types.ts";

type Env = Record<string, string | undefined>;

export const GENERIC_COMMAND_VARIABLE = "MARKSCHEME_GENERIC_COMMAND";
const MAX_CONFIG_BYTES = 64 * 1024;
const LABS: readonly Lab[] = ["anthropic", "openai", "google", "other"];

export interface GenericConfig {
  /** Program and arguments, placeholders not yet filled. */
  command: string[];
  lab?: Lab;
  passEnv: string[];
}

export interface UserConfig {
  checker?: string;
  generic?: GenericConfig;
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

export function loadUserConfig(env: Env): UserConfig {
  const file = readFile(env);
  const data = "data" in file ? file.data : {};
  const config: UserConfig = "error" in file ? { error: file.error } : {};
  if (typeof data.checker === "string" && data.checker.trim()) config.checker = data.checker.trim();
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
