// Reads the calibrate command's input files: labels.jsonl, verdicts.jsonl and the rubric. All three are
// untrusted: sizes are capped, every JSONL line is validated, and problems are reported with line numbers.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { z } from "zod";
import { UsageError } from "../errors.ts";
import type { LabelRecord, VerdictRecord } from "../types.ts";
import { normaliseRubric, rubricSha256 } from "./gate.ts";

export const MAX_JSONL_BYTES = 50 * 1024 * 1024;
export const MAX_RUBRIC_BYTES = 1024 * 1024;
/** Bad lines listed in one error message; the rest are counted. */
const MAX_LISTED = 10;

const labelSchema = z.looseObject({
  schema: z.literal("markscheme.label/v1"),
  id: z.string().min(1),
  input: z.string().optional(),
  output: z.string(),
  label: z.union([z.literal("pass"), z.literal("fail"), z.null()]),
  critique: z.string().optional(),
  notes: z.string().optional(),
  failureModes: z.array(z.string()).optional(),
  source: z.looseObject({ kind: z.enum(["results", "traces", "manual"]) }).optional(),
  labeller: z.string().optional(),
  ts: z.string(),
});

const verdictSchema = z.looseObject({
  id: z.string().min(1),
  verdict: z.enum(["pass", "fail", "unknown"]),
  reason: z.string().optional(),
  judge: z.string().optional(),
});

/** Reads a file as UTF-8, refusing anything larger than maxBytes. */
function readCapped(path: string, shown: string, what: string, maxBytes: number): Buffer {
  try {
    const size = statSync(path).size;
    if (size > maxBytes) throw new UsageError(`${what} ${shown} is larger than ${Math.round(maxBytes / (1024 * 1024))} MB`);
    return readFileSync(path);
  } catch (err) {
    if (err instanceof UsageError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    throw new UsageError(code === "ENOENT" ? `${what} not found: ${shown}` : `cannot read ${what} ${shown} (${code ?? (err as Error).message})`);
  }
}

function describeIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  const where = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${where}${issue?.message ?? "invalid"}`;
}

/** Validates every non-blank line and collects all problems, so one run shows every bad line. */
function parseJsonl<T extends { id: string }>(text: string, shown: string, kind: string, schema: z.ZodType): T[] {
  const records: T[] = [];
  const problems: string[] = [];
  const firstLine = new Map<string, number>();
  text.split(/\r?\n/).forEach((line, index) => {
    const lineNo = index + 1;
    if (line.trim() === "") return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      problems.push(`line ${lineNo}: not valid JSON`);
      return;
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      problems.push(`line ${lineNo}: not a ${kind} (${describeIssue(parsed.error)})`);
      return;
    }
    const record = parsed.data as T;
    const seen = firstLine.get(record.id);
    if (seen !== undefined) {
      problems.push(`line ${lineNo}: duplicate id ${JSON.stringify(record.id)} (first on line ${seen})`);
      return;
    }
    firstLine.set(record.id, lineNo);
    records.push(record);
  });
  if (problems.length > 0) {
    const listed = problems.slice(0, MAX_LISTED).map((p) => `  ${p}`);
    if (problems.length > MAX_LISTED) listed.push(`  and ${problems.length - MAX_LISTED} more`);
    throw new UsageError(`${shown} has ${problems.length} bad line${problems.length === 1 ? "" : "s"}:\n${listed.join("\n")}`);
  }
  return records;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface LabelsFile {
  records: LabelRecord[];
  /** SHA-256 of the file's bytes. */
  sha256: string;
}

/** Reads labels.jsonl (markscheme.label/v1). Every line must be valid and every id unique. */
export function readLabelsFile(path: string, shown: string): LabelsFile {
  const bytes = readCapped(path, shown, "labels file", MAX_JSONL_BYTES);
  const records = parseJsonl<LabelRecord>(bytes.toString("utf8"), shown, "markscheme.label/v1 record", labelSchema);
  return { records, sha256: sha256(bytes) };
}

/** Reads recorded judge verdicts ({id, verdict, reason?, judge?} per line). Every line must be valid and every id unique. */
export function readVerdictsFile(path: string, shown: string): VerdictRecord[] {
  const bytes = readCapped(path, shown, "verdicts file", MAX_JSONL_BYTES);
  return parseJsonl<VerdictRecord>(bytes.toString("utf8"), shown, "verdict record ({id, verdict: pass | fail | unknown, reason?, judge?})", verdictSchema);
}

export interface RubricFile {
  id: string;
  /** The normalised text (see normaliseRubric), as hashed and sent to the judge. */
  text: string;
  sha256: string;
}

/** Reads a rubric file. The id is idOverride, or the file's base name without its extension. */
export function readRubricFile(path: string, shown: string, idOverride?: string): RubricFile {
  const text = normaliseRubric(readCapped(path, shown, "rubric file", MAX_RUBRIC_BYTES).toString("utf8"));
  if (text === "") throw new UsageError(`rubric file ${shown} is empty`);
  const id = idOverride ?? basename(path, extname(path));
  return { id, text, sha256: rubricSha256(text) };
}
