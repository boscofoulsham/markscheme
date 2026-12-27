// Stops a child process and everything it started, including what started a session of its own. An agent CLI runs each
// shell command in a new session, so a signal to the CLI's process group never reaches a hanging test.
//
// Limits: a process counts as started by the child while its parent, session or process group leads back to one that
// does. One that left all three (a double-forked daemon) is not found. Linux reads /proc, other POSIX systems `ps`;
// on Windows only the child itself is stopped.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { currentRepositories, findBinary } from "../agents/program.ts";

/** After SIGTERM, how long a program gets to stop its own children. */
export const TREE_GRACE_MS = 2000;
const POLL_MS = 50;

interface Row {
  pid: number;
  /** Parent, process group and session: any of them may name the process that started it. */
  from: number[];
  /** Tells a process from a later one with the same pid. */
  started: string;
}

function linuxRows(names = readdirSync("/proc")): Row[] {
  const rows: Row[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const text = readFileSync(`/proc/${name}/stat`, "utf8");
      // The command name sits in brackets and may hold spaces or brackets, so read from the last ")".
      const [state, ppid, pgrp, session, ...rest] = text.slice(text.lastIndexOf(")") + 2).split(" ");
      if (state !== "Z" && state !== "X") rows.push({ pid: Number(name), from: [Number(ppid), Number(pgrp), Number(session)], started: rest[15] ?? "" });
    } catch {
      // It ended while the list was read.
    }
  }
  return rows;
}

/** Tells a process from a later one with the same pid: when it started. Empty when that is not known (Linux only). */
export const startedAt = (pid: number): string => (process.platform === "linux" ? linuxRows([String(pid)])[0]?.started : undefined) ?? "";

function psRows(): Row[] {
  const ps = findBinary("ps", process.env, currentRepositories());
  if (!ps) return [];
  const text = execFileSync(ps, ["-A", "-o", "pid=,ppid=,pgid=,stat="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
  return text.split("\n").flatMap((line) => {
    const [pid, ppid, pgid, stat] = line.trim().split(/\s+/);
    return pid && ppid && pgid && !stat?.startsWith("Z") ? [{ pid: Number(pid), from: [Number(ppid), Number(pgid)], started: "" }] : [];
  });
}

function rowsNow(): Row[] {
  try {
    return process.platform === "linux" ? linuxRows() : psRows();
  } catch {
    return [];
  }
}

/** Adds to `known` every running process that leads back to `root` or to one already in it, and says which run now. */
function trace(root: number, known: Map<number, string>): number[] {
  const rows = rowsNow().filter((r) => r.pid !== process.pid);
  // A pid that now belongs to another process is not ours, and nor is what that one starts.
  let rootReplaced = false;
  for (const { pid, started } of rows) {
    if (!known.has(pid) || known.get(pid) === started) continue;
    known.delete(pid);
    if (pid === root) rootReplaced = true;
  }
  const ours = new Set(rootReplaced ? known.keys() : [root, ...known.keys()]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows) {
      if (ours.has(row.pid) || !row.from.some((p) => ours.has(p))) continue;
      ours.add(row.pid);
      grew = true;
    }
  }
  const running = rows.filter((r) => ours.has(r.pid));
  for (const { pid, started } of running) known.set(pid, started);
  return running.map((r) => r.pid);
}

function send(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Gone already.
  }
}

/** Kills the child and all it started, at once. For interrupts and exits, where nothing can be waited for. */
export function killTree(root: number | undefined, known: Map<number, string> = new Map()): void {
  if (root === undefined) return;
  if (process.platform === "win32") return send(root, "SIGKILL");
  // Again until nothing is left, as a process can start another while the list is read.
  for (let i = 0; i < 5; i++) {
    const running = trace(root, known);
    send(-root, "SIGKILL");
    if (running.length === 0) return;
    for (const pid of running) send(pid, "SIGKILL");
  }
}

/** Whether a process works in one of the folders or has a file in one open. */
function uses(pid: string, folders: readonly string[]): boolean {
  const link = (path: string): string => { try { return readlinkSync(path); } catch { return ""; } };
  const inside = (path: string): boolean => folders.some((folder) => path === folder || path.startsWith(`${folder}/`));
  if (inside(link(`/proc/${pid}/cwd`))) return true;
  try {
    return readdirSync(`/proc/${pid}/fd`).some((fd) => inside(link(`/proc/${pid}/fd/${fd}`)));
  } catch {
    return false;
  }
}

/**
 * Kills every process whose variables hold `mark`, which nothing else on the machine has: a database that a command
 * started as a daemon leads back to nobody. Some write over their variables to show a title, as redis-server does, so
 * those of this user that use one of `folders` go too. Linux only.
 */
export function killMarked(mark: string, folders: readonly string[] = []): void {
  if (process.platform !== "linux") return;
  for (let i = 0; i < 5; i++) {
    const marked = readdirSync("/proc").filter((name) => {
      if (!/^\d+$/.test(name) || Number(name) === process.pid) return false;
      try {
        if (readFileSync(`/proc/${name}/environ`, "latin1").split("\0").includes(mark)) return true;
        return folders.length > 0 && statSync(`/proc/${name}`).uid === process.getuid!() && uses(name, folders);
      } catch {
        return false;
      }
    });
    if (marked.length === 0) return;
    for (const pid of marked) send(Number(pid), "SIGKILL");
  }
}

/** Asks the child's process group to stop, gives it a moment to stop its own children, then kills what is left. */
export async function stopTree(root: number | undefined, graceMs = TREE_GRACE_MS): Promise<void> {
  if (root === undefined || process.platform === "win32") return killTree(root);
  const known = new Map<number, string>();
  // Traced first: once the child is gone, its orphans no longer lead back to it.
  let running = trace(root, known);
  send(-root, "SIGTERM");
  const deadline = performance.now() + graceMs;
  while (running.length > 0 && performance.now() < deadline) {
    await new Promise((done) => setTimeout(done, POLL_MS));
    running = trace(root, known);
    // With the child gone, nobody is left to stop the others.
    if (!running.includes(root)) break;
  }
  killTree(root, known);
}
