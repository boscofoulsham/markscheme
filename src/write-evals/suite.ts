// Writing and splitting the generated suites.

import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { UsageError } from "../errors.ts";
import { stringify } from "yaml";
import { seededRng } from "../stats/index.ts";
import type { Case } from "./cases.ts";
import { CASE_KINDS, MAX_CASES } from "./cases.ts";

export const DEV_FILE = "dev.yml";
export const HELDOUT_FILE = "heldout.yml";
export const FLAGGED_FILE = "flagged.yml";
export const MANIFEST_FILE = "manifest.json";
export const SIDECAR_FILE = "sidecar.json";
/** Every case the writer gave, saved before the trials so that a usage limit does not lose them. */
export const CASES_FILE = "cases.json";
export const CASES_SCHEMA = "markscheme.cases/v1";
export const SIDECAR_SCHEMA = "markscheme.evals-sidecar/v1";
export const MANIFEST_SCHEMA = "markscheme.evals/v1";
/** On a line of its own near the top of every suite markscheme writes. */
export const SUITE_MARKER = "Written by markscheme write-evals.";
export const EVAL_FILES = [DEV_FILE, "heldout.yml", "flagged.yml", SIDECAR_FILE, MANIFEST_FILE, CASES_FILE] as const;

export const HELDOUT_WARNING = "HELD-OUT CASES. Do not show this file to any agent or person who edits the target: an edit made with sight of it can no longer be judged by it.";

export function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { flag: "wx" });
  renameSync(tmp, path);
}

/** Quotes one argument for the shell that runs run.command. */
export const shellQuote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

export function renderSuite(name: string, command: string, cases: readonly Case[], header: string[]): string {
  const body = stringify(
    {
      version: 2,
      name,
      threshold: 0.8,
      run: { command, timeout_ms: 300_000 },
      cases: cases.map((c) => ({ id: c.id, input: c.input, vars: { kind: c.kind }, assert: c.assert })),
    },
    { lineWidth: 0 },
  );
  return `${header.map((h) => `# ${h}`).join("\n")}\n${body}`;
}

/** Splits by seed, keeping each group (weakness, guard) and each kind of case in both halves in proportion. */
export function splitCases(cases: readonly Case[], holdout: number, seed: number, groupOf: (c: Case) => string = () => ""): { dev: Case[]; heldout: Case[] } {
  const rng = seededRng(seed);
  const ordered = [...new Set(cases.map(groupOf))].sort().flatMap((group) =>
    CASE_KINDS.flatMap((kind) => {
      const mine = cases.filter((c) => c.kind === kind && groupOf(c) === group);
      for (let i = mine.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [mine[i], mine[j]] = [mine[j]!, mine[i]!];
      }
      return mine;
    }),
  );
  const dev: Case[] = [];
  const heldout: Case[] = [];
  // A case is held out each time the running share crosses a whole number.
  ordered.forEach((c, i) => (Math.floor((i + 1) * holdout + 0.5) > Math.floor(i * holdout + 0.5) ? heldout : dev).push(c));
  // Only a held-out refusal tests that the target still refuses: one when there is one, more than half of several.
  // Each takes the place of another case, one of its own group where there is one, so that the sizes stay.
  const wanted = Math.floor(cases.filter((c) => c.kind === "refuse").length / 2) + 1;
  while (heldout.filter((c) => c.kind === "refuse").length < wanted) {
    const at = dev.findIndex((c) => c.kind === "refuse");
    if (at < 0) break;
    const [moved] = dev.splice(at, 1) as [Case];
    const others = heldout.filter((c) => c.kind !== "refuse");
    const back = others.find((c) => groupOf(c) === groupOf(moved)) ?? others[0];
    if (back) dev.push(...heldout.splice(heldout.indexOf(back), 1));
    heldout.push(moved);
  }
  return { dev, heldout };
}

export interface CaseNotes {
  /** What a good answer must do. */
  must?: string;
  /** How a bad answer fails. */
  fails?: string;
}

const sidecarSchema = z.object({ schema: z.literal(SIDECAR_SCHEMA), cases: z.record(z.string(), z.object({ must: z.string().max(2000).optional(), fails: z.string().max(2000).optional() })) });

export function renderSidecar(cases: readonly Case[]): string {
  return `${JSON.stringify({ schema: SIDECAR_SCHEMA, note: HELDOUT_WARNING, cases: Object.fromEntries(cases.map((c) => [c.id, { must: c.must, fails: c.fails }])) }, null, 2)}\n`;
}

/** The plain notes beside a suite, by case id. Empty when there is no readable sidecar. */
export function readSidecar(path: string): Map<string, CaseNotes> {
  try {
    if (statSync(path).size > 2 * 1024 * 1024) return new Map();
    return new Map(Object.entries(sidecarSchema.parse(JSON.parse(readFileSync(path, "utf8"))).cases));
  } catch {
    return new Map();
  }
}

/** True when this is a plain file that carries markscheme's own mark. */
export function wroteIt(path: string, mark: (text: string) => boolean): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.size < 20 * 1024 * 1024 && mark(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
}

const exists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * Refuses before anything is spent. A file that would be written and already exists needs --force, and even then it
 * must be one markscheme wrote.
 */
export function checkOutFiles(out: string, names: readonly string[], ours: (name: string) => boolean, force: boolean): void {
  const there = names.filter((n) => exists(join(out, n)));
  if (there.length === 0) return;
  const foreign = there.filter((n) => !ours(n));
  if (foreign.length > 0) throw new UsageError(`${out} holds ${foreign.join(", ")}, which markscheme did not write; use another --out`);
  if (!force) throw new UsageError(`${out} already holds ${there.join(", ")}; use --force to overwrite, or another --out`);
}

export function oursInEvals(out: string): (name: string) => boolean {
  const json = (schema: string) => (text: string) => (JSON.parse(text) as { schema?: unknown }).schema === schema;
  const safe = (mark: (text: string) => boolean) => (text: string) => {
    try {
      return mark(text);
    } catch {
      return false;
    }
  };
  const marks: Record<string, (text: string) => boolean> = { [SIDECAR_FILE]: json(SIDECAR_SCHEMA), [MANIFEST_FILE]: json(MANIFEST_SCHEMA), [CASES_FILE]: json(CASES_SCHEMA) };
  return (name) => wroteIt(join(out, name), safe(marks[name] ?? ((text) => text.slice(0, 1000).includes(SUITE_MARKER))));
}

/** The --count likely to give `needed` failing held-out cases, when `failing` came from `asked`. Undefined: no telling. */
export function countFor(needed: number, failing: number, asked: number): number | undefined {
  return failing > 0 ? Math.ceil((needed * asked) / failing) : undefined;
}

export const countAdvice = (count: number | undefined): string =>
  count === undefined ? "use a larger --count" : count > MAX_CASES ? `it would take about ${count} cases, more than --count allows: add some by hand` : `use a larger --count, about ${count} at the rate seen here`;
