// What an adapter runs right now, so that results from an older app or another command are not reused.

import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { loadUserConfig, type AdapterId } from "../agents/index.ts";
import { childEnvironment } from "../agents/env.ts";
import { labProgram } from "../agents/program.ts";
import { ANTIGRAVITY_BIN_VARIABLE, CLAUDE_BIN_VARIABLE, CODEX_BIN_VARIABLE, GEMINI_BIN_VARIABLE } from "../agents/variables.ts";
import { sha256 } from "./arms.ts";

type Env = Record<string, string | undefined>;

const PROGRAMS = {
  claude: [CLAUDE_BIN_VARIABLE, "claude"],
  codex: [CODEX_BIN_VARIABLE, "codex"],
  gemini: [GEMINI_BIN_VARIABLE, "gemini"],
  antigravity: [ANTIGRAVITY_BIN_VARIABLE, "agy"],
} as const;

/** The app's version, or a hash of the generic command and its settings. null when it cannot be known. */
export async function appIdentity(id: AdapterId, env: Env): Promise<string | null> {
  if (id === "fake") return null;
  if (id === "generic") {
    const { generic } = loadUserConfig(env);
    return generic ? sha256(JSON.stringify([generic.command, generic.lab ?? null, generic.passEnv])).slice(0, 16) : null;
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
