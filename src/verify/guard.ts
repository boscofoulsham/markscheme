// Stands in front of the checker's shell. A command that would push, publish, deploy or send is not run. The rest run
// behind the wall (wall.ts), with no input to wait for, a folder of their own for temporary files, and a time limit.
// `shellGuard` writes the program that a CLI is told to start its commands with (Claude Code's
// CLAUDE_CODE_SHELL_PREFIX); the rest of this file is what that program asks.
//
// The CLI itself is outside the wall, as it has to reach its model.

import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, readFileSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { killTree, stopTree } from "../util/process-tree.ts";
import { signNothing } from "../util/start-variables.ts";
import { boundsOf, whyRefused, type Bounds } from "./bounds.ts";

/** How long one command of a check may take. */
export const DEFAULT_PROOF_TIMEOUT_MS = 120_000;

export interface GuardSettings extends Bounds {
  bash: string;
  limitMs: number;
  /** For temporary files, and removed with the check. */
  tmp?: string;
  /** What was refused is added here, a line for each. */
  refusals?: string;
}

const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** Writes the program to `path`. It takes one argument, the command line. */
export function shellGuard(path: string, settings: GuardSettings): string {
  writeFileSync(path, `#!${settings.bash}\nexec ${[process.execPath, "--no-warnings", fileURLToPath(import.meta.url), JSON.stringify(settings)].map(quoted).join(" ")} "$1"\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

/** Why commands of the checker were refused since the last time this was asked. */
export function refusalsIn(path: string): string[] {
  try {
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    writeFileSync(path, "");
    return [...new Set(lines)];
  } catch {
    return [];
  }
}

/** The command itself: Claude Code wraps it as `... && eval '<command>' < /dev/null && pwd ...`. */
const inner = (line: string): string => {
  const at = line.lastIndexOf("&& eval ");
  return at < 0 ? line : line.slice(at + 3);
};

function main(settings: GuardSettings, line: string): void {
  const { bash, limitMs, tmp, refusals } = settings;
  const say = (text: string): void => void process.stderr.write(`markscheme ${text}\n`);
  const bounded = boundsOf(inner(line), process.cwd(), settings, { env: process.env, also: [tmpdir()] });
  if (bounded.refused !== undefined) {
    if (refusals) appendFileSync(refusals, `${bounded.refused.replace(/\s+/g, " ")}\n`);
    say(`did not run it: ${whyRefused(bounded.refused)}. That is a limit of markscheme's, and says nothing about the claim: check it another way, such as running the code behind the command against a server of your own${process.env.MARKSCHEME_SESSION_LOG ? ", or reading $MARKSCHEME_SESSION_LOG for what was done" : ""}.`);
    process.exitCode = 126;
    return;
  }
  const env = { ...process.env, ...(tmp ? { TMPDIR: tmp, TMP: tmp, TEMP: tmp } : {}) };
  signNothing(env);
  const [program, ...args] = bounded.enclose(env)([bash, "-c", line]);
  // Claude Code hands on a stdin that never closes when a command holds a heredoc, and a program that reads it waits
  // for good. Nor does its own time limit end such a command in print mode (both seen live, version 2.1.358).
  const child = spawn(program!, args, { stdio: ["ignore", "inherit", "inherit"], env });
  let stopped = false;
  const timer = setTimeout(() => {
    stopped = true;
    say(`stopped it after ${Math.round(limitMs / 1000)} s, the most that one command may take.`);
    void stopTree(child.pid).then(() => process.exit(124));
  }, limitMs);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => {
      killTree(child.pid);
      process.exit(128 + constants.signals[signal]);
    });
  }
  child.on("error", (err) => {
    say(`could not start the shell (${err.message}).`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    if (stopped) return;
    clearTimeout(timer);
    process.exit(code ?? 128 + (signal ? constants.signals[signal] : 0));
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main(JSON.parse(process.argv[2]!) as GuardSettings, process.argv[3] ?? "");
