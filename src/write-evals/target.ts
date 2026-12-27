// The thing evals are written for: a repo folder, a skill folder or one file. It is only ever read, and agents
// get a capped copy of it.

import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve, sep } from "node:path";
import { UsageError } from "../errors.ts";

export const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");

export const MAX_INSTRUCTION_CHARS = 100_000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 2000;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "dist", "build", "coverage", ".markscheme"]);
const SECRET_FILE = /^(\.env(\..*)?|\.netrc|\.npmrc|.*\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa).*|credentials(\.json)?)$/i;

const GENERATED = new Set(["dev.yml", "flagged.yml", "sidecar.json", "manifest.json", "looks.jsonl", "cases.json"]);

export interface Target {
  kind: "file" | "skill" | "repo";
  path: string;
  /** Files whose text is the agent's instructions, relative to the target folder. */
  instructionFiles: string[];
  instructions: string;
}

const textOf = (path: string): string => readFileSync(path, "utf8").slice(0, MAX_INSTRUCTION_CHARS);
const isFile = (path: string): boolean => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};

export function loadTarget(path: string): Target {
  const full = resolve(path);
  let stat;
  try {
    stat = statSync(full);
  } catch {
    throw new UsageError(`target not found: ${path}`);
  }
  if (stat.isFile()) {
    if (stat.size > MAX_FILE_BYTES) throw new UsageError(`target file ${path} is larger than 1 MB`);
    return { kind: "file", path: full, instructionFiles: [basename(full)], instructions: textOf(full) };
  }
  if (isFile(join(full, "SKILL.md"))) return { kind: "skill", path: full, instructionFiles: ["SKILL.md"], instructions: textOf(join(full, "SKILL.md")) };
  let files = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"].filter((f) => isFile(join(full, f)));
  if (files.length === 0) files = ["README.md"].filter((f) => isFile(join(full, f)));
  const instructions = files.map((f) => textOf(join(full, f))).join("\n\n").slice(0, MAX_INSTRUCTION_CHARS);
  return { kind: "repo", path: full, instructionFiles: files, instructions };
}

/** The path with every link followed, as far as it exists. */
function real(path: string): string {
  const full = resolve(path);
  try {
    return realpathSync(full);
  } catch {
    const up = dirname(full);
    return up === full ? full : join(real(up), basename(full));
  }
}

/** Reports of improve lying in a folder itself, going by their own mark: they describe held-out results. */
function reportsIn(folder: string): Set<string> {
  const marked = (name: string, mark: RegExp) => isFile(join(folder, name)) && mark.test(textOf(join(folder, name)).slice(0, 2000));
  const found = new Set<string>();
  if (marked("report.md", /^# markscheme improve:/)) found.add("report.md");
  if (marked("pending.json", /"markscheme\.improve-pending\//)) found.add("pending.json");
  if (marked("report.json", /"markscheme\.improve\//)) {
    // The candidates and the patch have no mark of their own: they are taken with the report they came with.
    for (const name of readdirSync(folder)) if (/^(report\.json|candidate(-round-\d+)?\.md|candidate\.patch)$/.test(name)) found.add(name);
  }
  return found;
}

/**
 * Copies the target into `dest`. Links, large files, secret-named files, dependency folders and `exclude` (such as
 * the folder the evals are written to) and any folder holding a heldout.yml are left out.
 */
/**
 * What to leave out of a copy for a folder of generated files. A folder that is the target's own, or holds it, is
 * not left out whole, or the agents would not see the target: only the files markscheme writes there are.
 */
export function hidden(dir: string, target: string, names: readonly string[]): string[] {
  const d = real(dir);
  const t = real(target);
  return t === d || t.startsWith(d + sep) ? names.map((n) => join(d, n)) : [d];
}

export function copyTarget(target: Target, dest: string, exclude: readonly string[] = []): void {
  if (target.kind === "file") {
    copyFileSync(target.path, join(dest, basename(target.path)));
    return;
  }
  const hidden = exclude.map(real);
  const root = real(target.path);
  const reports = reportsIn(root);
  let files = 0;
  let bytes = 0;
  const walk = (from: string, to: string): void => {
    // A folder of generated evals is never copied: an agent given it would see the held-out cases.
    // Nor a report from improve, which describes held-out results.
    if (from !== root && (isFile(join(from, "heldout.yml")) || isFile(join(from, "candidate.patch")))) return;
    for (const name of readdirSync(from).sort()) {
      const source = join(from, name);
      // Beside a held-out file, everything markscheme wrote there stays out too.
      if (GENERATED.has(name) && isFile(join(from, "heldout.yml"))) continue;
      if (from === root && reports.has(name)) continue;
      // Backups that improve made are not part of the target.
      if (/\.bak-\d{4}-\d\d-\d\dT/.test(name)) continue;
      if (name === "heldout.yml" || hidden.some((h) => source === h || source.startsWith(h + sep))) continue;
      const stat = lstatSync(source);
      if (stat.isDirectory()) {
        if (!SKIP_DIRS.has(name)) walk(source, join(to, name));
      } else if (stat.isFile() && stat.size <= MAX_FILE_BYTES && !SECRET_FILE.test(name)) {
        if (files >= MAX_FILES || bytes + stat.size > MAX_TOTAL_BYTES) continue;
        files++;
        bytes += stat.size;
        mkdirSync(to, { recursive: true });
        copyFileSync(source, join(to, name));
      }
    }
  };
  walk(root, dest);
}

/** Replaces the instruction files in a copy, for a broken variant of the target. */
export function overwriteInstructions(target: Target, copy: string, text: string): void {
  target.instructionFiles.forEach((file, i) => {
    const path = join(copy, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, i === 0 ? text : "");
  });
}
