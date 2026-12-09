// One natural-language input per tuple, written by an LLM through the judge adapters. The judge interface takes
// instructions (the rubric), material and a JSON schema, so generation is a judge call whose answer is
// {"input": "..."}. The tuple description is sent as material, which every adapter HTML-escapes and marks as data.
// What comes back is untrusted model output: it is cleaned of control characters, capped in size and only ever
// stored as data.

import type { Judge, JsonSchema } from "../types.ts";
import { mapLimit } from "../util/concurrency.ts";
import type { Dimension, DimensionsSpec } from "./dimensions.ts";
import type { Tuple } from "./sample.ts";

export const SYNTH_RUBRIC_ID = "markscheme-synth-input/v1";
/** Longest generated input kept; longer answers are cut to this many characters. */
export const MAX_INPUT_CHARS = 2000;
/** Longest failure reason kept from an adapter. */
export const MAX_REASON_CHARS = 300;
export const GENERATION_CONCURRENCY = 4;
const GENERATION_MAX_TOKENS = 800;

export const GENERATION_SCHEMA: JsonSchema = {
  type: "object",
  properties: { input: { type: "string" } },
  required: ["input"],
  additionalProperties: false,
};

const GENERATION_TASK = [
  "This request asks you to write test data, not to judge anything.",
  "The material describes a product or agent under test and one combination of dimension values (for example a persona, a scenario and a difficulty), some with descriptions.",
  "Write one message that a real user matching that combination might send to the product, in their own words, as they would type it.",
  "Match the difficulty or any other quality the combination describes.",
  "Do not name the dimensions, do not say that this is a test, and do not add labels, quotation marks, notes or a reply from the product.",
  "Keep the message under 150 words.",
  'Put the message in the "input" field of the JSON answer.',
].join("\n");

/** The instructions sent as the rubric: fixed task text, then any guidance from the dimensions file. */
export function generationRubric(spec: DimensionsSpec): string {
  return spec.instructions ? `${GENERATION_TASK}\n\nGuidance from the suite author:\n${spec.instructions}` : GENERATION_TASK;
}

/**
 * One line that names the whole tuple, for example "key: persona=student; scenario=add-task; difficulty=easy;".
 * Mock fixtures match on it (bySubstring), so each tuple can have its own canned answer.
 */
export function tupleKeyLine(dimensions: readonly Dimension[], tuple: Tuple): string {
  return `key: ${dimensions.map((d, i) => `${d.name}=${d.values[tuple[i] as number]?.name}`).join("; ")};`;
}

/** The material for one tuple: context, one line per dimension value with its description, then the key line. */
export function generationMaterial(spec: DimensionsSpec, tuple: Tuple): string {
  const lines: string[] = [];
  if (spec.context) lines.push("Product or agent under test:", spec.context, "");
  lines.push("Combination:");
  spec.dimensions.forEach((d, i) => {
    const value = d.values[tuple[i] as number];
    if (value === undefined) throw new RangeError(`tuple has no value ${tuple[i]} for dimension ${d.name}`);
    lines.push(`- ${d.name}: ${value.name}${value.description ? ` (${value.description})` : ""}`);
  });
  lines.push("", tupleKeyLine(spec.dimensions, tuple));
  return lines.join("\n");
}

// Control characters except tab and newline, and format characters (zero-width, bidirectional and tag characters,
// which can hide or reorder text in a terminal or editor). The zero-width joiner stays, as emoji need it.
const UNSAFE_CHARS = /(?![\n\t\u200D])[\p{Cc}\p{Cf}]/gu;

/** Removes unsafe characters, normalises line endings and trims. */
export function cleanText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(UNSAFE_CHARS, "").trim();
}

/** Cleans a generated input and cuts it to `limit` characters (never splitting a surrogate pair). */
export function cleanGeneratedInput(text: string, limit: number = MAX_INPUT_CHARS): { input: string; truncated: boolean } {
  const clean = cleanText(text);
  const chars = Array.from(clean);
  if (chars.length <= limit) return { input: clean, truncated: false };
  return { input: chars.slice(0, limit).join("").trimEnd(), truncated: true };
}

/** A one-line, cleaned, capped version of adapter text such as an error reason. */
export function oneLine(text: string, limit: number = MAX_REASON_CHARS): string {
  const flat = cleanText(text).replace(/\s+/g, " ");
  const chars = Array.from(flat);
  return chars.length <= limit ? flat : `${chars.slice(0, limit - 3).join("")}...`;
}

export type Generation =
  | { status: "ok"; input: string; truncated: boolean }
  | { status: "failed"; reason: string }
  | { status: "skipped"; reason: string };

export interface GenerationRun {
  results: Generation[];
  /** Set when no call was made because the judge is not available. */
  skippedReason?: string;
}

async function generateOne(judge: Judge, spec: DimensionsSpec, rubric: string, tuple: Tuple): Promise<Generation> {
  const response = await judge.judge<{ input?: unknown }>({
    rubricId: SYNTH_RUBRIC_ID,
    rubric,
    input: generationMaterial(spec, tuple),
    schema: GENERATION_SCHEMA,
    maxTokens: GENERATION_MAX_TOKENS,
  });
  if (response.status === "skipped") return { status: "skipped", reason: oneLine(response.reason) };
  if (response.status === "error") return { status: "failed", reason: oneLine(response.reason) };
  const raw = response.output?.input;
  if (typeof raw !== "string") return { status: "failed", reason: 'the answer has no "input" text' };
  const { input, truncated } = cleanGeneratedInput(raw);
  if (input === "") return { status: "failed", reason: "the answer was empty" };
  return { status: "ok", input, truncated };
}

/**
 * Generates one input per tuple with at most GENERATION_CONCURRENCY calls in flight. An unavailable judge makes
 * no calls: every tuple is skipped and skippedReason says why.
 */
export async function generateInputs(spec: DimensionsSpec, tuples: readonly Tuple[], judge: Judge): Promise<GenerationRun> {
  if (!judge.available()) {
    const reason = judge.id === "none" ? "no judge" : `no judge (${judge.id} is not available)`;
    return { results: tuples.map(() => ({ status: "skipped", reason })), skippedReason: reason };
  }
  const rubric = generationRubric(spec);
  const results = await mapLimit(tuples, GENERATION_CONCURRENCY, async (tuple) => {
    try {
      return await generateOne(judge, spec, rubric, tuple);
    } catch (err) {
      return { status: "failed", reason: oneLine((err as Error).message ?? String(err)) } satisfies Generation;
    }
  });
  return { results };
}
