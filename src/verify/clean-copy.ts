// How a refutation says that it rests on the project's own tests failing in a check's copy. Kept apart, as the hook and
// the MCP server load it at their start.

import type { VerifyResult } from "./types.ts";

/** Stands at the start of the evidence. */
export const IN_COPY = "The project's tests fail in a clean copy of the project. ";

/** What the agent is told besides: a test that passes only where the person works is the copy's fault, and the agent can say so. */
export const askWhatLacks = (result: VerifyResult): string | undefined =>
  result.claims.some((c) => c.verdict === "refuted" && c.evidence.startsWith(IN_COPY)) ? "If the tests pass in place, say what the copy lacks." : undefined;
