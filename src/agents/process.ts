// Runs one child program: no shell, its own process group, a timeout that stops all it started, capped output.
// Every adapter goes through here, so these rules hold for every lab's CLI alike.
//
// Limits: see process-tree.ts for what counts as started by the child. What the CLI put in a session of its own is
// found only while the CLI still runs, so not after an exit of its own. On Windows only the direct child is killed,
// and .cmd shims cannot be started without a shell.

import { spawn, type ChildProcess } from "node:child_process";
import { onInterrupt } from "../util/interrupt.ts";
import { killTree, stopTree } from "../util/process-tree.ts";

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
    // An interrupted markscheme must not leave an agent spending usage.
    const forget = onInterrupt(() => killTree(child.pid));
    const max = opts.maxStdoutBytes ?? DEFAULT_MAX_STDOUT;
    const stdout = tailBuffer(max);
    const stderr = tailBuffer(MAX_STDERR);
    let size = 0;
    let settled = false;
    let drain: NodeJS.Timeout | undefined;
    const finish = async (result: ProcessResult): Promise<void> => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      opts.signal?.removeEventListener("abort", onAbort);
      // Stopped by us: the CLI gets a moment to stop its own children first. After an exit of its own, anything it
      // left running in the background goes with it.
      if (result.kind === "exited") killTree(child.pid);
      else await stopTree(child.pid);
      forget();
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      done(result);
    };
    const exited = (code: number | null): ProcessResult => ({ kind: "exited", code, stdout: stdout.text(), stderr: stderr.text() });
    const onAbort = (): void => void finish({ kind: "aborted" });
    const timer = setTimeout(() => void finish({ kind: "timeout" }), Math.min(Math.max(opts.timeoutMs, 1), MAX_TIMER_MS));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max && (opts.overflow ?? "fail") === "fail") return void finish({ kind: "failed", reason: "output was too large" });
      stdout.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (err: NodeJS.ErrnoException) => void finish(startFailed(err)));
    child.on("exit", (code) => {
      drain = setTimeout(() => void finish(exited(code)), DRAIN_MS);
    });
    child.on("close", (code) => void finish(exited(code)));
    // A program that exits early closes stdin; that shows in the exit code, not here.
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.stdin);
  });
}
