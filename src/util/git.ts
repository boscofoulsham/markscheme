// Git, asked by markscheme itself. The repository's settings and the environment can send git to another folder
// (core.worktree, GIT_DIR) or put another program in its place, so the folder is found without git, the program comes
// from outside the repository, and nothing of the environment but PATH, the home folder and the locale is passed on.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { currentRepositories, findBinary, systemPath } from "../agents/program.ts";
import { accountHome } from "./account.ts";

/** A folder, or in a linked worktree or a submodule a file that names one. */
function holdsRepository(dir: string): boolean {
  const path = join(dir, ".git");
  try {
    return statSync(path).isDirectory() ? existsSync(join(path, "HEAD")) : /^gitdir:/.test(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
}

/** The top of the git repository that `dir` is in: the nearest folder up from it that holds a .git. */
export function findRepository(dir: string): string | undefined {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (holdsRepository(at)) return at;
    if (at === dirname(at)) return undefined;
  }
}

/** The git to use: one from outside the repository. */
export const gitProgram = (dir: string): string | undefined => findBinary("git", process.env, [resolve(dir), ...currentRepositories()]);

/** What git prints, or undefined when it fails. */
export function git(dir: string, args: readonly string[], opts: { workTree?: string; timeoutMs?: number } = {}): string | undefined {
  const avoid = [resolve(dir), ...currentRepositories()];
  const bin = gitProgram(dir);
  if (!bin) return undefined;
  const env: NodeJS.ProcessEnv = { PATH: systemPath(process.env, avoid), HOME: accountHome(), LC_ALL: "C" };
  for (const name of ["SystemRoot", "TMPDIR", "TEMP", "TMP"]) if (process.env[name]) env[name] = process.env[name];
  try {
    // fsmonitor is a command named in the repository's config: never run it from here.
    const first = ["-c", "core.fsmonitor=false", "-C", dir, ...(opts.workTree ? [`--work-tree=${opts.workTree}`] : [])];
    return execFileSync(bin, [...first, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024, timeout: opts.timeoutMs ?? 30_000 });
  } catch {
    return undefined;
  }
}
