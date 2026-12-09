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

/**
 * Parses the agent's stdout: {"results":[{"id":"..."},...]}. Tries the whole output, then the last
 * non-empty line (agents often log before printing). Extra fields on results are ignored. Duplicates are kept here.
 */
export function parseRetrievalOutput(stdout: string): { ok: true; ids: string[] } | { ok: false; reason: string } {
  const text = stdout.trim();
  if (text === "") return { ok: false, reason: "output is empty; expected JSON like {\"results\":[{\"id\":\"...\"}]}" };
  let parsed = parseJson(text);
  if (!parsed.ok) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
    parsed = parseJson(lines[lines.length - 1] as string);
  }
  if (!parsed.ok) return { ok: false, reason: "output is not valid JSON (tried the whole output and its last line)" };
  const value = parsed.value;
  if (typeof value !== "object" || value === null || Array.isArray(value) || !Array.isArray((value as { results?: unknown }).results)) {
    return { ok: false, reason: "output JSON has no \"results\" array" };
  }
  const results = (value as { results: unknown[] }).results;
  const ids: string[] = [];
  for (const [i, r] of results.entries()) {
    const id = typeof r === "object" && r !== null ? (r as { id?: unknown }).id : undefined;
    if (typeof id !== "string") return { ok: false, reason: `results[${i}] has no string "id"` };
    ids.push(id);
  }
  return { ok: true, ids };
}

/** Standard IR metrics with binary relevance. The ranked list is deduplicated (first occurrence wins) first. */
export function retrievalScores(ranked: string[], relevant: string[], k: number): RetrievalScores {
  const list = dedupe(ranked);
  const rel = new Set(relevant);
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
        relevant,
        hits: [],
        firstRelevantRank: null,
        parseError: parsed.reason,
      },
    };
  }
  const ranked = dedupe(parsed.ids);
  const scores = retrievalScores(ranked, relevant, spec.k);
  const labels = LABELS(spec.k);
  const rel = new Set(relevant);
  const top = ranked.slice(0, spec.k);
  const first = ranked.findIndex((id) => rel.has(id));

  const below = spec.metrics.filter((m) => scores[m] + TOLERANCE < spec.min[m]);
  const score = spec.metrics.length === 0 ? 0 : spec.metrics.reduce((s, m) => s + scores[m], 0) / spec.metrics.length;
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
      retrieved: top.slice(0, MAX_RETRIEVED_LISTED),
      relevant,
      hits: top.filter((id) => rel.has(id)),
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

/** Mean retrieval metrics over retrieval checks with status pass or fail. Undefined when there are none. */
export function summariseRetrieval(checks: CheckResult[]): RetrievalSummary | undefined {
  const used = checks.filter((c) => c.kind === "retrieval" && (c.status === "pass" || c.status === "fail"));
  if (used.length === 0) return undefined;
  const mean = (key: keyof RetrievalScores): number | null => {
    const vals = used.map((c) => numberAt(c.details, key)).filter((v): v is number => v !== null);
    return vals.length === 0 ? null : vals.reduce((a, b) => a + b, 0) / vals.length;
  };
  const ks = used.map((c) => c.details?.k).filter((v): v is number => typeof v === "number");
  const k = ks.length === used.length && ks.every((v) => v === ks[0]) ? (ks[0] as number) : null;
  return { checks: used.length, k, recall_at_k: mean("recall_at_k"), mrr: mean("mrr"), ndcg_at_k: mean("ndcg_at_k") };
}

export type { RetrievalMetric };
