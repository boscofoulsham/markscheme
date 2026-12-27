// Private throwaway copies of the repository, so that the checker and the replays can run anything without touching
// the user's work, and a fingerprint of the repository's state.
//
// Limits: this is a copy, not a sandbox. A command run in it runs as the user and can still write anywhere the user
// can. Git in the copy is made to work on the copy alone (ownGit), or there is no copy, and its remotes cannot be
// pushed to (noPush): only a push that names the address itself still arrives. A symbolic link that points outside the repository is kept as a link and is never
// followed while copying, so writing through it reaches the real file. Dependencies reached only through such links, or
// installed outside the repository, are shared with the original. Sockets, pipes and devices are left out.

import { createHash, randomUUID } from "node:crypto";
import { chmodSync, constants, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, readlink, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findRepository, git, gitProgram } from "../util/git.ts";
import { onInterrupt } from "../util/interrupt.ts";
import { clearHolder, makeHolder, temporaryOf } from "./holder.ts";

export { onInterrupt };

type Env = Record<string, string | undefined>;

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

const REPO_POINTING = /^(GIT_(?!(AUTHOR|COMMITTER)_|TERMINAL_PROMPT$).*|INIT_CWD|OLDPWD|npm_config_local_prefix|npm_package_.*|npm_lifecycle_.*)$/;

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

