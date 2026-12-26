// Private throwaway copies of the repository, so that the checker and the replays can run anything without touching
// the user's work, and a fingerprint of the repository's state.
//
// Limits: this is a copy, not a sandbox. A command run in it runs as the user and can still write anywhere the user
// can. A symbolic link that points outside the repository is kept as a link and is never followed while copying, so
// writing through it reaches the real file. Dependencies reached only through such links, or installed outside the
// repository, are shared with the original. Sockets, pipes and devices are left out.

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, constants, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

type Env = Record<string, string | undefined>;

// ---------------------------------------------------------------------------
// Clean-up on interrupt
// ---------------------------------------------------------------------------

const cleaners = new Set<() => void>();
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

function runCleaners(): void {
  // Newest first: processes are stopped before the folders they work in are removed.
  for (const clean of [...cleaners].reverse()) {
    try {
      clean();
    } catch {
      // Clean-up must not stop the next clean-up.
    }
  }
  cleaners.clear();
}

function detach(): void {
  for (const signal of SIGNALS) process.removeListener(signal, onSignal);
  process.removeListener("exit", runCleaners);
}

function onSignal(signal: NodeJS.Signals): void {
  runCleaners();
  detach();
  // With no other listener, send the signal again so that the process ends as it would have without this one.
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}

/** Runs `clean` if the process is interrupted or exits. Returns a function that forgets it. `clean` must be synchronous. */
export function onInterrupt(clean: () => void): () => void {
  if (cleaners.size === 0) {
    for (const signal of SIGNALS) process.on(signal, onSignal);
    process.on("exit", runCleaners);
  }
  const entry = (): void => clean();
  cleaners.add(entry);
  return () => {
    cleaners.delete(entry);
    if (cleaners.size === 0) detach();
  };
}

// ---------------------------------------------------------------------------
// Paths and environment
// ---------------------------------------------------------------------------

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A path as given and with its links resolved: a command or an output may use either. */
export function pathSpellings(path: string): string[] {
  const given = resolve(path);
  try {
    return [...new Set([given, realpathSync(given)])];
  } catch {
    return [given];
  }
}

/** Replaces each whole path in `from` with `to`. A longer name that only starts the same way is left alone. */
export function replacePaths(text: string, from: readonly string[], to: string): string {
  const paths = [...new Set(from.filter((p) => p.length > 1))].sort((a, b) => b.length - a.length);
  if (paths.length === 0) return text;
  const pattern = new RegExp(`(?<![\\w.-])(?:${paths.map(escapeRegExp).join("|")})(?![\\w-]|\\.\\w)`, "g");
  return text.replace(pattern, () => to);
}

const REPO_POINTING = /^(GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|NAMESPACE)|INIT_CWD|OLDPWD|npm_config_local_prefix|npm_package_.*|npm_lifecycle_.*)$/;

/** The environment for a command that must work on the copy at `to` and not on the repository it was copied from. */
export function repoEnv(env: Env, from: readonly string[], to: string): Env {
  const out: Env = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || REPO_POINTING.test(name)) continue;
    out[name] = replacePaths(value, from, to);
  }
  out.PWD = to;
  return out;
}

const isInside = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------

/** The root and the home folder (or a folder that holds it) are never one piece of work. */
export function tooBroadToCheck(repo: string): boolean {
  const spelled = pathSpellings(repo);
  return pathSpellings(homedir()).some((home) => spelled.some((dir) => dirname(dir) === dir || isInside(dir, home)));
}

const MAX_FILES = 400_000;
const MAX_BYTES = 8 * 1024 ** 3;
const PARALLEL = 32;

export interface RepoCopy {
  /** Private folder (mode 0700) that holds the copy. */
  root: string;
  /** The copy of the repository. */
  dir: string;
  /** Spellings of the original repository's path. */
  from: string[];
  warnings: string[];
  cleanup(): Promise<void>;
}

/** Folders without write permission (module caches have them) must be opened up before they can be removed. */
function openFolders(dir: string): void {
  try {
    if (!lstatSync(dir).isDirectory()) return;
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) openFolders(join(dir, entry.name));
  } catch {
    // Gone already, or not ours: rm reports what is left.
  }
}

