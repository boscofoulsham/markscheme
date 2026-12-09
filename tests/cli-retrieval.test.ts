import { describe, expect, it } from "vitest";
import { retrievalLine } from "../src/cli.ts";
import type { RunResult } from "../src/types.ts";

const run = (retrieval: RunResult["retrieval"]): RunResult => ({ retrieval }) as RunResult;

describe("retrievalLine", () => {
  it("formats the means with three decimals", () => {
    expect(retrievalLine(run({ checks: 4, errored: 0, k: 5, recall_at_k: 0.8333, mrr: 0.75, ndcg_at_k: 0.7917 }))).toBe(
      "recall@5 0.833, MRR 0.750, nDCG@5 0.792 over 4 checks",
    );
  });

  it("says when checks errored, uses 'k' for mixed cut-offs and the singular for one check", () => {
    expect(retrievalLine(run({ checks: 1, errored: 1, k: null, recall_at_k: 0, mrr: 0, ndcg_at_k: 0 }))).toBe(
      "recall@k 0.000, MRR 0.000, nDCG@k 0.000 over 1 check (1 errored, counted as 0)",
    );
  });

  it("returns none without a retrieval block", () => {
    expect(retrievalLine(run(undefined))).toBe("none");
  });
});
