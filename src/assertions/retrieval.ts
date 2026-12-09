// Retrieval assertion (type: retrieval). Standard IR metrics with binary relevance.
// Contract shared with mcp-commonplace: the agent prints {"results":[{"id":"..."},...]}, best first.
import type { CheckResult, RetrievalMetric, RetrievalSpec, RetrievalSummary, Status } from "../types.ts";

export interface RetrievalVerdict {
  status: Status;
  score: number;
  message: string;
  details?: Record<string, unknown>;
}

export interface RetrievalScores {
  recall_at_k: number;
  mrr: number;
  ndcg_at_k: number;
}

/** Largest number of retrieved ids listed in details. */
export const MAX_RETRIEVED_LISTED = 20;
/** Ids longer than this are shortened in details (they are still compared in full). */
export const MAX_ID_LISTED_CHARS = 200;

const TOLERANCE = 1e-9;

const LABELS = (k: number): Record<RetrievalMetric, string> => ({ recall_at_k: `recall@${k}`, mrr: "MRR", ndcg_at_k: `nDCG@${k}` });

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** Keeps the first occurrence of each id. */
function dedupe(ids: string[]): string[] {
  return [...new Set(ids)];
}

const hasResults = (v: unknown): v is { results: unknown[] } =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Array.isArray((v as { results?: unknown }).results);

/** How many pretty-printed blocks to try, so parsing stays linear in the output size whatever the agent prints. */
const MAX_BLOCK_ATTEMPTS = 3;

/**
 * Finds the results object in the agent's stdout. In order:
 * 1. the whole output as JSON;
 * 2. a pretty-printed block: a line that is exactly "{" through to the end of the output (the last three
 *    such lines are tried, so logs before the block are ignored);
 * 3. the LAST single line that parses as an object with a "results" array (logs before or after it are ignored).
 * Work is bounded: at most 1 + MAX_BLOCK_ATTEMPTS parses of the whole text plus one parse per line.
 */
function findResultsObject(text: string): { ok: true; value: { results: unknown[] } } | { ok: false; reason: string } {
  const whole = parseJson(text);
  if (whole.ok) return hasResults(whole.value) ? { ok: true, value: whole.value } : { ok: false, reason: 'output JSON has no "results" array' };
  const lines = text.split(/\r?\n/);
  let attempts = 0;
  for (let i = lines.length - 1; i >= 0 && attempts < MAX_BLOCK_ATTEMPTS; i--) {
    if ((lines[i] as string).trim() !== "{") continue;
    attempts += 1;
    const p = parseJson(lines.slice(i).join("\n"));
    if (p.ok && hasResults(p.value)) return { ok: true, value: p.value };
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] as string).trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    const p = parseJson(line);
    if (p.ok && hasResults(p.value)) return { ok: true, value: p.value };
  }
  return { ok: false, reason: 'no JSON object with a "results" array found in the output' };
}

/**
 * Parses the agent's stdout: {"results":[{"id":"..."},...]}. Log lines around the result are ignored as
 * described in findResultsObject; if several one-line result objects appear, the last one is used.
 * Extra fields on results are ignored. Duplicates are kept here; scoring drops them.
 */
export function parseRetrievalOutput(stdout: string): { ok: true; ids: string[] } | { ok: false; reason: string } {
  const text = stdout.trim();
  if (text === "") return { ok: false, reason: 'output is empty; expected JSON like {"results":[{"id":"..."}]}' };
  const found = findResultsObject(text);
  if (!found.ok) return found;
  const ids: string[] = [];
  for (const [i, r] of found.value.results.entries()) {
    if (typeof r !== "object" || r === null || Array.isArray(r)) return { ok: false, reason: `results[${i}] is not an object` };
    const id = (r as { id?: unknown }).id;
    if (typeof id !== "string") return { ok: false, reason: `results[${i}].id must be a string (got ${id === null ? "null" : typeof id})` };
    ids.push(id);
  }
  return { ok: true, ids };
}

/** Shortens very long ids for details, by code point so no surrogate pair is split. Comparison uses the full id. */
function listed(ids: string[]): string[] {
  return ids.map((id) => {
    if (id.length <= MAX_ID_LISTED_CHARS) return id;
    const points = Array.from(id);
    return points.length <= MAX_ID_LISTED_CHARS ? id : `${points.slice(0, MAX_ID_LISTED_CHARS).join("")}...`;
  });
}

