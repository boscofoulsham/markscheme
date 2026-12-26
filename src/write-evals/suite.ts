// Writing and splitting the generated suites.

import { randomBytes } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { stringify } from "yaml";
import { seededRng } from "../stats/index.ts";
import type { Case } from "./cases.ts";
import { CASE_KINDS } from "./cases.ts";

export const DEV_FILE = "dev.yml";
export const HELDOUT_FILE = "heldout.yml";
export const FLAGGED_FILE = "flagged.yml";
export const MANIFEST_FILE = "manifest.json";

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

/** Splits by seed, keeping each kind of case in both halves in proportion. */
export function splitCases(cases: readonly Case[], holdout: number, seed: number): { dev: Case[]; heldout: Case[] } {
  const rng = seededRng(seed);
  const ordered = CASE_KINDS.flatMap((kind) => {
    const mine = cases.filter((c) => c.kind === kind);
    for (let i = mine.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [mine[i], mine[j]] = [mine[j]!, mine[i]!];
    }
    return mine;
  });
  const dev: Case[] = [];
  const heldout: Case[] = [];
  // A case is held out each time the running share crosses a whole number.
  ordered.forEach((c, i) => (Math.floor((i + 1) * holdout + 0.5) > Math.floor(i * holdout + 0.5) ? heldout : dev).push(c));
  return { dev, heldout };
}
