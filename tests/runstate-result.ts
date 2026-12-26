// A small VerifyResult shared by the run state tests.

import type { VerifyResult } from "../src/verify/types.ts";

export const result = (verdict: VerifyResult["verdict"]): VerifyResult => ({
  schema: "markscheme.verify/v1",
  verdict,
  claims: [{ text: "tests pass", verdict, evidence: "npm test exited 1", checker: "codex", proofs: [] }],
  summary: `1 claim ${verdict}`,
  checker: { id: "codex", lab: "openai", model: null, independence: "other-lab" },
  usage: { ms: 1, input_tokens: 1, output_tokens: 1 },
  fingerprint: "f",
  warnings: [],
});