/** For an interrupt, where nothing asynchronous finishes. */
export function removeNow(dir: string): void {
  // A copy that was cut short may still be writing its last files.
  const options = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };
  try {
    rmSync(dir, options);
  } catch {
    openFolders(dir);
    rmSync(dir, options);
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
  /** Every .git in the copy, and the folder its objects came from. */
  gits: Array<{ path: string; from: string }>;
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

/** Every virtual environment links to the machine's own python: nothing worth a warning. */
function isVenvInterpreter(link: string): boolean {
  return /^(?:python|pypy)[\d.]*$/.test(basename(link)) && existsSync(join(dirname(dirname(link)), "pyvenv.cfg"));
}

async function copyLink(state: CopyState, from: string, to: string): Promise<void> {
  const target = await readlink(from);
  const lexical = resolve(dirname(from), target);
  const real = await realpath(from).catch(() => undefined);
  const inside = [lexical, real].find((p): p is string => p !== undefined && state.spellings.some((root) => isInside(root, p)));
  let value = target;
  if (!isAbsolute(target) && isInside(state.dest, resolve(dirname(to), target))) {
    // A relative link that stays inside the copy works as it is.
    if (real !== undefined && !state.spellings.some((root) => isInside(root, real)) && !isVenvInterpreter(from)) state.outsideLinks++;
  } else if (inside !== undefined) {
    // It points into the user's repository: point the copy's link at the copy, or a write would reach their file.
    const root = state.spellings.find((r) => isInside(r, inside)) as string;
    value = relative(dirname(to), join(state.dest, relative(root, inside))) || ".";
  } else if (!isVenvInterpreter(from)) {
    state.outsideLinks++;
  }
  await rm(to, { force: true });
  await symlink(value, to);
}

/** Folders that python's venv makes, all of them rebuilt from what is declared elsewhere. */
const VENV_FOLDERS = new Set(["bin", "lib", "lib64", "include", "share", "Scripts", "Lib", "Include"]);

/** pyvenv.cfg alone is not enough: put in a source folder, it would hide what is there. */
function isVenv(dir: string, names: readonly string[]): boolean {
  return names.includes("pyvenv.cfg") && ["bin/python", "bin/python3", "Scripts/python.exe"].some((python) => lstatSync(join(dir, python), { throwIfNoEntry: false }));
}

/** Where a link inside a .git leads, when that is outside the repository: git would write through it. */
async function sharedGitPart(state: CopyState, from: string, to: string): Promise<string | undefined> {
  if (!relative(state.dest, to).split(sep).includes(".git")) return undefined;
  const real = await realpath(from).catch(() => undefined);
  return real !== undefined && !state.spellings.some((root) => isInside(root, real)) ? real : undefined;
}

async function copyOne(state: CopyState, from: string, to: string): Promise<void> {
  state.signal?.throwIfAborted();
  const info = await lstat(from);
  const shared = info.isSymbolicLink() ? await sharedGitPart(state, from, to) : undefined;
  if (shared !== undefined) return copyOne(state, shared, to);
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
  if (isVenv(from, names)) state.venvs.push(to);
  const isGitDir = basename(from) === ".git";
  const results = await Promise.allSettled(names.filter((n) => !leaveOut.has(n) && !(isGitDir && n === "worktrees")).map((name) =>
    name === ".git" ? copyDotGit(state, join(from, name), join(to, name)) : copyOne(state, join(from, name), join(to, name))));
  // Wait for every sibling before failing, so that nothing is still writing when the copy is removed.
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  await utimes(to, mtime, mtime);
  await chmod(to, mode);
}

/**
 * Makes git in the copy work on the copy alone, then asks git whether it does. Without this, `git checkout .` in the
 * copy could overwrite the user's unsaved work.
 */
async function ownGit(state: CopyState, { path, from }: CopyState["gits"][number]): Promise<void> {
  const top = dirname(path);
  const text = await readFile(path, "utf8").catch(() => undefined);
  const named = text === undefined ? undefined : /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
  const gitDir = named === undefined ? path : resolve(top, named);
  for (const name of ["config", "config.worktree"]) {
    const file = join(gitDir, name);
    const config = await readFile(file, "utf8").catch(() => undefined);
    if (config === undefined) continue;
    // Hooks, includes and remotes can name the original by its full path too.
    const next = replacePaths(config, state.spellings, state.dest);
    if (next !== config) await writeFile(file, next);
    // A .git says by its place what its worktree is. Git finds every spelling of the setting; a pattern does not.
    // Asked from outside the copy: inside it, git stops at the very setting that has to go.
    if (/worktree/i.test(next)) {
      const outside = dirname(state.dest);
      git(outside, ["config", "--file", file, "--unset-all", "core.worktree"]);
      if (git(outside, ["config", "--file", file, "--get-all", "core.worktree"])?.trim()) throw new Error(`core.worktree could not be removed from ${name} in the copy, so git there would still work on the original`);
    }
  }
  // Borrowed objects are only read, but a relative path to them has to start where it used to.
  const alternates = join(gitDir, "objects", "info", "alternates");
  const borrowed = await readFile(alternates, "utf8").catch(() => undefined);
  if (borrowed !== undefined) {
    const lines = borrowed.split("\n").map((line) => (line === "" || line.startsWith("#") || isAbsolute(line) ? line : resolve(from, "objects", line)));
    await writeFile(alternates, replacePaths(lines.join("\n"), state.spellings, state.dest));
  }
  staysInside(state.dest, top, existsSync(join(gitDir, "HEAD")));
  noPush(top, join(gitDir, "config"), resolve(state.source, relative(state.dest, top)));
}

/** Git takes it for a path, finds nothing there and says so. */
const NOWHERE = "/dev/null/no-push-from-a-check";

/** A push from the copy would arrive like any other. Fetching is left alone: it changes nothing but the copy. */
function noPush(dir: string, config: string, original?: string): void {
  const outside = dirname(dir);
  const names = (git(dir, ["remote"]) ?? "").split("\n").filter(Boolean);
  for (const name of names) {
    // "../origin.git" is counted from the original's place.
    const urls = (git(outside, ["config", "--file", config, "--get-all", `remote.${name}.url`]) ?? "").split("\n").filter(Boolean);
    if (original !== undefined && urls.some((url) => /^\.\.?(?:\/|$)/.test(url))) {
      git(outside, ["config", "--file", config, "--unset-all", `remote.${name}.url`]);
      for (const url of urls) git(outside, ["config", "--file", config, "--add", `remote.${name}.url`, /^\.\.?(?:\/|$)/.test(url) ? resolve(original, url) : url]);
    }
    // A second push address, from the user's own config for example, would be pushed to as well.
    git(outside, ["config", "--file", config, "--unset-all", `remote.${name}.pushurl`]);
    git(outside, ["config", "--file", config, `remote.${name}.pushurl`, NOWHERE]);
    const left = (git(dir, ["remote", "get-url", "--push", "--all", name]) ?? "").split("\n").filter((url) => url !== "" && url !== NOWHERE);
    if (left.length > 0) throw new Error(`the remote ${name} could still be pushed to from the copy: its push address is set outside the repository's own config`);
  }
}

/** Submodules that are kept in .git and not checked out can still be pushed from there. */
async function gitModules(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(entries.filter((e) => e.isDirectory()).map(async (e) => {
    const at = join(dir, e.name);
    return existsSync(join(at, "HEAD")) && existsSync(join(at, "objects")) ? [at, ...(await gitModules(join(at, "modules")))] : gitModules(at);
  }));
  return found.flat();
}

/** Throws when git, run in `dir`, would work on anything outside `copy`, or does not say where it would work. */
function staysInside(copy: string, dir: string, holdsGit = false): void {
  const answer = git(dir, ["rev-parse", "--absolute-git-dir", "--git-common-dir", "--git-path", "objects", "--git-path", "refs"]);
  if (answer === undefined && holdsGit && gitProgram(dir)) throw new Error("git gives no answer in the copy, so it is not known what it would work on: run git status in the repository to see why");
  // Asked apart, because a bare repository has none and git would stop there.
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  const real = (path: string): string => {
    try {
      return realpathSync(resolve(dir, path));
    } catch {
      return resolve(dir, path);
    }
  };
  const elsewhere = `${answer ?? ""}\n${top ?? ""}`.split("\n").find((path) => path !== "" && !isInside(copy, real(path)));
  if (elsewhere) throw new Error(`git in the copy would still work on ${elsewhere}: a git setting, or a temporary folder inside a git repository, sends it there`);
}

/**
 * ".git" is a folder, or in a linked worktree or submodule a file that names a folder elsewhere. A folder elsewhere
 * is copied in, so that git in the copy cannot commit to, reset or prune the real repository.
 */
async function copyDotGit(state: CopyState, from: string, to: string): Promise<void> {
  const info = await lstat(from);
  const place = { path: to, from };
  state.gits.push(place);
  if (!info.isFile()) {
    if (info.isSymbolicLink()) place.from = await realpath(from).catch(() => from);
    return copyOne(state, from, to);
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(from, "utf8"));
  if (!match?.[1]) return copyOne(state, from, to);
  const gitDir = resolve(dirname(from), match[1]);
  place.from = gitDir;
  const inside = state.spellings.find((root) => isInside(root, gitDir));
  if (inside !== undefined) {
    await writeFile(to, `gitdir: ${relative(dirname(to), join(state.dest, relative(inside, gitDir)))}\n`);
    return;
  }
  const common = await readFile(join(gitDir, "commondir"), "utf8").then((t) => resolve(gitDir, t.trim()), () => gitDir);
  place.from = common;
  if (!(await lstat(common).catch(() => undefined))?.isDirectory()) return;
  await copyDir(state, common, to, 0o700, info.mtime, new Set(["worktrees"]));
  if (common !== gitDir) await copyDir(state, gitDir, to, 0o700, info.mtime, new Set(["commondir", "gitdir", "locked"]));
}

/** Compiled files and images, which are not worth reading to look for a path. */
const NOT_TEXT = /\.(pyc|pyd|so|dll|dylib|a|exe|whl|zip|gz|png|jpe?g|gif|ico|woff2?|ttf|npy|npz|pkl|mo)$/i;

/**
 * A virtual environment records its own path, and that of a package installed with `pip install -e`, in scripts, .pth
 * files and import hooks. Left alone they run the original code, and write beside it.
 */
async function repointVenv(state: CopyState, venv: string): Promise<void> {
  const repoint = (file: string): Promise<void> => limited(state, async () => {
    const info = await lstat(file).catch(() => undefined);
    if (!info?.isFile() || info.size > 256 * 1024) return;
    const text = await readFile(file).catch(() => undefined);
    if (!text || !state.spellings.some((root) => text.includes(root)) || text.includes(0)) return;
    const next = replacePaths(text.toString("utf8"), state.spellings, state.dest);
    await chmod(file, info.mode | 0o200);
    await writeFile(file, next);
    await chmod(file, info.mode & 0o7777);
  });
  const walk = async (dir: string): Promise<void> => {
    const entries = await limited(state, () => readdir(dir, { withFileTypes: true }).catch(() => []));
    await Promise.all(entries.map((e) => (e.isDirectory() ? (e.name === "__pycache__" ? undefined : walk(join(dir, e.name))) : e.isFile() && !NOT_TEXT.test(e.name) ? repoint(join(dir, e.name)) : undefined)));
  };
  const libs = (await readdir(join(venv, "lib")).catch(() => [])).map((python) => join(venv, "lib", python, "site-packages"));
  await Promise.all(["bin", "Scripts", join("Lib", "site-packages")].map((name) => walk(join(venv, name))));
  await Promise.all([...libs.map(walk), repoint(join(venv, "pyvenv.cfg"))]);
}

/** The folder an enclosing git repository starts in, when `dir` is only part of one. */
export function enclosingRepository(dir: string): string | undefined {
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
  if (root === undefined) root = makeHolder();
  else await mkdir(root, { mode: 0o700 });
  const held = root;
  const own = opts.root === undefined;
  const forget = onInterrupt(() => (own ? clearHolder(held) : removeNow(held)));
  const cleanup = async (): Promise<void> => {
    await removeTree(held);
    if (own) await removeTree(temporaryOf(held));
    forget();
  };

  const dir = join(held, basename(source) || "repo");
  const state: CopyState = {
    source, dest: dir, spellings: pathSpellings(repo), skip: held,
    files: 0, bytes: 0, outsideLinks: 0, special: 0, unreadable: 0, venvs: [], gits: [], active: 0, queue: [],
    ...(opts.signal ? { signal: opts.signal } : {}),
  };
  try {
    const info = await lstat(source);
    await copyDir(state, source, dir, info.mode & 0o7777, info.mtime);
    for (const venv of state.venvs) await repointVenv(state, venv);
    for (const place of state.gits) await ownGit(state, place);
    for (const { path } of state.gits) for (const module of await gitModules(join(path, "modules"))) noPush(module, join(module, "config"));
    staysInside(dir, dir);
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
  const top = findRepository(repo);
  if (top === undefined) return "no git";
  const ask = (...args: string[]): string => git(repo, args, { workTree: top }) ?? "";
  return [ask("rev-parse", "HEAD"), ask("symbolic-ref", "-q", "HEAD"), ask("for-each-ref", "--format=%(refname) %(objectname)"), ask("ls-files", "-s", "-z", "--", ".")].join("\0");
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
    const venv = rel !== "" && isVenv(dir, names);
    if (venv) add(rel, "venv", String(statSync(dir).mtimeMs));
    for (const name of names) {
      if (venv && VENV_FOLDERS.has(name)) continue;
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
