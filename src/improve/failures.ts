// What the proposer is allowed to learn from: dev failures, and the user's own labelled failures that have
// nothing to do with a held-out case.

import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { privacyMasker } from "../assertions/memory.ts";
import { UsageError } from "../errors.ts";
import { parseLabels } from "../review/labels.ts";
import { redactTyped } from "../secrets.ts";

const MAX_BYTES = 20 * 1024 * 1024;
export const MAX_FAILURES = 20;
const CLIP = 1500;

export interface Failure {
  id: string;
  input: string;
  output: string;
  why: string;
}

const clip = (s: string): string => (s.length > CLIP ? `${s.slice(0, CLIP)} [cut]` : s);

const runSchema = z.object({
  schema: z.literal("markscheme.run/v1"),
  cases: z.array(
    z.object({
      caseId: z.string(),
      input: z.string().optional(),
      output: z.string().optional(),
      checks: z.array(z.object({ status: z.string() })),
    }),
  ),
});

/** Reads labels.jsonl (records labelled fail) or a results.json (cases with a failed check). */
export function readFailures(path: string): Failure[] {
  let text: string;
  try {
    if (statSync(path).size > MAX_BYTES) throw new UsageError(`failures file ${path} is larger than 20 MB`);
    text = readFileSync(path, "utf8");
  } catch (err) {
    if (err instanceof UsageError) throw err;
    throw new UsageError(`cannot read the failures file ${path}`);
  }
  let whole: unknown;
  try {
    whole = JSON.parse(text);
  } catch {
    whole = undefined;
  }
  const run = runSchema.safeParse(whole);
  if (run.success) {
    return run.data.cases.flatMap((c) => {
      const failed = c.checks.filter((k) => k.status === "fail" || k.status === "error");
      if (failed.length === 0) return [];
      // The check messages quote the checks, so none of them is carried: the case's plain note stands in.
      return [{ id: c.caseId, input: c.input ?? "", output: c.output ?? "", why: "" }];
    });
  }
  return parseLabels(text, path)
    .filter((r) => r.label === "fail")
    .map((r) => ({
      id: r.source?.caseId ?? r.id,
      input: r.input ?? "",
      output: r.output,
      why: [r.critique, r.notes, r.failureModes?.join(", ")].filter(Boolean).join("; "),
    }));
}

export const normalise = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export interface Guarded {
  id: string;
  input: string;
}

/** A held-out message this short ("Thanks") turns up in other text by chance, so only the same message counts. */
const MIN_QUOTED_WORDS = 3;

/** True when any of the text quotes a held-out input. */
export function mentions(text: string, heldout: readonly Guarded[]): boolean {
  const flat = ` ${normalise(text)} `;
  return heldout.some((h) => {
    const input = normalise(h.input);
    return input.split(" ").length >= MIN_QUOTED_WORDS && flat.includes(` ${input} `);
  });
}

const maskPersonal = privacyMasker([{ allow: ["@example.com", "@example.org", "@example.net"] }]);

/**
 * Drops every failure that is, or quotes, a held-out case. Secrets and personal data are then masked in the rest,
 * before they are clipped so that no cut can leave half of one. `masked` counts the failures that changed.
 */
export function withoutHeldout(failures: readonly Failure[], heldout: readonly Guarded[], secrets: readonly string[] = []): { usable: Failure[]; dropped: number; masked: number } {
  const ids = new Set(heldout.map((h) => h.id));
  const inputs = new Set(heldout.map((h) => normalise(h.input)));
  const usable = failures.filter((f) => !ids.has(f.id) && !inputs.has(normalise(f.input)) && !mentions(`${f.input}\n${f.output}\n${f.why}`, heldout));
  let masked = 0;
  const safe = usable.map((f) => {
    let changed = false;
    const mask = (text: string) => {
      const out = maskPersonal(redactTyped(text, secrets));
      changed ||= out !== text;
      return clip(out);
    };
    const done = { id: f.id, input: mask(f.input), output: mask(f.output), why: mask(f.why) };
    if (changed) masked++;
    return done;
  });
  return { usable: safe, dropped: failures.length - usable.length, masked };
}
