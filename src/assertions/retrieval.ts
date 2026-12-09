// Retrieval assertion (type: retrieval). STUB written by the lead: the builder implements it.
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

/** Parses the agent's stdout: {"results":[{"id":"..."},...]}. */
export function parseRetrievalOutput(_stdout: string): { ok: true; ids: string[] } | { ok: false; reason: string } {
  throw new Error("not implemented");
}

/** Standard IR metrics with binary relevance. */
export function retrievalScores(_ranked: string[], _relevant: string[], _k: number): RetrievalScores {
  throw new Error("not implemented");
}

export function evaluateRetrieval(_spec: RetrievalSpec, _output: string): RetrievalVerdict {
  throw new Error("not implemented");
}

export function summariseRetrieval(_checks: CheckResult[]): RetrievalSummary | undefined {
  throw new Error("not implemented");
}

export type { RetrievalMetric };
