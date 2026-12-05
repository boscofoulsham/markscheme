// Claim extraction and checking against sources.yml. Health claims fail closed: anything short of a
// supported verdict with a quote that is found verbatim in the cited source is a failure.

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import type { CheckResult, Claim, ClaimResult, ClaimVerdict, Judge, JsonSchema, SourceEntry } from "../types.ts";
import { splitSentences } from "./checks.ts";
import { DEFAULT_CLAIM_CUES } from "./config.ts";

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

/** Patterns that always mark a claim: percentages, multipliers ("3 times", "2x", "twice") and "1 in 4". */
const NUMERIC_CUES: readonly RegExp[] = [
  /\d(?:[\d,]*\d)?(?:\.\d+)?\s?(?:%|per\s?cent\b)/iu,
  /(?<![\p{L}\p{N}])(?:\d+(?:\.\d+)?|two|three|four|five|six|seven|eight|nine|ten)\s*(?:x|×|times)(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(?:twice|double|triple|halve|halves|halved)(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])\d+\s+in\s+(?:\d+|every)(?![\p{L}\p{N}])/iu,
];

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Single-word cues match as word prefixes ("improve" matches "improves"); phrases match whole. */
export function cueRegex(cue: string): RegExp {
  const words = cue.trim().split(/\s+/).map(escapeRe);
  const single = words.length === 1 && /\p{L}$/u.test(cue.trim());
  const tail = single ? "\\p{L}*" : "";
  return new RegExp(`(?<![\\p{L}\\p{N}])${words.join("\\s+")}${tail}(?![\\p{L}\\p{N}])`, "iu");
}

/** Return the cues that a sentence matches (numeric cues are reported by their matched text). */
export function matchCues(sentence: string, cues: readonly string[] = DEFAULT_CLAIM_CUES): string[] {
  const hits: string[] = [];
  for (const re of NUMERIC_CUES) {
    const m = re.exec(sentence);
    if (m) hits.push(m[0]);
  }
  for (const cue of cues) if (cue.trim() && cueRegex(cue).test(sentence)) hits.push(cue);
  return hits;
}

/**
 * Split text into sentences and keep those with claim cues. Headings and code are ignored.
 * Claim ids are `<file>:<line>#<n>` with n counting claims in the file from 1.
 */
export function extractClaims(text: string, file: string, cues: readonly string[] = DEFAULT_CLAIM_CUES): Claim[] {
  const claims: Claim[] = [];
  for (const s of splitSentences(text)) {
    if (matchCues(s.prose, cues).length === 0) continue;
    claims.push({ id: `${file}:${s.line}#${claims.length + 1}`, text: s.text, file, line: s.line });
  }
  return claims;
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

const SourceSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, "use letters, digits, '.', '_', ':' or '-'"),
  title: z.string().min(1),
  url: z.string().min(1).optional(),
  text: z.string().refine((t) => t.trim().length > 0, "text must not be empty"),
});
const SourcesSchema = z.array(SourceSchema);

/** Validate parsed sources.yml content: a list of {id, title, url?, text} with unique ids. */
export function parseSources(raw: unknown, label = "sources.yml"): SourceEntry[] {
  const parsed = SourcesSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`Invalid ${label}: ${issues}`);
  }
  const seen = new Set<string>();
  for (const s of parsed.data) {
    if (seen.has(s.id)) throw new Error(`Invalid ${label}: duplicate source id "${s.id}"`);
    seen.add(s.id);
  }
  return parsed.data.map((s) => ({ id: s.id, title: s.title, ...(s.url ? { url: s.url } : {}), text: s.text }));
}

export async function loadSources(path: string, cwd = process.cwd()): Promise<SourceEntry[]> {
  let text: string;
  try {
    text = await readFile(resolve(cwd, path), "utf8");
  } catch {
    throw new Error(`Sources file not found: ${path}`);
  }
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new Error(`Invalid ${path}: ${(err as Error).message}`, { cause: err });
  }
  return parseSources(raw, path);
}

// ---------------------------------------------------------------------------
// Ranking (keeps judge cost down on large source sets)
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(
  ("a an and are as at be by can for from has have in into is it its of on or our than that the their this " +
    "to was were with you your more less most per cent percent who which what when how not no do does")
    .split(" "),
);

