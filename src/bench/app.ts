// What an adapter runs right now, so that results from an older app or another command are not reused.

import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { loadUserConfig, type AdapterId } from "../agents/index.ts";
import { childEnvironment } from "../agents/env.ts";
import { labProgram, programNamed } from "../agents/program.ts";
import { ANTIGRAVITY_BIN_VARIABLE, CLAUDE_BIN_VARIABLE, CODEX_BIN_VARIABLE, GEMINI_BIN_VARIABLE } from "../agents/variables.ts";
import { sha256 } from "./arms.ts";

type Env = Record<string, string | undefined>;

const PROGRAMS = {
  claude: [CLAUDE_BIN_VARIABLE, "claude"],
  codex: [CODEX_BIN_VARIABLE, "codex"],
  gemini: [GEMINI_BIN_VARIABLE, "gemini"],
  antigravity: [ANTIGRAVITY_BIN_VARIABLE, "agy"],
} as const;

/** Read again only when it was written to: a program can be a large file, and this runs after every attempt. */
const hashes = new Map<string, string>();
function hashOf(path: string): string {
  const { size, mtimeMs, ino } = statSync(path);
  const as = JSON.stringify([path, size, mtimeMs, ino]);
  if (!hashes.has(as)) hashes.set(as, sha256(readFileSync(path)).slice(0, 16));
  return hashes.get(as)!;
}

/**
 * Hashes of the files the generic command names by an absolute path or one under ~, also inside an argument such as
 * "--config=/path". Not noticed: a change in what those files load, in a folder, or behind a relative path.
 */
export function filesNamed(env: Env): Record<string, string> {
  const command = loadUserConfig(env).generic?.command;
  if (!command) return {};
  const args = command.slice(1).flatMap((arg) => [arg, ...arg.split(/[\s"'=;:,|&<>()]+/)]).map((w) => (w.startsWith("~/") ? join(homedir(), w.slice(2)) : w));
  const words = [programNamed("the generic command", command[0]!, env).find() ?? "", ...args];
  return Object.fromEntries(words.filter((w) => isAbsolute(w) && statSync(w, { throwIfNoEntry: false })?.isFile()).map((path) => [path, hashOf(path)]));
}

/** The app's version, or a hash of the generic command and its settings. null when it cannot be known. */
export async function appIdentity(id: AdapterId, env: Env): Promise<string | null> {
  if (id === "fake") return null;
  if (id === "generic") {
    const { generic } = loadUserConfig(env);
    if (!generic) return null;
    return sha256(JSON.stringify([generic.command, generic.lab ?? null, generic.passEnv])).slice(0, 16);
  }
  const [variable, usualName] = PROGRAMS[id];
  const bin = labProgram(id, id, variable, env, [], usualName).find();
  if (!bin) return null;
  return new Promise((done) => {
    execFile(bin, ["--version"], { cwd: tmpdir(), env: childEnvironment(env), timeout: 20_000 }, (err, stdout) => {
      done(err ? null : (/\d+(?:\.\d+)+[\w.+-]*/.exec(stdout)?.[0] ?? null));
    });
  });
}
