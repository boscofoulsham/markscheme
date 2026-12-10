// Stops what is left of a command's process group once the command has exited, so a server or other helper it
// started in the background does not outlive the attempt. POSIX only: on Windows the runner starts no process group.
import { readdirSync, readFileSync } from "node:fs";

/** After SIGTERM, how long stopProcessGroup waits for the group to end before it sends SIGKILL. */
export const STOP_GRACE_MS = 500;
/** How long stopProcessGroup waits for the group to end after SIGKILL. A process stuck in the kernel can outlast it. */
export const KILL_WAIT_MS = 1000;
const POLL_MS = 25;

/** The state letter and process group of a process, read from the text of /proc/<pid>/stat. */
export function parseProcStat(text: string): { state: string; pgrp: number } | undefined {
  // The command name sits in brackets and may itself hold spaces or brackets, so read from the last ")".
  const end = text.lastIndexOf(")");
  if (end < 0) return undefined;
  const [state, , pgrp] = text.slice(end + 2).split(" ");
  const group = Number(pgrp);
  if (state === undefined || state === "" || !Number.isInteger(group)) return undefined;
  return { state, pgrp: group };
}

/**
 * What /proc shows of a process group: "live" when a member still runs, "zombies" when every member has exited but
 * has not been reaped (a container whose first process does not reap orphans), "absent" when /proc lists no member.
 */
function procGroupState(pgid: number): "live" | "zombies" | "absent" {
  let found = false;
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    let text: string;
    try {
      text = readFileSync(`/proc/${name}/stat`, "utf8");
    } catch {
      continue; // The process ended while the list was read.
    }
    const stat = parseProcStat(text);
    if (stat?.pgrp !== pgid) continue;
    if (stat.state !== "Z" && stat.state !== "X") return "live";
    found = true;
  }
  return found ? "zombies" : "absent";
}

/**
 * True while some process of the group still runs. A member that has exited but was not reaped yet (a zombie) does
 * not count: it holds no port or file and cannot be stopped. Only Linux can tell those apart, through /proc.
 */
export function groupRunning(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
  } catch {
    return false; // No such group, or none of it can be signalled.
  }
  if (process.platform !== "linux") return true;
  try {
    // "absent" means this /proc does not show the group (another PID namespace), so trust the signal check.
    return procGroupState(pgid) !== "zombies";
  } catch {
    return true;
  }
}

/** Sends `signal` to the group. True when it reached a process; false when the group had no process left. */
function signalGroup(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false; // The group ended, or its last process left it (setsid), between the check and the signal.
  }
}

/** Waits up to `ms` for the group to end. True when it did. */
async function waitForGroupToEnd(pgid: number, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (groupRunning(pgid)) {
    if (performance.now() >= deadline) return false;
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
  return true;
}

/**
 * Stops every process still running in process group `pgid`: SIGTERM, then SIGKILL to what is left after
 * STOP_GRACE_MS, then waits up to KILL_WAIT_MS for the group to end. Resolves to true when a process was still
 * running in the group and the SIGTERM reached the group, so something was stopped. Never rejects. Does nothing on
 * Windows, or when `pgid` is undefined. A process that started a session or process group of its own (setsid, or
 * job control with `set -m`) is not in the group: it is not stopped, and it cannot be seen, so it never makes this
 * true. One that leaves the group between the check and the SIGTERM is not stopped either.
 */
export async function stopProcessGroup(pgid: number | undefined): Promise<boolean> {
  if (pgid === undefined || process.platform === "win32" || !groupRunning(pgid)) return false;
  if (!signalGroup(pgid, "SIGTERM")) return false;
  if (await waitForGroupToEnd(pgid, STOP_GRACE_MS)) return true;
  signalGroup(pgid, "SIGKILL");
  await waitForGroupToEnd(pgid, KILL_WAIT_MS);
  return true;
}