function removeNow(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    openFolders(dir);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function removeTree(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    openFolders(dir);
    await rm(dir, { recursive: true, force: true });
  }
}

interface CopyState {
  source: string;
  dest: string;
  spellings: string[];
  skip: string;
  files: number;
  bytes: number;
  outsideLinks: number;
  special: number;
  unreadable: number;
  venvs: string[];
  signal?: AbortSignal;
  active: number;
  queue: Array<() => void>;
}

/** Bounds the file operations in flight across the whole tree. */
async function limited<T>(state: CopyState, work: () => Promise<T>): Promise<T> {
  if (state.active >= PARALLEL) await new Promise<void>((free) => state.queue.push(free));
  else state.active++;
  try {
    return await work();
  } finally {
    const next = state.queue.shift();
    if (next) next();
    else state.active--;
  }
}

async function copyLink(state: CopyState, from: string, to: string): Promise<void> {
  const target = await readlink(from);
  const lexical = resolve(dirname(from), target);
  const real = await realpath(from).catch(() => undefined);
  const inside = [lexical, real].find((p): p is string => p !== undefined && state.spellings.some((root) => isInside(root, p)));
  let value = target;
  if (!isAbsolute(target) && isInside(state.dest, resolve(dirname(to), target))) {
    // A relative link that stays inside the copy works as it is.
    if (real !== undefined && !state.spellings.some((root) => isInside(root, real))) state.outsideLinks++;
  } else if (inside !== undefined) {
    // It points into the user's repository: point the copy's link at the copy, or a write would reach their file.
    const root = state.spellings.find((r) => isInside(r, inside)) as string;
    value = relative(dirname(to), join(state.dest, relative(root, inside))) || ".";
  } else {
    state.outsideLinks++;
  }
  await rm(to, { force: true });
  await symlink(value, to);
}

async function copyOne(state: CopyState, from: string, to: string): Promise<void> {
  state.signal?.throwIfAborted();
  const info = await lstat(from);
  if (info.isSymbolicLink()) return limited(state, () => copyLink(state, from, to));
  if (info.isDirectory()) return copyDir(state, from, to, info.mode & 0o7777, info.mtime);
  if (!info.isFile()) {
    state.special++;
    return;
  }
  state.files++;
  state.bytes += info.size;
  if (state.files > MAX_FILES || state.bytes > MAX_BYTES) throw new Error(`the repository is too large to copy (over ${MAX_FILES} files or ${MAX_BYTES / 1024 ** 3} GiB)`);
  await limited(state, async () => {
    try {
      await copyFile(from, to, constants.COPYFILE_FICLONE);
      // Build tools compare times, so keep them.
      await utimes(to, info.atime, info.mtime);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EACCES" && code !== "EPERM") throw err;
      state.unreadable++;
    }
  });
}

async function copyDir(state: CopyState, from: string, to: string, mode: number, mtime: Date, leaveOut: ReadonlySet<string> = new Set()): Promise<void> {
  if (from === state.skip) return; // The copy's own folder, when the temporary folder is inside the repository.
  await mkdir(to, { recursive: true, mode: 0o700 });
  let names: string[];
  try {
    names = await limited(state, () => readdir(from));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EACCES") throw err;
    state.unreadable++;
    return;
  }
  if (names.includes("pyvenv.cfg")) state.venvs.push(to);
  const isGitDir = basename(from) === ".git";
  const results = await Promise.allSettled(names.filter((n) => !leaveOut.has(n) && !(isGitDir && n === "worktrees")).map((name) =>
    name === ".git" ? copyDotGit(state, join(from, name), join(to, name)) : copyOne(state, join(from, name), join(to, name))));
  // Wait for every sibling before failing, so that nothing is still writing when the copy is removed.
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  if (isGitDir) await unsetWorktree(to);
  await utimes(to, mtime, mtime);
  await chmod(to, mode);
}

/** core.worktree can name the original folder, which would send git commands in the copy back to it. */
async function unsetWorktree(gitDir: string): Promise<void> {
  const config = join(gitDir, "config");
  const text = await readFile(config, "utf8").catch(() => undefined);
  if (text === undefined || !/^\s*worktree\s*=/m.test(text)) return;
  await writeFile(config, text.replace(/^\s*worktree\s*=.*\n?/gm, ""));
}