function keywords(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (w.length < 3 && !/\d/.test(w)) continue;
    if (STOPWORDS.has(w)) continue;
    out.add(w.length > 5 ? w.slice(0, 5) : w); // crude stem: "improves" and "improved" meet at "impro"
  }
  return out;
}

/** Rank sources by keyword overlap with the claim (title counts double). Stable for ties. */
export function rankSources(claim: string, sources: readonly SourceEntry[], limit: number): SourceEntry[] {
  if (sources.length <= limit) return [...sources];
  const kw = keywords(claim);
  const scored = sources.map((s, i) => {
    const title = keywords(s.title);
    const body = keywords(s.text);
    let score = 0;
    for (const k of kw) score += (title.has(k) ? 2 : 0) + (body.has(k) ? 1 : 0);
    return { s, i, score };
  });
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  return scored.slice(0, limit).map((x) => x.s);
}

// ---------------------------------------------------------------------------
// Checking
// ---------------------------------------------------------------------------

export const CLAIM_VERDICTS: readonly ClaimVerdict[] = [
  "supported", "partially_supported", "unsupported", "contradicted", "unclear",
];

export const CLAIM_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "source_id", "quote", "reasoning"],
  properties: {
    verdict: { type: "string", enum: [...CLAIM_VERDICTS] },
    source_id: { type: ["string", "null"] },
    quote: { type: ["string", "null"] },
    reasoning: { type: "string" },
  },
};

const AnswerSchema = z.strictObject({
  verdict: z.enum(["supported", "partially_supported", "unsupported", "contradicted", "unclear"]),
  source_id: z.string().nullable(),
  quote: z.string().nullable(),
  reasoning: z.string(),
});

/** A quote must have at least this many words, so a trivial fragment ("sleep") cannot verify a claim. */
export const MIN_QUOTE_WORDS = 3;

let claimRubric: string | undefined;
function loadClaimRubric(): string {
  claimRubric ??= readFileSync(new URL("./rubrics/claim.md", import.meta.url), "utf8");
  return claimRubric;
}

