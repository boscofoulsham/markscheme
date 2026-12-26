// Runs one child program: no shell, its own process group, a timeout that kills the whole group, capped output.
// Every adapter goes through here, so these rules hold for every lab's CLI alike.
//
// Limits: POSIX process groups. A grandchild that starts a session of its own (setsid) leaves the group and is not
// killed. On Windows only the direct child is killed, and .cmd shims cannot be started without a shell.

import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";

type Env = Record<string, string | undefined>;

export interface ProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
  timeoutMs: number;
  signal?: AbortSignal;
  maxStdoutBytes?: number;
  /** "fail": more output than the cap is a failure. "tail": keep only the end, for long event streams. */
  overflow?: "fail" | "tail";
}

export type ProcessResult =
  | { kind: "exited"; code: number | null; stdout: string; stderr: string }
  | { kind: "not-found" }
  | { kind: "timeout" }
  | { kind: "aborted" }
  | { kind: "failed"; reason: string };

const DEFAULT_MAX_STDOUT = 8 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;
/** How long to wait for output after the program exits, when something it left behind still holds the pipe. */
const DRAIN_MS = 1000;
/** setTimeout overflows above this and fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The absolute path of a program, or undefined. Only absolute PATH entries are searched: with "." or a relative
 * entry on PATH, a repo under check could otherwise supply its own "claude" and write its own verdict.
 */
export function findBinary(name: string, env: Env): string | undefined {
  if (name.includes("/")) {
    const path = isAbsolute(name) ? name : resolve(name);
    return isExecutableFile(path) ? path : undefined;
  }
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const path = join(dir, name);
    if (isExecutableFile(path)) return path;
  }
  return undefined;
}

/** Process groups still running, so an interrupted markscheme does not leave an agent spending usage. */
const live = new Set<ChildProcess>();
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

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

function killAll(): void {
  for (const child of live) killGroup(child);
}

function onSignal(signal: NodeJS.Signals): void {
  killAll();
  unhook();
  // With nobody else listening, a handler would swallow the signal, so send it again and die as usual.
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}

function hook(): void {
  process.on("exit", killAll);
  for (const signal of SIGNALS) process.on(signal, onSignal);
}

function unhook(): void {
  process.off("exit", killAll);
  for (const signal of SIGNALS) process.off(signal, onSignal);
}

function track(child: ChildProcess): void {
  if (live.size === 0) hook();
  live.add(child);
}

function untrack(child: ChildProcess): void {
  if (live.delete(child) && live.size === 0) unhook();
}

/** Keeps at most `max` bytes: the newest ones. */
function tailBuffer(max: number): { push(chunk: Buffer): void; text(): string } {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    push(chunk) {
      chunks.push(chunk);
      size += chunk.length;
      while (chunks.length > 1 && size - chunks[0]!.length >= max) size -= chunks.shift()!.length;
    },
    text: () => Buffer.concat(chunks).subarray(-max).toString("utf8"),
  };
}

export function runProcess(bin: string, args: string[], opts: ProcessOptions): Promise<ProcessResult> {
  return new Promise((done) => {
    if (opts.signal?.aborted) return done({ kind: "aborted" });
    const startFailed = (err: NodeJS.ErrnoException): ProcessResult =>
      err.code === "ENOENT" ? { kind: "not-found" } : { kind: "failed", reason: `could not be started (${err.code ?? "unknown error"})` };
    let child: ChildProcess;
    try {
      child = spawn(bin, args, { shell: false, cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    } catch (err) {
      // spawn throws at once for some failures, E2BIG among them.
      return done(startFailed(err as NodeJS.ErrnoException));
    }
    track(child);
    const max = opts.maxStdoutBytes ?? DEFAULT_MAX_STDOUT;
    const stdout = tailBuffer(max);
    const stderr = tailBuffer(MAX_STDERR);
    let size = 0;
    let settled = false;
    let drain: NodeJS.Timeout | undefined;
    const finish = (result: ProcessResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      opts.signal?.removeEventListener("abort", onAbort);
      // Also after a normal exit: anything the agent left running in the background goes with it.
      killGroup(child);
      untrack(child);
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      done(result);
    };
    const exited = (code: number | null): ProcessResult => ({ kind: "exited", code, stdout: stdout.text(), stderr: stderr.text() });
    const onAbort = (): void => finish({ kind: "aborted" });
    const timer = setTimeout(() => finish({ kind: "timeout" }), Math.min(Math.max(opts.timeoutMs, 1), MAX_TIMER_MS));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max && (opts.overflow ?? "fail") === "fail") return finish({ kind: "failed", reason: "output was too large" });
      stdout.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (err: NodeJS.ErrnoException) => finish(startFailed(err)));
    child.on("exit", (code) => {
      drain = setTimeout(() => finish(exited(code)), DRAIN_MS);
    });
    child.on("close", (code) => finish(exited(code)));
    // A program that exits early closes stdin; that shows in the exit code, not here.
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.stdin);
  });
}
