// The synth review file: candidate cases in markscheme case format under a `candidates:` key, so it can never be
// read as a suite or a cases_file by mistake. Generated text goes through the YAML serialiser and never into
// comments; every comment is fixed text from this module.

import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Document, isMap, isSeq, parse } from "yaml";
import { MAX_INPUT_CHARS } from "./generate.ts";

export const DEFAULT_REVIEW_FILE = "synth-review.yml";
export const REVIEW_SCHEMA = "markscheme.synth/v1";

export type CandidateNote = "skipped" | "failed" | "truncated";

export interface ReviewCandidate {
  id: string;
  input: string;
  vars: Record<string, string>;
  note?: CandidateNote;
}

export interface ReviewRemoval {
  id: string;
  input: string;
  vars: Record<string, string>;
  similarTo: string;
  similarity: number;
  reason: string;
}

export interface ReviewFile {
  dimensionsFile: string;
  seed: number;
  sampling: string;
  judge: string;
  generation: string;
  dedupeThreshold: number;
  candidates: ReviewCandidate[];
  removed: ReviewRemoval[];
  failures: Array<{ id: string; reason: string }>;
}

const HEADER = [
  " Candidate inputs from markscheme synth. This is a review file, not a suite.",
  " Read every candidate before you use it: the inputs are model output and can be wrong.",
  " Keep the realistic ones, edit or delete the rest, add checks under assert,",
  " then copy them under cases: in your markscheme.yml.",
].join("\n");

const NOTES: Readonly<Record<CandidateNote, string>> = {
  skipped: " generation skipped: no judge. Write this input by hand.",
  failed: " generation failed (see failures at the end). Write this input by hand.",
  truncated: ` the generated input was cut to ${MAX_INPUT_CHARS} characters`,
};

const round = (x: number): number => Math.round(x * 1000) / 1000;

/** Renders the review file. Candidates keep the case keys (id, input, vars, assert) and nothing else. */
export function renderReviewFile(data: ReviewFile): string {
  const doc = new Document({
    schema: REVIEW_SCHEMA,
    status: "needs review",
    dimensions_file: data.dimensionsFile,
    seed: data.seed,
    sampling: data.sampling,
    judge: data.judge,
    generation: data.generation,
    dedupe: { threshold: data.dedupeThreshold, removed: data.removed.length },
    candidates: data.candidates.map((c) => ({ id: c.id, input: c.input, vars: c.vars, assert: [] })),
    ...(data.removed.length > 0
      ? {
          removed: data.removed.map((r) => ({ id: r.id, similar_to: r.similarTo, similarity: round(r.similarity), reason: r.reason, vars: r.vars, input: r.input })),
        }
      : {}),
    ...(data.failures.length > 0 ? { failures: data.failures } : {}),
  });
  doc.commentBefore = HEADER;
  const seq = doc.get("candidates", true);
  if (isSeq(seq)) {
    data.candidates.forEach((c, i) => {
      const node = seq.items[i];
      if (c.note !== undefined && isMap(node)) node.commentBefore = NOTES[c.note];
    });
  }
  return doc.toString({ lineWidth: 0 });
}

const SUITE_FILE = /^markscheme\.ya?ml$/i;
const SUITE_REFUSAL = "synth never writes into a markscheme.yml. Choose another --out file and copy the candidates across after review.";

function alreadyExists(path: string): string {
  return `${path} already exists. Use --force to replace it, or choose another --out.`;
}

/**
 * Why synth must not write to `path`, or undefined when it may. Suite file names are refused in any case. Without
 * `force` the target must not exist. With `force` an existing target must be a plain file, not a link, whose real
 * name is not a suite file. `protectedPaths` (absolute) are refused too, so the dimensions file is never replaced.
 */
export async function reviewTargetProblem(path: string, force: boolean, protectedPaths: readonly string[] = []): Promise<string | undefined> {
  if (SUITE_FILE.test(basename(path))) return SUITE_REFUSAL;
  const real = await realpath(path).catch(() => path);
  const protectedReal = await Promise.all(protectedPaths.map((p) => realpath(p).catch(() => p)));
  if (protectedReal.includes(real)) return `${path} is an input of this command. Choose another --out file.`;
  const info = await lstat(path).catch(() => null);
  if (info === null) return undefined;
  // Checked here so no generation call is spent; the write itself uses "wx", which also refuses a late arrival.
  if (!force) return alreadyExists(path);
  if (info.isSymbolicLink()) return `${path} is a symbolic link. synth will not overwrite a link, even with --force.`;
  if (!info.isFile()) return `${path} is not a regular file.`;
  if (SUITE_FILE.test(basename(real))) return SUITE_REFUSAL;
  return looksLikeSuite(path, info.size);
}

/** The largest existing file that --force will read to check what it is about to replace. */
const MAX_CHECKED_BYTES = 8 * 1024 * 1024;

/** A map with an `id` and an `input` or `assert` key: the shape of one test case. */
function isCaseLike(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return "id" in value && ("input" in value || "assert" in value);
}

/** The first line of a JSONL text that parses as JSON, or undefined. */
function firstJsonLine(text: string): unknown {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      return JSON.parse(line);
    } catch {
      continue;
    }
  }
  return undefined;
}

function casesRefusal(path: string): string {
  return `${path} looks like a file of test cases. synth will not replace it, even with --force. Choose another --out.`;
}

/**
 * A refusal when `path` holds a markscheme suite (a top-level `cases:` key), a YAML list of cases, or a .jsonl file
 * of cases, and is not a synth review file. A file that cannot be read or parsed is not refused.
 */
async function looksLikeSuite(path: string, size: number): Promise<string | undefined> {
  if (size > MAX_CHECKED_BYTES) return `${path} is too large to check before replacing it. Choose another --out.`;
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return undefined;
  }
  if (/\.jsonl$/i.test(path)) return isCaseLike(firstJsonLine(text)) ? casesRefusal(path) : undefined;
  let data: unknown;
  try {
    data = parse(text);
  } catch {
    return undefined;
  }
  if (Array.isArray(data)) return data.some(isCaseLike) ? casesRefusal(path) : undefined;
  if (typeof data !== "object" || data === null || !("cases" in data)) return undefined;
  return (data as { schema?: unknown }).schema === REVIEW_SCHEMA
    ? undefined
    : `${path} looks like a markscheme suite (it has a top-level cases: key). synth will not replace it, even with --force. Choose another --out.`;
}

/** Creates the folder that will hold `path`, so a missing folder is found before any generation call is spent. */
export async function ensureReviewFolder(path: string): Promise<string | undefined> {
  const folder = dirname(path);
  try {
    await mkdir(folder, { recursive: true });
    return undefined;
  } catch (err) {
    return `cannot create the folder ${folder} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`;
  }
}

/** Writes a new file beside `path`, then renames it over `path`, so an existing file is replaced, never followed. */
async function writeReplacing(path: string, text: string): Promise<void> {
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  await writeFile(tmp, text, { encoding: "utf8", flag: "wx", mode: 0o644 });
  try {
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

export type WriteOutcome = { ok: true } | { ok: false; reason: string };

/** Writes the review file: a new file only, or with `force` a replacement of a plain file. */
export async function writeReviewFile(path: string, text: string, force: boolean): Promise<WriteOutcome> {
  try {
    if (force) await writeReplacing(path, text);
    else await writeFile(path, text, { encoding: "utf8", flag: "wx" });
    return { ok: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return { ok: false, reason: alreadyExists(path) };
    return { ok: false, reason: `cannot write ${path} (${code ?? (err as Error).message})` };
  }
}