/** Lower case, straight quotes, single spaces. Used on both sides of the verbatim comparison. */
export function normaliseForQuote(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/[‘’‚‛′`´]/g, "'")
    .replace(/[“”„‟″«»]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** True when `quote` appears verbatim in `sourceText` (whitespace, quote characters and case normalised). */
export function quoteAppearsIn(quote: string, sourceText: string): boolean {
  const q = normaliseForQuote(quote).replace(/^["']+|["']+$/g, "").trim();
  if (q === "") return false;
  return normaliseForQuote(sourceText).includes(q);
}

function buildInput(claim: Claim, sources: readonly SourceEntry[]): string {
  const parts = [`CLAIM (from ${claim.file}, line ${claim.line}):`, claim.text, "", "SOURCES:"];
  for (const s of sources) {
    parts.push("", `--- source id: ${s.id}`, `title: ${s.title}`);
    if (s.url) parts.push(`url: ${s.url}`);
    parts.push("text:", s.text.trim(), `--- end of source ${s.id}`);
  }
  return parts.join("\n");
}

export interface CheckClaimOptions {
  /** Most sources sent to the judge. Default 5. */
  maxSources?: number;
}

function result(
  claim: Claim,
  status: CheckResult["status"],
  message: string,
  extra: Partial<Omit<ClaimResult, "claim" | "check">> & { details?: Record<string, unknown> } = {},
): ClaimResult {
  const { details, ...rest } = extra;
  const check: CheckResult = {
    id: `copy:claim:${claim.id}`,
    kind: "claim",
    status,
    score: status === "pass" ? 1 : 0,
    weight: 1,
    judged: true,
    message,
    location: { file: claim.file, line: claim.line },
    details: { claim: claim.text, ...details },
  };
  return { claim, verdict: null, quoteVerified: false, ...rest, check };
}

const short = (s: string, n = 120): string => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

/**
 * Check one claim against the sources with the judge. Without an available judge the claim is skipped.
 * Passes only when the verdict is `supported`, the cited source was offered, and the quote is found
 * verbatim in that source's text. Everything else fails (fail closed).
 */
export async function checkClaim(
  claim: Claim,
  sources: readonly SourceEntry[],
  judge: Judge | undefined | null,
  opts: CheckClaimOptions = {},
): Promise<ClaimResult> {
  if (!judge || !judge.available()) {
    return result(claim, "skipped", "Claim not checked: no judge available (set an API key to check claims)");
  }
  if (sources.length === 0) {
    return result(claim, "fail", "Claim cannot be checked: the sources file has no sources");
  }

  const limit = Math.max(1, opts.maxSources ?? 5);
  const offered = rankSources(claim.text, sources, limit);
  const sourceDetails: Record<string, unknown> = {
    sourcesConsidered: offered.map((s) => s.id),
    ...(sources.length > offered.length
      ? { sourcesNote: `Only the ${offered.length} of ${sources.length} sources with the most keyword overlap were sent to the judge, to control cost` }
      : {}),
  };

  let response;
  try {
    response = await judge.judge<unknown>({
      rubricId: "copy/claim.md",
      rubric: loadClaimRubric(),
      input: buildInput(claim, offered),
      schema: CLAIM_SCHEMA,
      maxTokens: 600,
    });
  } catch (err) {
    return result(claim, "error", `Judge failed: ${(err as Error).message}`, { details: sourceDetails });
  }
  if (response.status === "skipped") {
    return result(claim, "skipped", `Claim not checked: ${response.reason}`, { details: sourceDetails });
  }
  if (response.status === "error") {
    return result(claim, "error", `Judge error: ${response.reason}`, { details: { ...sourceDetails, model: response.model } });
  }

  const meta = { ...sourceDetails, model: response.model, cached: response.cached };
  const parsed = AnswerSchema.safeParse(response.output);
  if (!parsed.success) {
    return result(claim, "fail", "Judge answer did not match the claim schema; failing closed", {
      details: { ...meta, output: response.output },
    });
  }
  const a = parsed.data;
  const sourceId = a.source_id ?? undefined;
  const quote = a.quote ?? undefined;
  const source = sourceId ? offered.find((s) => s.id === sourceId) : undefined;
  const quoteVerified = !!source && !!quote && quoteAppearsIn(quote, source.text);
  const quoteLongEnough = !!quote && (normaliseForQuote(quote).match(/[\p{L}\p{N}]+/gu)?.length ?? 0) >= MIN_QUOTE_WORDS;
  const common = {
    verdict: a.verdict,
    ...(sourceId ? { sourceId } : {}),
    ...(quote ? { quote } : {}),
    quoteVerified,
    reasoning: a.reasoning,
    details: { ...meta, verdict: a.verdict, sourceId: sourceId ?? null, quote: quote ?? null, quoteVerified, reasoning: a.reasoning },
  };

  if (sourceId && !source) {
    const known = sources.some((s) => s.id === sourceId);
    return result(
      claim,
      "fail",
      known
        ? `Judge cited source "${sourceId}", which was not among the sources it was given; failing closed`
        : `Judge cited unknown source "${sourceId}"; failing closed`,
      common,
    );
  }

  switch (a.verdict) {
    case "supported":
      if (!source || !quote) {
        return result(claim, "fail", "Judge said supported but gave no source id and quote; failing closed", common);
      }
      if (!quoteVerified) {
        return result(claim, "fail", `Judge said supported by "${sourceId}", but its quote is not in that source verbatim; failing closed`, common);
      }
      if (!quoteLongEnough) {
        return result(claim, "fail", `Quote from "${sourceId}" is shorter than ${MIN_QUOTE_WORDS} words, too short to support a claim`, common);
      }
      return result(claim, "pass", `Supported by "${sourceId}": "${short(quote)}"`, common);
    case "partially_supported":
      return result(
        claim,
        "fail",
        `Only partly supported${sourceId ? ` by "${sourceId}"` : ""}: the claim goes further than the source; narrow the wording or add a source`,
        common,
      );
    case "unsupported":
      return result(claim, "fail", "Not supported by any source; remove the claim or add a source that backs it", common);
    case "contradicted":
      return result(claim, "fail", `Contradicted by ${sourceId ? `"${sourceId}"` : "a source"}; the claim must change`, common);
    case "unclear":
      return result(claim, "fail", "Judge could not decide; health claims fail closed, so reword the claim or add a clearer source", common);
  }
}