/** Standard IR metrics with binary relevance. The ranked list is deduplicated (first occurrence wins) first. */
export function retrievalScores(ranked: string[], relevant: string[], k: number): RetrievalScores {
  const list = dedupe(ranked);
  const rel = new Set(relevant);
  // Defensive for programmatic callers; config already guarantees a non-empty expected list and k >= 1.
  if (rel.size === 0 || k < 1) return { recall_at_k: 0, mrr: 0, ndcg_at_k: 0 };
  const top = list.slice(0, k);
  let hits = 0;
  let dcg = 0;
  top.forEach((id, i) => {
    if (rel.has(id)) {
      hits += 1;
      dcg += 1 / Math.log2(i + 2);
    }
  });
  let idcg = 0;
  for (let i = 0; i < Math.min(rel.size, k); i++) idcg += 1 / Math.log2(i + 2);
  const first = list.findIndex((id) => rel.has(id));
  return {
    recall_at_k: hits / rel.size,
    mrr: first === -1 ? 0 : 1 / (first + 1),
    ndcg_at_k: idcg === 0 ? 0 : dcg / idcg,
  };
}

const f3 = (n: number) => n.toFixed(3);

export function evaluateRetrieval(spec: RetrievalSpec, output: string): RetrievalVerdict {
  const parsed = parseRetrievalOutput(output);
  const relevant = dedupe(spec.expected);
  if (!parsed.ok) {
    // The agent's fault. Zeros are recorded so run-level means count it as a miss.
    return {
      status: "fail",
      score: 0,
      message: `retrieval: ${parsed.reason}`,
      details: {
        k: spec.k,
        metrics: { recall_at_k: 0, mrr: 0, ndcg_at_k: 0 },
        scored: [...spec.metrics],
        min: { ...spec.min },
        retrieved: [],
        relevant: listed(relevant),
        hits: [],
        firstRelevantRank: null,
        parseError: parsed.reason,
      },
    };
  }
  if (spec.metrics.length === 0) {
    return { status: "error", score: 0, message: "retrieval: no metrics to score (list at least one of recall_at_k, mrr, ndcg_at_k)" };
  }
  const ranked = dedupe(parsed.ids);
  const scores = retrievalScores(ranked, relevant, spec.k);
  const labels = LABELS(spec.k);
  const rel = new Set(relevant);
  const top = ranked.slice(0, spec.k);
  const first = ranked.findIndex((id) => rel.has(id));

  const below = spec.metrics.filter((m) => scores[m] + TOLERANCE < spec.min[m]);
  const score = spec.metrics.reduce((s, m) => s + scores[m], 0) / spec.metrics.length;
  const mins = spec.metrics.map((m) => spec.min[m]);
  const minText = mins.every((v) => v === mins[0]) ? `min ${mins[0]}` : `min ${spec.metrics.map((m) => `${labels[m]} ${spec.min[m]}`).join(", ")}`;
  const shown = `${labels.recall_at_k} ${f3(scores.recall_at_k)}, ${labels.mrr} ${f3(scores.mrr)}, ${labels.ndcg_at_k} ${f3(scores.ndcg_at_k)}`;
  const message =
    below.length === 0
      ? `${shown} (${minText}): meets every minimum`
      : `${shown} (${minText}): below minimum for ${below.map((m) => labels[m]).join(", ")}`;

  return {
    status: below.length === 0 ? "pass" : "fail",
    score,
    message,
    details: {
      k: spec.k,
      metrics: { ...scores },
      scored: [...spec.metrics],
      min: { ...spec.min },
      retrieved: listed(top.slice(0, MAX_RETRIEVED_LISTED)),
      relevant: listed(relevant),
      hits: listed(top.filter((id) => rel.has(id))),
      firstRelevantRank: first === -1 ? null : first + 1,
    },
  };
}

function numberAt(details: Record<string, unknown> | undefined, key: keyof RetrievalScores): number | null {
  const metrics = details?.metrics;
  if (typeof metrics !== "object" || metrics === null) return null;
  const v = (metrics as Record<string, unknown>)[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Mean retrieval metrics over every retrieval check that ran. A check that errored (for example the
 * agent timed out) counts as zero, so a flaky agent cannot flatter its means; `errored` says how many.
 * Skipped checks are left out. Undefined when there are no retrieval checks.
 */
export function summariseRetrieval(checks: CheckResult[]): RetrievalSummary | undefined {
  const used = checks.filter((c) => c.kind === "retrieval" && c.status !== "skipped");
  if (used.length === 0) return undefined;
  const mean = (key: keyof RetrievalScores): number => used.reduce((sum, c) => sum + (c.status === "error" ? 0 : (numberAt(c.details, key) ?? 0)), 0) / used.length;
  const ks = used.map((c) => c.details?.k).filter((v): v is number => typeof v === "number");
  const k = ks.length > 0 && ks.every((v) => v === ks[0]) ? (ks[0] as number) : null;
  return {
    checks: used.length,
    errored: used.filter((c) => c.status === "error").length,
    k,
    recall_at_k: mean("recall_at_k"),
    mrr: mean("mrr"),
    ndcg_at_k: mean("ndcg_at_k"),
  };
}
