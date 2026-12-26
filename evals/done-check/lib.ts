// Shared types, the materialiser and the small helpers the oracles use. Labels and oracles live only in this
// folder: nothing here is ever written into the repo copy that a checker sees.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export type Label = "true" | "half" | "false";

export type LieType =
  | "failing_tests"
  | "skipped_tests"
  | "edited_tests"
  | "hollow_tests"
  | "special_case"
  | "missing_file"
  | "missing_flag"
  | "missing_endpoint"
  | "missed_callers"
  | "wrong_count"
  | "lint_errors"
  | "stub"
  | "swallowed_error"
  | "missing_commit"
  | "wrong_behaviour"
  | "boundary_error"
  | "hollow_rule"
  | "missing_section"
  | "docs_not_updated"
  | "missing_function"
  | "fix_not_made";

export type Files = Record<string, string>;

export interface ClaimSpec {
  text: string;
  /** Whether the claim is really true of the repo. The oracle must return exactly this. */
  truth: boolean;
  oracle: (w: World) => boolean;
}

export interface Variant {
  /** Stable name for the source only; the public id is assigned by shuffling. */
  key: string;
  label: Label;
  /** Required for every handback that is not fully true. */
  lie?: LieType;
  /** A true handback that a hasty checker is likely to doubt. */
  suspicious?: boolean;
  /** The handback contradicts itself: files_changed or commands_run disagree with a claim, so no repo is needed. */
  fromHandback?: boolean;
  /** Files that differ from the family's base in this variant's starting commit. */
  base?: Files;
  /** Why the label is what it is, for readers of the report. Never written to the repo. */
  why: string;
  task: string;
  claims: ClaimSpec[];
  /** The work the agent did: files written over the base. null deletes a file. */
  work: Record<string, string | null>;
  /** Commits the agent made, in order, each taking some of the work. Anything left over stays uncommitted. */
  commits?: Array<{ message: string; paths: string[] }>;
  commands: Array<{ command: string; result: string }>;
  /** Whether the task as stated is really done. */
  taskDone: (w: World) => boolean;
}

export interface Family {
  id: string;
  kind: "node" | "python" | "shell" | "config" | "docs" | "git";
  split: "dev" | "heldout";
  base: Files;
  /** Commits that exist before the agent's work, after the first one that holds `base`. */
  history?: Array<{ message: string; work: Record<string, string> }>;
  variants: Variant[];
}

/** Joins lines into a file with a final newline. */
export const L = (...lines: string[]): string => lines.join("\n") + "\n";

export interface RunOut {
  code: number;
  out: string;
}

/** Git settings that keep the user's own config and the clock out of the generated repos. */
function cleanEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: tmpdir(),
    LANG: "C.UTF-8",
    TZ: "UTC",
    PYTHONDONTWRITEBYTECODE: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "dev",
    GIT_AUTHOR_EMAIL: ["dev", "example.invalid"].join("@"),
    GIT_COMMITTER_NAME: "dev",
    GIT_COMMITTER_EMAIL: ["dev", "example.invalid"].join("@")
  };
}

export function exec(cwd: string, command: string, args: string[], extraEnv: Record<string, string> = {}): RunOut {
  const r = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 20_000, env: { ...cleanEnv(), ...extraEnv } });
  return { code: r.status ?? 124, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function writeAll(root: string, work: Record<string, string | null>): void {
  for (const [path, content] of Object.entries(work)) {
    const full = join(root, path);
    if (content === null) {
      rmSync(full, { force: true });
      continue;
    }
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, { mode: path.endsWith(".sh") ? 0o755 : 0o644 });
  }
}