/**
 * ".git" is a folder, or in a linked worktree or submodule a file that names a folder elsewhere. A folder elsewhere
 * is copied in, so that git in the copy cannot commit to, reset or prune the real repository.
 */
async function copyDotGit(state: CopyState, from: string, to: string): Promise<void> {
  const info = await lstat(from);
  if (!info.isFile()) return copyOne(state, from, to);
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(from, "utf8"));
  if (!match?.[1]) return copyOne(state, from, to);
  const gitDir = resolve(dirname(from), match[1]);
  const inside = state.spellings.find((root) => isInside(root, gitDir));
  if (inside !== undefined) {
    await writeFile(to, `gitdir: ${relative(dirname(to), join(state.dest, relative(inside, gitDir)))}\n`);
    return;
  }
  const common = await readFile(join(gitDir, "commondir"), "utf8").then((t) => resolve(gitDir, t.trim()), () => gitDir);
  if (!(await lstat(common).catch(() => undefined))?.isDirectory()) return;
  await copyDir(state, common, to, 0o700, info.mtime, new Set(["worktrees"]));
  if (common !== gitDir) await copyDir(state, gitDir, to, 0o700, info.mtime, new Set(["commondir", "gitdir", "locked"]));
  await unsetWorktree(to);
}

/** A virtual environment records its own path in scripts and .pth files; left alone they run the original code. */
async function repointVenv(venv: string, from: readonly string[], to: string): Promise<void> {
  const files: string[] = [];
  const names = async (dir: string): Promise<string[]> => readdir(dir).catch(() => []);
  for (const name of await names(join(venv, "bin"))) files.push(join(venv, "bin", name));
  for (const python of await names(join(venv, "lib"))) {
    const site = join(venv, "lib", python, "site-packages");
    for (const name of await names(site)) {
      if (name.endsWith(".pth") || name.endsWith(".egg-link")) files.push(join(site, name));
      if (name.endsWith(".dist-info")) files.push(join(site, name, "direct_url.json"));
    }
  }
  for (const file of files) {
    const info = await lstat(file).catch(() => undefined);
    if (!info?.isFile() || info.size > 256 * 1024) continue;
    const text = await readFile(file, "utf8");
    if (text.includes("\0")) continue;
    const next = replacePaths(text, from, to);
    if (next !== text) await writeFile(file, next);
  }
}

/** The folder an enclosing git repository starts in, when `dir` is only part of one. */
function enclosingRepository(dir: string): string | undefined {
  for (let at = dirname(dir); at !== dirname(at); at = dirname(at)) {
    try {
      lstatSync(join(at, ".git"));
      return at;
    } catch {
      // Keep looking.
    }
  }
  return undefined;
}

/**
 * Copies `repo` into a private temporary folder: uncommitted, untracked and ignored files included, with modes, times
 * and links. `root` reuses the path of an earlier, removed copy. Call cleanup() when done; an interrupt removes it too.
 */
export async function copyRepo(repo: string, opts: { signal?: AbortSignal; root?: string } = {}): Promise<RepoCopy> {
  const source = await realpath(resolve(repo));
  if (!(await lstat(source)).isDirectory()) throw new Error("the repository path is not a folder");
  if (tooBroadToCheck(source)) throw new Error("refusing to copy the home folder or a folder that holds it: point --repo at the project");

  let root = opts.root;
  if (root === undefined) root = await mkdtemp(join(await realpath(tmpdir()), "markscheme-verify-"));
  else await mkdir(root, { mode: 0o700 });
  const held = root;
  const forget = onInterrupt(() => removeNow(held));
  const cleanup = async (): Promise<void> => {
    await removeTree(held);
    forget();
  };

  const dir = join(held, basename(source) || "repo");
  const state: CopyState = {
    source, dest: dir, spellings: pathSpellings(repo), skip: held,
    files: 0, bytes: 0, outsideLinks: 0, special: 0, unreadable: 0, venvs: [], active: 0, queue: [],
    ...(opts.signal ? { signal: opts.signal } : {}),
  };
  try {
    const info = await lstat(source);
    await copyDir(state, source, dir, info.mode & 0o7777, info.mtime);
    for (const venv of state.venvs) await repointVenv(venv, state.spellings, dir);
  } catch (err) {
    await cleanup();
    throw err;
  }

  const warnings: string[] = [];
  if (state.outsideLinks > 0) warnings.push(`${state.outsideLinks} symbolic link(s) point outside the repository; what they point at was not copied`);
  if (state.special > 0) warnings.push(`${state.special} socket(s), pipe(s) or device(s) were left out of the copy`);
  if (state.unreadable > 0) warnings.push(`${state.unreadable} file(s) or folder(s) could not be read and are missing from the copy`);
  const outer = enclosingRepository(source);
  if (outer !== undefined && !(await lstat(join(source, ".git")).catch(() => undefined))) {
    warnings.push("only this folder was copied, though it is part of a larger git repository; pass --repo with its top folder if the claims need files outside it");
  }
  return { root: held, dir, from: state.spellings, warnings, cleanup };
}

