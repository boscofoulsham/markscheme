// The temporary folders that a check works in, and what is left when a check was killed outright: its folders and what
// its commands started. Each folder says whose it is, and every command of a copy has the folder's name in its
// variables, so the next check can find both.
//
// A check has two folders of the same name. The copy is in the person's own cache, as many a test tool leaves out
// whatever is in a folder called tmp. What the commands put down for a while is in the system's temporary folder, whose
// path is short enough for a socket. Where the cache cannot be used, both are there: so it is on Linux as a rule, whose
// cache is a hidden folder.
//
// Limits: processes are found on Linux only. Folders of another temporary directory (TMPDIR) are not looked for. A
// daemon that writes over its variables, leaves the folder and holds no file in it is not found without the wall's own
// processes.

import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { findRepository } from "../util/git.ts";
import { killMarked, startedAt } from "../util/process-tree.ts";
import { removeNow } from "./workspace.ts";

const PREFIX = "markscheme-verify-";
const AGENT_PREFIX = "markscheme-agent-";
/** Far longer than any call of an agent. */
const AGENT_OLD_MS = 24 * 60 * 60 * 1000;
const OWNER = ".markscheme-owner";
/** The variable that every process of a check has. */
export const COPY_VARIABLE = "MARKSCHEME_COPY";

/** A Mac's own temporary directory has a path so long that sockets in it do not work. */
const system = (): string => realpathSync(process.platform === "darwin" ? "/tmp" : tmpdir());

/** The folder for copies in the person's cache, made when `make` is set. Undefined when it is not theirs alone, is under a folder called tmp too, is in a hidden folder, from which Express 5 sends no file (seen live), or is in a git repository, which git in a copy without one would take for its own. */
function ownCache(make: boolean): string | undefined {
  if (process.platform === "win32") return undefined;
  const given = process.env.XDG_CACHE_HOME;
  const cache = given && isAbsolute(given) ? given : join(homedir(), ...(process.platform === "darwin" ? ["Library", "Caches"] : [".cache"]));
  const path = join(cache, "markscheme", "copies");
  try {
    if (make) mkdirSync(path, { recursive: true, mode: 0o700 });
    const real = realpathSync(path);
    const info = lstatSync(real);
    if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o022) !== 0) return undefined;
    return /\/te?mp\/|\/\./i.test(`${real}/`) || findRepository(real) !== undefined ? undefined : real;
  } catch {
    return undefined;
  }
}

/** Containers can share a temporary directory, and a pid means something in its own only. */
const pids = (): string => { try { return readlinkSync("/proc/self/ns/pid"); } catch { return "-"; } };

export function makeHolder(): string {
  const mark = (folder: string): void => writeFileSync(join(folder, OWNER), `${process.pid} ${pids()} ${startedAt(process.pid)}\n`, { mode: 0o600 });
  const temporary = mkdtempSync(join(system(), PREFIX));
  mark(temporary);
  const cache = ownCache(true);
  if (cache === undefined) return temporary;
  const folder = join(cache, basename(temporary));
  try {
    mkdirSync(folder, { mode: 0o700 });
    mark(folder);
    return folder;
  } catch {
    return temporary;
  }
}

/** The folder with a short path that belongs to a holder, for $TMPDIR. It can be the holder itself. */
export const temporaryOf = (holder: string): string => join(system(), basename(holder));

/** Removes both folders, at once. */
export function clearHolder(holder: string): void {
  for (const folder of new Set([holder, temporaryOf(holder)])) removeNow(folder);
}

/** Stops what the commands of a copy left running, daemons among them. */
export const stopLeftovers = (holder: string): void => killMarked(`${COPY_VARIABLE}=${basename(holder)}`, [holder, temporaryOf(holder)]);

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
  const listed = (folder: string | undefined): string[] => {
    try {
      return folder === undefined ? [] : readdirSync(folder).map((name) => join(folder, name));
    } catch {
      // It may be closed to listing.
      return [];
    }
  };
  for (const folder of [...listed(ownCache(false)), ...listed(system())]) {
    const agent = basename(folder).startsWith(AGENT_PREFIX);
    if (!agent && !basename(folder).startsWith(PREFIX)) continue;
    try {
      const info = lstatSync(folder);
      if (!info.isDirectory() || info.uid !== (process.getuid?.() ?? info.uid)) continue;
      // What a call of an agent left has no mark, so its age has to say that nobody uses it.
      if (agent) {
        if (Date.now() - info.mtimeMs > AGENT_OLD_MS) removeNow(folder);
        continue;
      }
      const owner = /^(\d+) (\S+) (\d*)\n$/.exec(readFileSync(join(folder, OWNER), "utf8"));
      if (!owner || owner[2] !== pids() || running(Number(owner[1]), owner[3]!)) continue;
      stopLeftovers(folder);
      removeNow(folder);
    } catch {
      // No mark, or another check was quicker.
    }
  }
}
