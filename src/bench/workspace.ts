// The folder a case gives its agent: checked before a run, copied for each attempt, and looked for in the answer.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { outsideSuite } from "../config.ts";
import { UsageError } from "../errors.ts";
import type { SuiteCase } from "../types.ts";
import { sha256 } from "./arms.ts";

const MAX_KNOWN_FILE = 1024 * 1024;

function files(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) return files(path);
      return stat.isFile() ? [path] : [];
    });
}

/** Hash of every file in a workspace, so a changed workspace reruns its cases. Symbolic links are left out. */
export const folderHash = (dir: string): string => sha256(files(dir).map((path) => `${path.slice(dir.length)}:${sha256(readFileSync(path))}`).join("\n"));

/** The text of a workspace's files, for telling a path the task mentions from one the agent went to find. */
export const folderText = (dir: string): string => files(dir).filter((path) => statSync(path).size <= MAX_KNOWN_FILE).map((path) => readFileSync(path, "utf8")).join("\n");

/** The real path, also of something that does not exist yet. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

function holds(folder: string, path: string): boolean {
  const rel = relative(realPath(folder), realPath(path));
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

export interface Places {
  suiteDir: string;
  suiteFile: string;
  outDir: string;
}

export function workspaceOf(c: SuiteCase, at: Places): string | undefined {
  const given = c.vars?.["workspace"];
  if (given === undefined) return undefined;
  const refuse = (why: string) => new UsageError(`case "${c.id}": vars.workspace ${why}`);
  const outside = outsideSuite(at.suiteDir, given);
  if (outside) throw refuse(outside);
  const dir = resolve(at.suiteDir, given);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw refuse(`${given} is not a folder`);
  if (holds(dir, at.suiteFile)) throw refuse(`${given} holds the suite file, so the agent would be given the expected answers`);
  if (holds(dir, at.outDir)) throw refuse(`${given} holds the output folder, so the agent would be given earlier answers`);
  // Copied and hashed from where a link leads: links themselves are left out.
  const real = realpathSync(dir);
  if (files(real).length === 0) throw refuse(`${given} has no files in it to give the agent (symbolic links inside it are left out)`);
  return real;
}

/** Files in a workspace that git ignores: a clone would not have them. Empty when git cannot say. */
export function ignoredFiles(dir: string): string[] {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  try {
    const out = execFileSync("git", ["-C", dir, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
    return out.split("\0").filter(Boolean).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/** Devices and programs, which a command may name without anything being looked for. */
const ORDINARY = /^\/(dev|bin|sbin|usr)\//;
const PATHS = /(?<![\w:/.~\\-])~?\/[\w.@+-]+(?:\/[\w.@+-]+)+/g;

/**
 * Paths in an answer that lie outside the attempt's folder, at most 5. Paths the task itself mentions (`known`) do
 * not count, nor do ones whose first folder does not exist on this machine, such as a web address. An agent that
 * looked elsewhere and did not say so is not seen: adapters report the answer, not the tool calls.
 */
export function outsidePaths(answer: string, cwd: string, known: string): string[] {
  const found = (answer.match(PATHS) ?? []).map((path) => path.replace(/[.-]+$/, ""));
  const outside = found.filter((path) => {
    if (path.split("/").includes(basename(cwd)) || known.includes(path) || ORDINARY.test(path)) return false;
    return path.startsWith("~") || existsSync(`/${path.split("/")[1]}`);
  });
  return [...new Set(outside)].slice(0, 5);
}
