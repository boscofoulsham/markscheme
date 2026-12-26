// Stands in front of the checker's shell. A command that would act on the outside is not run, and the rest get no way to
// the web but the ones that ignore proxy settings, no input to wait for, and a time limit. `shellGuard` writes the program that a CLI is told to start its
// commands with (Claude Code's CLAUDE_CODE_SHELL_PREFIX); the rest of this file is what that program asks.
//
// Limits: those of outside.ts. The checker's own words cannot switch it off, but a checker that set out to could.

import { spawn } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { constants, hostname, tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { killTree, stopTree } from "../util/process-tree.ts";
import { actsOutside } from "./outside.ts";

/** How long one command of a check may take. */
export const DEFAULT_PROOF_TIMEOUT_MS = 120_000;

/** Nothing listens there, and the port names itself in the error. */
export const DEAD_PROXY = "http://127.0.0.1:9";
const PROXIES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "FTP_PROXY"];

/** Variables that send web requests nowhere, this machine excepted. */
export function noWeb(): Record<string, string> {
  const here = ["localhost", "127.0.0.1", "::1", "0.0.0.0", hostname()].join(",");
  return Object.fromEntries([...PROXIES.map((name) => [name, DEAD_PROXY]), ["NO_PROXY", here]].flatMap(([name, value]) => [[name!, value!], [name!.toLowerCase(), value!]]));
}

export const whyRefused = (why: string): string => `this would act on the outside (${why}), and a check may not push, publish, deploy or send`;

const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** Writes the program to `path`. It takes one argument, the command line, and stops it after `limitMs`. */
export function shellGuard(path: string, bash: string, limitMs = DEFAULT_PROOF_TIMEOUT_MS): string {
  writeFileSync(path, `#!${bash}\nexec ${[process.execPath, "--no-warnings", fileURLToPath(import.meta.url), bash, String(limitMs)].map(quoted).join(" ")} "$1"\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

/** The command itself: Claude Code wraps it as `... && eval '<command>' < /dev/null && pwd ...`. */
const inner = (line: string): string => {
  const at = line.lastIndexOf("&& eval ");
  return at < 0 ? line : line.slice(at + 3);
};

function refusal(line: string): string | undefined {
  try {
    return actsOutside(inner(line), process.cwd(), { env: process.env, also: [tmpdir()] });
  } catch {
    // A command that cannot be read is run, as before there was a guard.
    return undefined;
  }
}

function main(bash: string, limitMs: number, line: string): void {
  const say = (text: string): void => void process.stderr.write(`markscheme ${text}\n`);
  const why = refusal(line);
  if (why !== undefined) {
    say(`did not run it: ${whyRefused(why)}. Read the script instead${process.env.MARKSCHEME_SESSION_LOG ? ", or the log at $MARKSCHEME_SESSION_LOG" : ""}.`);
    process.exitCode = 126;
    return;
  }
  // Claude Code hands on a stdin that never closes when a command holds a heredoc, and a program that reads it waits
  // for good. Nor does its own time limit end such a command in print mode (both seen live, version 2.1.358).
  const child = spawn(bash, ["-c", line], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, ...noWeb() } });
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

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv[2]!, Number(process.argv[3]), process.argv[4] ?? "");
