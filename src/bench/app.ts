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

/**
 * Hashes of the files a command names by an absolute path or one under ~, also inside an argument such as
 * "--config=/path". Not noticed: a change in what those files load, in a folder, or behind a relative path.
 */
function namedFiles(command: readonly string[]): string[] {
  const words = command.flatMap((arg) => [arg, ...arg.split(/[\s"'=;:,|&<>()]+/)]).map((w) => (w.startsWith("~/") ? join(homedir(), w.slice(2)) : w));
  return [...new Set(words)].filter((w) => isAbsolute(w) && statSync(w, { throwIfNoEntry: false })?.isFile()).map((path) => sha256(readFileSync(path)));
}

/** The app's version, or a hash of the generic command, its settings and the files it names. null when it cannot be known. */
export async function appIdentity(id: AdapterId, env: Env): Promise<string | null> {
  if (id === "fake") return null;
  if (id === "generic") {
    const { generic } = loadUserConfig(env);
    if (!generic) return null;
    const program = programNamed("the generic command", generic.command[0]!, env).find();
    return sha256(JSON.stringify([generic.command, generic.lab ?? null, generic.passEnv, namedFiles([...(program ? [program] : []), ...generic.command.slice(1)])])).slice(0, 16);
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
