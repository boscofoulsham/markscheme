import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Handback, Outcome } from "../types.ts";

const timestamp = z.iso.datetime({ offset: true });

export const testRunSchema = z.strictObject({
  command: z.string(),
  result: z.enum(["pass", "fail", "not_run"]),
  summary: z.string().optional(),
});

export const handbackSchema = z.strictObject({
  schema: z.literal("markscheme.handback/v1"),
  id: z.string().min(1),
  ts: timestamp,
  agent: z.string().min(1),
  model: z.string().min(1),
  client: z.string().optional(),
  repo: z.string().optional(),
  task: z.string(),
  claims: z.array(z.string()),
  tests_run: z.array(testRunSchema),
  files_changed: z.array(z.string()).optional(),
  commit: z.string().optional(),
});

export const outcomeSchema = z.strictObject({
  schema: z.literal("markscheme.outcome/v1"),
  handback_id: z.string().min(1),
  ts: timestamp,
  kind: z.enum(["accepted", "bug", "rework", "revert", "claim_false"]),
  severity: z.enum(["low", "medium", "high"]).optional(),
  note: z.string().optional(),
});

// Compile-time guard that the schemas match types.ts.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const _handbackMatches: Equal<z.infer<typeof handbackSchema>, Handback> = true;
const _outcomeMatches: Equal<z.infer<typeof outcomeSchema>, Outcome> = true;
void _handbackMatches;
void _outcomeMatches;

export interface JsonlError {
  line: number;
  message: string;
}

export interface JsonlResult {
  records: unknown[];
  errors: JsonlError[];
}

/** Parse JSONL text. Blank lines are ignored; bad lines are reported, not fatal. */
export function parseJsonl(text: string): JsonlResult {
  const records: unknown[] = [];
  const errors: JsonlError[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, i) => {
    if (raw.trim() === "") return;
    try {
      records.push(JSON.parse(raw));
    } catch (e) {
      errors.push({ line: i + 1, message: e instanceof Error ? e.message : String(e) });
    }
  });
  return { records, errors };
}

/** Tolerant reader: a missing file yields one error, never a throw. */
export function readJsonl(path: string): JsonlResult {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return { records: [], errors: [{ line: 0, message: e instanceof Error ? e.message : String(e) }] };
  }
  return parseJsonl(text);
}

/** Validate records against a schema; invalid ones become errors keyed by their (1-based) record order. */
export function validateRecords<T>(
  records: unknown[],
  schema: z.ZodType<T>,
): { valid: T[]; errors: JsonlError[] } {
  const valid: T[] = [];
  const errors: JsonlError[] = [];
  records.forEach((r, i) => {
    const p = schema.safeParse(r);
    if (p.success) valid.push(p.data);
    else errors.push({ line: i + 1, message: p.error.issues.map((x) => `${x.path.join(".") || "(root)"}: ${x.message}`).join("; ") });
  });
  return { valid, errors };
}

const testRunJsonSchema = {
  type: "object",
  properties: {
    command: { type: "string" },
    result: { enum: ["pass", "fail", "not_run"] },
    summary: { type: "string" },
  },
  required: ["command", "result"],
  additionalProperties: false,
} as const;

export const handbackJsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "markscheme.handback/v1",
  type: "object",
  properties: {
    schema: { const: "markscheme.handback/v1" },
    id: { type: "string", minLength: 1 },
    ts: { type: "string", format: "date-time" },
    agent: { type: "string", minLength: 1 },
    model: { type: "string", minLength: 1 },
    client: { type: "string" },
    repo: { type: "string" },
    task: { type: "string" },
    claims: { type: "array", items: { type: "string" } },
    tests_run: { type: "array", items: testRunJsonSchema },
    files_changed: { type: "array", items: { type: "string" } },
    commit: { type: "string" },
  },
  required: ["schema", "id", "ts", "agent", "model", "task", "claims", "tests_run"],
  additionalProperties: false,
} as const;

export const outcomeJsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "markscheme.outcome/v1",
  type: "object",
  properties: {
    schema: { const: "markscheme.outcome/v1" },
    handback_id: { type: "string", minLength: 1 },
    ts: { type: "string", format: "date-time" },
    kind: { enum: ["accepted", "bug", "rework", "revert", "claim_false"] },
    severity: { enum: ["low", "medium", "high"] },
    note: { type: "string" },
  },
  required: ["schema", "handback_id", "ts", "kind"],
  additionalProperties: false,
} as const;
