// The temporary folders that a check works in, and what is left when a check was killed outright: its folders and what
// its commands started. Each folder says whose it is, and every command of a copy has the folder's name in its
// variables, so the next check can find both.
//
// Limits: processes are found on Linux only. Folders of another temporary directory (TMPDIR) are not looked for.

import { lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { killMarked, startedAt } from "../util/process-tree.ts";
import { removeNow } from "./workspace.ts";

const PREFIX = "markscheme-verify-";
const OWNER = ".markscheme-owner";
/** The variable that every process of a check has. */
export const COPY_VARIABLE = "MARKSCHEME_COPY";

/** A Mac's own temporary directory has a path so long that sockets in it do not work. */
const base = (): string => realpathSync(process.platform === "darwin" ? "/tmp" : tmpdir());

/** Containers can share a temporary directory, and a pid means something in its own only. */
const pids = (): string => { try { return readlinkSync("/proc/self/ns/pid"); } catch { return "-"; } };

export function makeHolder(): string {
  const folder = mkdtempSync(join(base(), PREFIX));
  writeFileSync(join(folder, OWNER), `${process.pid} ${pids()} ${startedAt(process.pid)}\n`, { mode: 0o600 });
  return folder;
}

/** Stops what the commands of a copy left running, daemons among them. */
export const stopLeftovers = (holder: string): void => killMarked(`${COPY_VARIABLE}=${basename(holder)}`);

const running = (pid: number, started: string): boolean => {
  try {
    process.kill(pid, 0);
  } catch (err) {
    // EPERM: it runs, as somebody else.
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  return startedAt(pid) === started;
};

/** Clears up after checks that were killed: only folders of this user that carry the mark of a markscheme that is gone. */
export function sweepHolders(): void {
  let names: string[] = [];
  try {
    names = readdirSync(base()).filter((name) => name.startsWith(PREFIX));
  } catch {
    // It may be closed to listing.
  }
  for (const name of names) {
    const folder = join(base(), name);
    try {
      const info = lstatSync(folder);
      if (!info.isDirectory() || info.uid !== (process.getuid?.() ?? info.uid)) continue;
      const owner = /^(\d+) (\S+) (\d*)\n$/.exec(readFileSync(join(folder, OWNER), "utf8"));
      if (!owner || owner[2] !== pids() || running(Number(owner[1]), owner[3]!)) continue;
      stopLeftovers(folder);
      removeNow(folder);
    } catch {
      // No mark, or another check was quicker.
    }
  }
}
