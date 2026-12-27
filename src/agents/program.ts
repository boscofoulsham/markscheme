// Finds the program behind an adapter. The repository under check must not supply it: `npm run` and an activated
// virtual environment put the repository's own folders first on PATH, and a planted "claude" would write its own verdict.
//
// The repository of the current folder is avoided for every caller, whatever else the caller names.
//
// Limits: this guards the program and the interpreter it is started with, not everything on the machine. A program
// planted outside the repository, by an agent that runs as the user, is found like any other.

import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { accountHome } from "../util/account.ts";
import { loadUserConfig, type ProgramId } from "./config.ts";
import type { SignIn } from "./types.ts";

type Env = Record<string, string | undefined>;

export function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isUnder(folders: readonly string[], path: string): boolean {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    // It does not exist, so only its name can be judged.
  }
  return folders.some((folder) =>
    [path, real].some((p) => {
      const rel = relative(folder, p);
      return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
    }),
  );
}

/**
 * The current folder and the git repositories it is in. The account's home folder, or one that holds it, is left out:
 * programs the user installed are under it. $HOME is not asked, as a repository can set it.
 */
export function currentRepositories(): string[] {
  let cwd: string;
  try {
    cwd = realpathSync(process.cwd());
  } catch {
    return [];
  }
  const found: string[] = [];
  for (let at = cwd; at !== dirname(at) && !isUnder([at], accountHome()); at = dirname(at)) {
    if (at === cwd || lstatSync(join(at, ".git"), { throwIfNoEntry: false })) found.push(at);
  }
  return found;
}

const pathEntries = (env: Env): string[] => (env.PATH ?? "").split(delimiter);

/**
 * The absolute path of a program, or undefined. Relative PATH entries are not searched, and nothing in or linked into
 * the folders in `avoid` is ever returned.
 */
export function findBinary(name: string, env: Env, avoid: readonly string[] = []): string | undefined {
  const extensions = process.platform === "win32" ? ["", ...(env.PATHEXT ?? ".EXE;.CMD").split(";")] : [""];
  const paths = /[/\\]/.test(name) ? [resolve(name)] : pathEntries(env).filter((dir) => isAbsolute(dir)).map((dir) => join(dir, name));
  const candidates = paths.flatMap((path) => extensions.map((extension) => path + extension));
  return candidates.find((path) => isExecutableFile(path) && !isUnder(avoid, path));
}

/** PATH without its relative entries and the folders in `avoid`. */
export function systemPath(env: Env, avoid: readonly string[]): string {
  return pathEntries(env).filter((dir) => isAbsolute(dir) && !isUnder(avoid, dir)).join(delimiter);
}

/** What a launcher script may call on its way to the real program. */
const LAUNCHER_TOOLS = ["env", "sh", "bash", "node", "bun", "deno", "dirname", "basename", "readlink", "realpath", "uname", "sed", "cat"];

function interpreterOf(program: string): string[] {
  let first: string;
  try {
    first = readFileSync(program).subarray(0, 256).toString("latin1").split("\n", 1)[0] ?? "";
  } catch {
    return [];
  }
  const match = /^#!\s*\S*\/env\s+(?:-\S+\s+)*([^\s=]+)/.exec(first);
  return match?.[1] ? [match[1]] : [];
}

/**
 * PATH for the checker process. The repository's own folders stay on it, as the tests may need them, but one that
 * holds a program the checker is started with goes last, so that it cannot stand in for the real node or sh.
 */
export function launchPath(program: string, env: Env, avoid: readonly string[]): string | undefined {
  if (env.PATH === undefined) return undefined;
  const tools = [...LAUNCHER_TOOLS, ...interpreterOf(program)];
  const last = (dir: string): boolean => !isAbsolute(dir) || (isUnder(avoid, dir) && tools.some((tool) => isExecutableFile(join(dir, tool))));
  const entries = pathEntries(env);
  return [...entries.filter((dir) => !last(dir)), ...entries.filter(last)].join(delimiter);
}

export interface Program {
  /** The absolute path. Looked for until it is found, then never again: a later "claude" cannot take over. */
  find(): string | undefined;
  /** Why find() gave nothing. */
  missing(): Extract<SignIn, { reason: string }>;
  avoid: readonly string[];
}

export function programNamed(label: string, name: string, env: Env, named: readonly string[] = []): Program {
  const avoid = [...named, ...currentRepositories()];
  let found: string | undefined;
  return {
    avoid,
    find: () => (found ??= findBinary(name, env, avoid)),
    missing() {
      const places = /[/\\]/.test(name) ? [resolve(name)] : pathEntries(env).filter((dir) => isAbsolute(dir));
      const planted = places.some((path) => isUnder(avoid, path)) || findBinary(name, env) !== undefined;
      return { state: "not_installed", reason: planted ? `${label} is not installed outside the repository; one inside the repository is never used` : `${label} is not installed` };
    },
  };
}

/** The program of a lab's CLI: the variable, then `programs:` in the user's config, then the usual name on PATH. */
export function labProgram(label: string, id: ProgramId, variable: string, env: Env, avoid: readonly string[] = [], usualName: string = id): Program {
  const typed = env[variable]?.trim();
  if (typed) return programNamed(label, typed, env, avoid);
  const { programs, programsError } = loadUserConfig(env);
  // Falling back to PATH would ignore what the user asked for without saying so.
  if (programsError) return { avoid, find: () => undefined, missing: () => ({ state: "not_installed", reason: `${label} was not looked for: ${programsError}` }) };
  return programNamed(label, programs?.[id] ?? usualName, env, avoid);
}