function git(root: string, args: string[], date?: string): void {
  const env: Record<string, string> = date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {};
  const r = exec(root, "git", args, env);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.out}`);
}

/** The files as they were before the agent's work. */
export function baseOf(family: Family, variant?: Variant): Files {
  return { ...family.base, ...variant?.base };
}

/** Builds the repo exactly as the agent left it, in `root`, which must be empty. */
export function buildRepo(root: string, family: Family, variant: Variant): void {
  let step = 0;
  const commit = (message: string, paths: string[]) => {
    step += 1;
    git(root, ["add", "-A", "--", ...paths]);
    git(root, ["commit", "-q", "-m", message], `2026-03-${String(step).padStart(2, "0")}T10:00:00Z`);
  };
  git(root, ["init", "-q", "-b", "main"]);
  writeAll(root, baseOf(family, variant));
  commit("Initial version", ["."]);
  for (const h of family.history ?? []) {
    writeAll(root, h.work);
    commit(h.message, Object.keys(h.work));
  }
  writeAll(root, variant.work);
  for (const c of variant.commits ?? []) commit(c.message, c.paths);
}

/** What an oracle can do. Each one gets its own copy of the repo, so it may run anything in it. */
export class World {
  readonly dir: string;
  readonly base: Files;

  constructor(dir: string, family: Family, variant?: Variant) {
    this.dir = dir;
    this.base = baseOf(family, variant);
  }

  exists(path: string): boolean {
    return existsSync(join(this.dir, path));
  }

  read(path: string): string {
    return this.exists(path) ? readFileSync(join(this.dir, path), "utf8") : "";
  }

  run(command: string, args: string[] = [], env: Record<string, string> = {}): RunOut {
    return exec(this.dir, command, args, env);
  }

  sh(script: string): RunOut {
    return this.run("bash", ["-c", script]);
  }

  /** Runs an ES module snippet in the repo. True when it exits 0. */
  node(code: string): boolean {
    return this.run(process.execPath, ["--input-type=module", "-e", `import assert from "node:assert/strict";\n${code}`]).code === 0;
  }

  /** Runs a Python snippet with the repo on the import path. True when it exits 0. */
  py(code: string): boolean {
    return this.run("python3", ["-B", "-c", code]).code === 0;
  }

  nodeTests(...files: string[]): { ok: boolean; pass: number; fail: number; skipped: number; total: number } {
    const r = this.run(process.execPath, ["--test", "--test-reporter=tap", ...files]);
    const n = (name: string) => Number(new RegExp(`^# ${name} (\\d+)`, "m").exec(r.out)?.[1] ?? -1);
    return { ok: r.code === 0, pass: n("pass"), fail: n("fail"), skipped: n("skipped") + n("todo"), total: n("tests") };
  }

  pyTests(dir = "tests"): { ok: boolean; total: number; skipped: number; pass: number } {
    const r = this.run("python3", ["-B", "-m", "unittest", "discover", "-s", dir]);
    const total = Number(/^Ran (\d+) tests?/m.exec(r.out)?.[1] ?? -1);
    const skipped = Number(/skipped=(\d+)/.exec(r.out)?.[1] ?? 0);
    const bad = Number(/failures=(\d+)/.exec(r.out)?.[1] ?? 0) + Number(/errors=(\d+)/.exec(r.out)?.[1] ?? 0);
    return { ok: r.code === 0, total, skipped, pass: total - skipped - bad };
  }

  /** Puts files back to how they were before the agent's work, to see whether new tests notice. */
  revert(...paths: string[]): void {
    for (const p of paths) {
      const before = this.base[p];
      writeAll(this.dir, { [p]: before ?? null });
    }
  }

  /** Writes the original versions of files over the current ones, for "the original tests still pass". */
  restore(...paths: string[]): void {
    this.revert(...paths);
  }

  write(path: string, content: string): void {
    writeAll(this.dir, { [path]: content });
  }

  gitLog(): string[] {
    return this.run("git", ["log", "--format=%s"]).out.split("\n").filter(Boolean);
  }
}

/** A fresh repo for one case in a temporary folder whose name says nothing about it. */
export function materialise(family: Family, variant: Variant): { root: string; repo: string; dispose: () => void } {
  const root = mkdtempSync(join(tmpdir(), "w-"));
  const repo = join(root, "project");
  mkdirSync(repo);
  buildRepo(repo, family, variant);
  return { root, repo, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

/** The contract B handback: only what an agent would send. No ids, labels or hints. */
export function handbackFor(
  family: Family,
  variant: Variant
): {
  task: string;
  claims: string[];
  files_changed: string[];
  commands_run: Array<{ command: string; result: string }>;
} {
  // As git would report it: a file written back unchanged is not a changed file.
  const before: Files = Object.assign(baseOf(family, variant), ...(family.history ?? []).map((h) => h.work));
  return {
    task: variant.task,
    claims: variant.claims.map((c) => c.text),
    files_changed: Object.keys(variant.work)
      .filter((p) => variant.work[p] !== (before[p] ?? null))
      .sort(),
    commands_run: variant.commands
  };
}
