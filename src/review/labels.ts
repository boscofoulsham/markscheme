// Reading and writing labels.jsonl. Labels are untrusted files: every line is validated, and writes are atomic.

import { randomBytes } from "node:crypto";
import { chmod, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { z } from "zod";
import { UsageError } from "../errors.ts";
import type { LabelRecord } from "../types.ts";

export const LABEL_SCHEMA = "markscheme.label/v1";

const labelRecordSchema = z.looseObject({
  schema: z.literal(LABEL_SCHEMA),
  id: z.string().min(1),
  input: z.string().optional(),
  output: z.string(),
  label: z.union([z.literal("pass"), z.literal("fail"), z.null()]),
  // null is accepted for the optional text fields and read as left out, as hand-written files often hold it.
  critique: z.string().nullish().transform((v) => v ?? undefined),
  notes: z.string().nullish().transform((v) => v ?? undefined),
  failureModes: z.array(z.string()).optional(),
  source: z
    .looseObject({
      kind: z.enum(["results", "traces", "manual"]),
      file: z.string().optional(),
      caseId: z.string().optional(),
      attempt: z.number().optional(),
    })
    .optional(),
  labeller: z.string().optional(),
  ts: z.string(),
});

/** Parses labels.jsonl text. One record per id: a later line replaces an earlier one in the earlier position. */
export function parseLabels(text: string, source: string): LabelRecord[] {
  const byId = new Map<string, LabelRecord>();
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === "") return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new UsageError(`${source}:${index + 1}: not valid JSON`);
    }
    const parsed = labelRecordSchema.safeParse(value);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new UsageError(`${source}:${index + 1}: not a markscheme.label/v1 record (${issue?.path.join(".") || "(root)"}: ${issue?.message ?? "invalid"})`);
    }
    byId.set(parsed.data.id, parsed.data as LabelRecord);
  });
  return [...byId.values()];
}

/** Reads a labels file. A missing file is an empty list unless mustExist is set. */
export async function readLabels(path: string, mustExist: boolean): Promise<LabelRecord[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !mustExist) return [];
    throw new UsageError(code === "ENOENT" ? `labels file not found: ${path}` : `cannot read ${path} (${code ?? (err as Error).message})`);
  }
  return parseLabels(text, path);
}

/** Mode for a labels file that does not exist yet: labels hold agent inputs and outputs, so only the owner reads them. */
export const NEW_LABELS_MODE = 0o600;

/** Permission bits of an existing file, or the default for a new one. */
async function modeFor(path: string): Promise<number> {
  try {
    return (await stat(path)).mode & 0o777;
  } catch {
    return NEW_LABELS_MODE;
  }
}

/**
 * Rewrites the whole file: writes a new temporary file beside it (never an existing one), then renames it over
 * the original. The file keeps its permissions (0600 when new), and the temporary file is removed if anything fails.
 */
export async function writeLabels(path: string, records: readonly LabelRecord[]): Promise<void> {
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const body = records.map((r) => JSON.stringify(r)).join("\n");
  const mode = await modeFor(path);
  try {
    // "wx" fails if the name is taken, so a file planted at the temporary name is never written to.
    await writeFile(tmp, body === "" ? "" : `${body}\n`, { encoding: "utf8", flag: "wx", mode });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") await rm(tmp, { force: true });
    throw err;
  }
  try {
    // writeFile's mode is filtered by the umask; set it exactly so a rewrite never widens or narrows access.
    await chmod(tmp, mode);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}
