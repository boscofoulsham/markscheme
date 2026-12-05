// copy.yml: settings for the copy and claims check. Every key is optional; defaults apply.

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { DEFAULT_HYPE_WORDS } from "./checks.ts";

/** Words and phrases that mark a sentence as a health or performance claim (matched as word prefixes). */
export const DEFAULT_CLAIM_CUES: readonly string[] = [
  "improve", "increase", "reduce", "reduction", "boost", "lower", "decrease", "enhance", "prevent",
  "linked to", "associated with", "studies show", "study shows", "research shows", "evidence shows",
  "proven", "clinically", "clinical", "fertility", "fertile", "sperm", "risk", "chance",
];

export interface CopyConfig {
  british: boolean;
  allow_ize: boolean;
  banned_phrases: string[];
  hype_words: string[];
  max_exclamations_per_100_words: number;
  max_sentence_words: number;
  claims: {
    enabled: boolean;
    cues: string[];
    /** Judge spec, e.g. "anthropic:claude-haiku-5-5". The CLI uses it when --judge is not given. */
    judge?: string;
    /** Most sources sent to the judge per claim (ranked by keyword overlap). Default 5. */
    max_sources: number;
  };
  tone: {
    enabled: boolean;
    /** Resolved to an absolute path (relative paths are relative to copy.yml). */
    examples_file?: string;
  };
}

const FileSchema = z.strictObject({
  british: z.boolean().optional(),
  allow_ize: z.boolean().optional(),
  banned_phrases: z.array(z.string().min(1)).optional(),
  hype_words: z.array(z.string().min(1)).optional(),
  max_exclamations_per_100_words: z.number().min(0).optional(),
  max_sentence_words: z.number().int().min(1).optional(),
  claims: z
    .strictObject({
      enabled: z.boolean().optional(),
      cues: z.array(z.string().min(1)).optional(),
      judge: z.string().min(1).optional(),
      max_sources: z.number().int().min(1).optional(),
    })
    .optional(),
  tone: z
    .strictObject({
      enabled: z.boolean().optional(),
      examples_file: z.string().min(1).optional(),
    })
    .optional(),
});

export function defaultCopyConfig(): CopyConfig {
  return {
    british: true,
    allow_ize: false,
    banned_phrases: [],
    hype_words: [...DEFAULT_HYPE_WORDS],
    max_exclamations_per_100_words: 1,
    max_sentence_words: 35,
    claims: { enabled: true, cues: [...DEFAULT_CLAIM_CUES], max_sources: 5 },
    tone: { enabled: false },
  };
}

/** Validate a parsed copy.yml object. `baseDir` resolves relative paths. Throws with a readable message. */
export function parseCopyConfig(raw: unknown, baseDir: string, label = "copy.yml"): CopyConfig {
  const parsed = FileSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`Invalid ${label}: ${issues}`);
  }
  const f = parsed.data;
  const d = defaultCopyConfig();
  const config: CopyConfig = {
    british: f.british ?? d.british,
    allow_ize: f.allow_ize ?? d.allow_ize,
    banned_phrases: f.banned_phrases ?? d.banned_phrases,
    hype_words: f.hype_words ?? d.hype_words,
    max_exclamations_per_100_words: f.max_exclamations_per_100_words ?? d.max_exclamations_per_100_words,
    max_sentence_words: f.max_sentence_words ?? d.max_sentence_words,
    claims: {
      enabled: f.claims?.enabled ?? d.claims.enabled,
      cues: f.claims?.cues ?? d.claims.cues,
      max_sources: f.claims?.max_sources ?? d.claims.max_sources,
      ...(f.claims?.judge ? { judge: f.claims.judge } : {}),
    },
    tone: {
      enabled: f.tone?.enabled ?? d.tone.enabled,
      ...(f.tone?.examples_file ? { examples_file: resolve(baseDir, f.tone.examples_file) } : {}),
    },
  };
  if (config.tone.enabled && !config.tone.examples_file) {
    throw new Error(`Invalid ${label}: tone.examples_file is required when tone.enabled is true`);
  }
  return config;
}

/** Load copy.yml. With no path, returns the defaults. A path that does not exist is an error. */
export async function loadCopyConfig(path?: string, cwd = process.cwd()): Promise<CopyConfig> {
  if (!path) return defaultCopyConfig();
  const abs = resolve(cwd, path);
  let text: string;
  try {
    text = await readFile(abs, "utf8");
  } catch {
    throw new Error(`Copy config not found: ${path}`);
  }
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new Error(`Invalid ${path}: ${(err as Error).message}`, { cause: err });
  }
  return parseCopyConfig(raw, dirname(abs), path);
}
