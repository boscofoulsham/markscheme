// Reading and writing labels.jsonl. Labels are untrusted files: every line is validated, and writes are atomic.

import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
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
  critique: z.string().optional(),
  notes: z.string().optional(),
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

/** Rewrites the whole file: writes a temporary file beside it, then renames it over the original. */
export async function writeLabels(path: string, records: readonly LabelRecord[]): Promise<void> {
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const body = records.map((r) => JSON.stringify(r)).join("\n");
  await writeFile(tmp, body === "" ? "" : `${body}\n`, "utf8");
  await rename(tmp, path);
}
