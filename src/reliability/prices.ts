// Model price table for cost estimates, in USD per million tokens.
//
// HONESTY NOTE: these numbers are EXAMPLE values. They were not checked against any provider's price list
// and they are not quotes. Check them against the provider's current price list before you rely on a cost
// figure, or point MARKSCHEME_PRICES at a JSON file with your own prices. Costs derived from this table are
// always reported as estimates.
//
// Override file (MARKSCHEME_PRICES): a JSON object of the same shape as PRICE_TABLE, merged over it:
//   { "my-model": { "inputPerMTok": 1, "outputPerMTok": 5 } }

import { readFileSync, statSync } from "node:fs";
import { z } from "zod";

export interface ModelPrice {
  /** USD per million input tokens. */
  inputPerMTok: number;
  /** USD per million output tokens. */
  outputPerMTok: number;
}

/** EXAMPLE prices only (see the header comment). Keep this list short. */
export const PRICE_TABLE: Readonly<Record<string, ModelPrice>> = {
  "claude-haiku-5-5": { inputPerMTok: 1, outputPerMTok: 5 },
  "claude-sonnet-5-5": { inputPerMTok: 3, outputPerMTok: 15 },
  "claude-opus-5-5": { inputPerMTok: 15, outputPerMTok: 75 },
};

const priceSchema = z.record(
  z.string().min(1),
  z.strictObject({
    inputPerMTok: z.number().nonnegative().finite(),
    outputPerMTok: z.number().nonnegative().finite(),
  }),
);

interface CachedOverride {
  stamp: string;
  prices: Record<string, ModelPrice>;
}

const overrideCache = new Map<string, CachedOverride>();

/** Reads and validates an override file. Throws an Error with the path and the reason when it is unusable. */
function loadOverride(path: string): Record<string, ModelPrice> {
  let stamp: string;
  try {
    const st = statSync(path);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch (err) {
    throw new Error(`MARKSCHEME_PRICES: cannot read ${path}: ${(err as Error).message}`, { cause: err });
  }
  const cached = overrideCache.get(path);
  if (cached && cached.stamp === stamp) return cached.prices;
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`MARKSCHEME_PRICES: ${path} is not valid JSON: ${(err as Error).message}`, { cause: err });
  }
  const parsed = priceSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? ` at ${issue.path.join(".")}` : "";
    throw new Error(`MARKSCHEME_PRICES: ${path} has the wrong shape${where}: ${issue?.message ?? "invalid"}. Expected {"<model>": {"inputPerMTok": number, "outputPerMTok": number}}`);
  }
  overrideCache.set(path, { stamp, prices: parsed.data });
  return parsed.data;
}

function activeTable(): Record<string, ModelPrice> {
  const path = process.env.MARKSCHEME_PRICES;
  return path ? { ...PRICE_TABLE, ...loadOverride(path) } : { ...PRICE_TABLE };
}

/** Candidate ids in order: exact, without a provider prefix, then also without a trailing -YYYYMMDD date suffix. */
function candidateIds(model: string): string[] {
  const noPrefix = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  const noDate = noPrefix.replace(/-\d{8}$/, "");
  return [...new Set([model, noPrefix, noDate])];
}

/**
 * Estimated cost in USD of one call, or null when the model has no price.
 * Matching is exact id first, then the id without a provider prefix ("anthropic/claude-haiku-5-5"), then also without a
 * trailing date suffix ("claude-haiku-5-5-20261201"). There is no fuzzy matching. Throws when MARKSCHEME_PRICES points at
 * a missing or invalid file, so a bad override is never silently ignored.
 */
export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number | null {
  const table = activeTable();
  for (const id of candidateIds(model)) {
    const price = Object.hasOwn(table, id) ? table[id] : undefined;
    if (price) return (inputTokens * price.inputPerMTok + outputTokens * price.outputPerMTok) / 1_000_000;
  }
  return null;
}
