// Reliability over repeated runs, plus token, cost and latency accounting. CONTRACT stub by the lead;
// the reliability builder implements it (prices live in src/reliability/prices.ts).

import type { AttemptResult, CaseReliability, CaseResult, SuiteReliability, Trace, Usage } from "../types.ts";

/** Usage for one attempt: tokens and calls from traces, cost from the price table, latency from trace timings or durationMs. */
export function usageFromTraces(traces: readonly Trace[], durationMs: number): Usage {
  void traces;
  void durationMs;
  throw new Error("not implemented");
}

/** Sums usages (costUsd stays null if any part is null; latency adds up). */
export function addUsage(parts: readonly Usage[]): Usage {
  void parts;
  throw new Error("not implemented");
}

export function caseReliability(attempts: readonly AttemptResult[]): CaseReliability {
  void attempts;
  throw new Error("not implemented");
}

/** Undefined when no case ran more than once. Cases with a single attempt are left out of pass^k. */
export function suiteReliability(cases: readonly CaseResult[]): SuiteReliability | undefined {
  // Stub: must keep returning undefined for runs without repeated cases (v1 runs).
  if (!cases.some((c) => c.attempts !== undefined)) return undefined;
  throw new Error("not implemented");
}
