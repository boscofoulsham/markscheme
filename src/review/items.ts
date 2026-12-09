// Turns results.json, labels.jsonl or traces into the items the review page steps through.

import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { z } from "zod";
import { UsageError } from "../errors.ts";
import type { LabelRecord, Trace, TraceSpan } from "../types.ts";
import { loadTraces } from "../traces/index.ts";
import { canonicalJson, nestedTooDeep } from "../traces/json.ts";
import { LABEL_SCHEMA, parseLabels } from "./labels.ts";

export interface ReviewStep {
  title: string;
  detail?: string;
}

export interface ReviewItem {
  id: string;
  input?: string;
  output: string;
  /** One line per failed or errored check. */
  checks: string[];
  /** Trace spans as a readable list. */
  steps: ReviewStep[];
  source: NonNullable<LabelRecord["source"]>;
}

export interface LoadedItems {
  kind: "results" | "labels" | "traces";
  items: ReviewItem[];
  /** Warnings to show the user, such as unreadable trace files. */
  warnings: string[];
  /** The labels file to use when --labels is not given: the file itself for labels, otherwise null. */
  ownLabelsPath: string | null;
}

/** Longest output kept per item, so one huge answer cannot make the page unusable. */
export const MAX_FIELD_CHARS = 200_000;
const MAX_ARGS_CHARS = 2_000;

const checkSchema = z.looseObject({ id: z.string(), kind: z.string(), status: z.string(), message: z.string() });
const attemptSchema = z.looseObject({ attempt: z.number(), output: z.string() });
const resultsSchema = z.looseObject({
  schema: z.literal("markscheme.run/v1"),
  cases: z.array(
    z.looseObject({
      caseId: z.string(),
      output: z.string(),
      input: z.string().optional(),
      checks: z.array(checkSchema),
      attempts: z.array(attemptSchema).optional(),
    }),
  ),
});

function cap(text: string): string {
  return text.length > MAX_FIELD_CHARS ? `${text.slice(0, MAX_FIELD_CHARS)}\n[truncated: ${text.length - MAX_FIELD_CHARS} more characters]` : text;
}

function failedLines(checks: ReadonlyArray<z.infer<typeof checkSchema>>): string[] {
  return checks.filter((c) => c.status === "fail" || c.status === "error").map((c) => `${c.kind} (${c.status}): ${c.message}`);
}

/** One item per case, or one per attempt when the case has attempts. */
export function itemsFromResults(value: unknown, file: string): ReviewItem[] {
  const parsed = resultsSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new UsageError(`${file}: not a markscheme results file (${issue?.path.join(".") || "(root)"}: ${issue?.message ?? "invalid"})`);
  }
  const items: ReviewItem[] = [];
  for (const c of parsed.data.cases) {
    const base = c.input === undefined ? {} : { input: c.input };
    if (c.attempts && c.attempts.length > 0) {
      for (const a of c.attempts) {
        const mine = c.checks.filter((k) => k.id.endsWith(`@${a.attempt}`));
        items.push({
          id: `case:${c.caseId}@${a.attempt}`,
          ...base,
          output: cap(a.output),
          checks: failedLines(mine),
          steps: [],
          source: { kind: "results", file, caseId: c.caseId, attempt: a.attempt },
        });
      }
    } else {
      items.push({ id: `case:${c.caseId}`, ...base, output: cap(c.output), checks: failedLines(c.checks), steps: [], source: { kind: "results", file, caseId: c.caseId } });
    }
  }
  return items;
}

export function itemsFromLabels(records: readonly LabelRecord[], file: string): ReviewItem[] {
  return records.map((r) => ({
    id: r.id,
    ...(r.input === undefined ? {} : { input: r.input }),
    output: r.output,
    checks: [],
    steps: [],
    source: r.source ?? { kind: "manual", file },
  }));
}

function describeSpan(span: TraceSpan): ReviewStep {
  if (span.kind === "llm") {
    const tokens = span.inputTokens !== undefined || span.outputTokens !== undefined ? ` (${span.inputTokens ?? "?"} tokens in, ${span.outputTokens ?? "?"} out)` : "";
    return { title: `LLM call: ${span.model ?? span.name}${tokens}`, ...(span.error ? { detail: `Error: ${span.error}` } : {}) };
  }
  if (span.kind === "tool") {
    const lines: string[] = [];
    if (span.tool?.args !== undefined) {
      // canonicalJson is depth-capped, so hostile, deeply nested arguments cannot overflow the stack.
      const args = typeof span.tool.args === "string" ? span.tool.args : nestedTooDeep(span.tool.args) ? canonicalJson(span.tool.args) : JSON.stringify(span.tool.args);
      lines.push(`Arguments: ${args.length > MAX_ARGS_CHARS ? `${args.slice(0, MAX_ARGS_CHARS)}[truncated]` : args}`);
    }
    if (span.tool?.result !== undefined) lines.push(`Result: ${span.tool.result}`);
    if (span.error) lines.push(`Error: ${span.error}`);
    return { title: `Tool call: ${span.tool?.name ?? span.name}`, ...(lines.length > 0 ? { detail: lines.join("\n") } : {}) };
  }
  return { title: `${span.kind}: ${span.name}`, ...(span.error ? { detail: `Error: ${span.error}` } : {}) };
}

export function itemsFromTraces(traces: readonly Trace[]): ReviewItem[] {
  return traces.map((trace) => {
    const steps = trace.spans.map(describeSpan);
    const output = steps.map((s, i) => `${i + 1}. ${s.title}${s.detail ? `\n${s.detail}` : ""}`).join("\n");
    return {
      id: trace.id,
      output: cap(output),
      checks: [],
      steps,
      source: { kind: "traces", ...(trace.file ? { file: trace.file } : {}) },
    };
  });
}

function detectLabels(text: string): boolean {
  const first = text.split(/\r?\n/).find((l) => l.trim() !== "");
  if (first === undefined) return false;
  try {
    const value: unknown = JSON.parse(first);
    return typeof value === "object" && value !== null && (value as { schema?: unknown }).schema === LABEL_SCHEMA;
  } catch {
    return false;
  }
}

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Detects the format of `path` (relative to cwd): results.json, labels.jsonl, or traces (file or directory). */
export async function loadItems(path: string, cwd: string): Promise<LoadedItems> {
  const full = resolve(cwd, path);
  let info;
  try {
    info = await stat(full);
  } catch {
    throw new UsageError(`not found: ${path}`);
  }
  if (!info.isDirectory()) {
    const text = await readFile(full, "utf8");
    const whole = parseJsonOrNull(text);
    if (typeof whole === "object" && whole !== null && (whole as { schema?: unknown }).schema === "markscheme.run/v1") {
      return { kind: "results", items: itemsFromResults(whole, path), warnings: [], ownLabelsPath: null };
    }
    if (detectLabels(text)) {
      return { kind: "labels", items: itemsFromLabels(parseLabels(text, path), path), warnings: [], ownLabelsPath: full };
    }
  }
  const loaded = await loadTraces([path], cwd);
  if (loaded.traces.length === 0) {
    const why = loaded.errors.length > 0 ? ` (${loaded.errors[0]})` : "";
    const where = info.isDirectory() ? ". A folder gives only the trace files directly in it and in its subagents folders, so point at the folder that holds them" : "";
    throw new UsageError(`no items found in ${basename(full)}: it is not a results file, a labels file or readable traces${why}${where}`);
  }
  return { kind: "traces", items: itemsFromTraces(loaded.traces), warnings: loaded.errors, ownLabelsPath: null };
}