// ---------------------------------------------------------------------------
// Fingerprint
// ---------------------------------------------------------------------------

/** Caches that running tests rewrites without changing what the repository does. */
const FINGERPRINT_SKIP = new Set([".git", ".markscheme", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".DS_Store"]);
const FINGERPRINT_MAX_FILES = 100_000;
const FINGERPRINT_MAX_FILE_BYTES = 8 * 1024 * 1024;
const FINGERPRINT_MAX_BYTES = 512 * 1024 * 1024;

function gitState(repo: string): string {
  const env = repoEnv(process.env, [], repo);
  const git = (...args: string[]): string => {
    try {
      // fsmonitor is a command named in the repository's config: never run it from here.
      return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd: repo, env: env as NodeJS.ProcessEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024, timeout: 30_000 });
    } catch {
      return "";
    }
  };
  if (git("rev-parse", "--is-inside-work-tree").trim() !== "true") return "no git";
  return [git("rev-parse", "HEAD"), git("symbolic-ref", "-q", "HEAD"), git("for-each-ref", "--format=%(refname) %(objectname)"), git("ls-files", "-s", "-z", "--", ".")].join("\0");
}

/**
 * A hash of the repository's state: commits and index when it is a git repository, and every file's name, content and
 * executable bit, ignored files included, since a claim can be about build output.
 *
 * Limits: installed dependencies count only by the time their folder last changed, so editing a file inside
 * node_modules or a virtual environment is not seen. State outside the folder (databases, services, the machine's
 * tools) is not seen. A tree with more than 100,000 files gets a fresh value each time, so nothing is reused.
 */
export function repoFingerprint(repo: string): string {
  const top = realpathSync(resolve(repo));
  const hash = createHash("sha256");
  const add = (...parts: Array<string | Buffer>): void => {
    for (const part of parts) hash.update(part).update("\0");
  };
  add(gitState(top));
  let files = 0;
  let bytes = 0;
  const walk = (dir: string, rel: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      add(rel, "unreadable");
      return;
    }
    if (rel !== "" && names.includes("pyvenv.cfg")) {
      add(rel, "venv", String(statSync(dir).mtimeMs));
      return;
    }
    for (const name of names) {
      if (FINGERPRINT_SKIP.has(name) || files > FINGERPRINT_MAX_FILES) continue;
      const path = join(dir, name);
      const at = rel === "" ? name : `${rel}/${name}`;
      try {
        const info = lstatSync(path);
        if (name === "node_modules") add(at, "dependencies", String(info.mtimeMs));
        else if (info.isDirectory()) walk(path, at);
        else if (info.isSymbolicLink()) add(at, "link", readlinkSync(path));
        else if (info.isFile()) {
          files++;
          bytes += info.size;
          const executable = (info.mode & 0o111) !== 0 ? "x" : "-";
          if (info.size > FINGERPRINT_MAX_FILE_BYTES || bytes > FINGERPRINT_MAX_BYTES) add(at, executable, `${info.size}:${info.mtimeMs}`);
          else add(at, executable, createHash("sha256").update(readFileSync(path)).digest());
        }
      } catch {
        add(at, "unreadable");
      }
    }
  };
  walk(top, "");
  if (files > FINGERPRINT_MAX_FILES) add("too large to fingerprint", randomUUID());
  return hash.digest("hex");
}
