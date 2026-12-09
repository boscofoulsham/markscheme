// Dimensions file for markscheme synth: named dimensions (persona, scenario, difficulty...), each a list of
// named values with optional descriptions, plus optional context and guidance for the generator.

import { readFileSync, statSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const MAX_DIMENSIONS_FILE_BYTES = 256 * 1024;
export const MAX_DIMENSIONS = 8;
export const MAX_VALUES_PER_DIMENSION = 50;
export const MAX_NAME_CHARS = 60;
export const MAX_DESCRIPTION_CHARS = 500;
export const MAX_CONTEXT_CHARS = 4000;

export interface DimensionValue {
  name: string;
  description?: string;
}

export interface Dimension {
  name: string;
  values: DimensionValue[];
}

export interface DimensionsSpec {
  /** What the product or agent under test is. Shown to the generator. */
  context?: string;
  /** Extra guidance for the generator, written by the suite author. */
  instructions?: string;
  dimensions: Dimension[];
}

const DIMENSION_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

const valueName = z
  .string({ error: "expected a name" })
  .trim()
  .min(1, { error: "must not be empty" })
  .max(MAX_NAME_CHARS, { error: `must be ${MAX_NAME_CHARS} characters or fewer` })
  .refine((s) => !/[\p{Cc}\p{Cf}]/u.test(s), { error: "must be on one line, with no control or invisible formatting characters" });

/** A value is a name (string or number) or { name, description }; a bare name becomes { name }. */
const valueSchema = z.preprocess(
  (raw) => (typeof raw === "string" || typeof raw === "number" ? { name: String(raw) } : raw),
  z.strictObject(
    {
      name: z.preprocess((raw) => (typeof raw === "number" ? String(raw) : raw), valueName),
      description: z.string({ error: "expected a string" }).trim().max(MAX_DESCRIPTION_CHARS, { error: `must be ${MAX_DESCRIPTION_CHARS} characters or fewer` }).optional(),
    },
    { error: (issue) => (issue.code === "invalid_type" ? "expected a value name or { name, description }" : undefined) },
  ),
);

const valuesSchema = z
  .array(valueSchema, { error: "expected a list of values" })
  .min(1, { error: "needs at least one value" })
  .max(MAX_VALUES_PER_DIMENSION, { error: `must have ${MAX_VALUES_PER_DIMENSION} values or fewer` })
  .superRefine((values, ctx) => {
    const seen = new Set<string>();
    for (const v of values) {
      if (seen.has(v.name)) ctx.addIssue({ code: "custom", message: `value "${v.name}" is listed twice` });
      seen.add(v.name);
    }
  });

const longText = (limit: number) => z.string({ error: "expected a string" }).trim().max(limit, { error: `must be ${limit} characters or fewer` });

const dimensionsMap = z
  .record(z.string(), valuesSchema, {
    error: (issue) => (issue.code === "invalid_type" ? "expected a map of dimension name to a list of values" : undefined),
  })
  .superRefine((map, ctx) => {
    const names = Object.keys(map);
    if (names.length === 0) ctx.addIssue({ code: "custom", message: "needs at least one dimension" });
    if (names.length > MAX_DIMENSIONS) ctx.addIssue({ code: "custom", message: `must have ${MAX_DIMENSIONS} dimensions or fewer` });
    for (const name of names) {
      if (!DIMENSION_NAME.test(name) || name.length > MAX_NAME_CHARS) {
        ctx.addIssue({ code: "custom", path: [name], message: `dimension names start with a letter, use only letters, digits, - and _, and have at most ${MAX_NAME_CHARS} characters` });
      }
    }
  });

const fileSchema = z.strictObject(
  {
    context: longText(MAX_CONTEXT_CHARS).optional(),
    instructions: longText(MAX_CONTEXT_CHARS).optional(),
    dimensions: dimensionsMap,
  },
  { error: (issue) => (issue.code === "invalid_type" ? "expected a mapping with a dimensions key" : undefined) },
);

/** A dimensions file that cannot be used. The message is written for the person who wrote the file. */
export class DimensionsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DimensionsError";
  }
}

function formatIssues(error: z.ZodError, label: string): string {
  const lines = error.issues.map((issue) => {
    const path = issue.path.map(String).join(".");
    return `  - ${path === "" ? "(root)" : path}: ${issue.message}`;
  });
  return `Invalid dimensions file (${label}):\n${lines.join("\n")}`;
}

/** Parses and validates dimensions YAML. `label` names the source in error messages. */
export function parseDimensions(text: string, label = "text"): DimensionsSpec {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new DimensionsError(`Invalid dimensions file (${label}):\n  - (root): YAML could not be parsed (${(err as Error).message.split("\n")[0]})`);
  }
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) throw new DimensionsError(formatIssues(parsed.error, label));
  const { context, instructions, dimensions } = parsed.data;
  return {
    ...(context ? { context } : {}),
    ...(instructions ? { instructions } : {}),
    dimensions: Object.entries(dimensions).map(([name, values]) => ({ name, values })),
  };
}

/** Reads a dimensions file, refusing files over MAX_DIMENSIONS_FILE_BYTES. */
export function loadDimensions(path: string, label = path): DimensionsSpec {
  const cannotRead = (err: unknown) => new DimensionsError(`cannot read ${label} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(path);
  } catch (err) {
    throw cannotRead(err);
  }
  if (!info.isFile()) throw new DimensionsError(`${label} is not a file`);
  if (info.size > MAX_DIMENSIONS_FILE_BYTES) {
    throw new DimensionsError(`${label} is ${info.size} bytes; dimensions files are limited to ${MAX_DIMENSIONS_FILE_BYTES} bytes`);
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw cannotRead(err);
  }
  return parseDimensions(text, label);
}

/** Number of distinct tuples in the full cross product. */
export function crossProductSize(dimensions: readonly Dimension[]): number {
  return dimensions.reduce((n, d) => n * d.values.length, 1);
}
