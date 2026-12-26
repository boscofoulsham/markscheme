// What the stop hook calls after each done check. The claims refuted or left unproven are the round's failures.
// The rounds are also kept as an ordinary loop, so that the agent can record its diagnosis with the command in the
// message. Claim texts are compared like any other failure text, so a reworded claim can slip through.

import { createHash } from "node:crypto";
import type { Governor } from "../hook/core.ts";
import { markschemeHome } from "../runstate/home.ts";
import { decideLoop, syncRounds, type Env } from "./store.ts";
import type { LoopRound } from "./types.ts";

export function hookLoopId(app: string, sessionId: string, request: string): string {
  return `hook-${app.replace(/[^A-Za-z0-9]/g, "").slice(0, 20)}-${createHash("sha256").update(`${sessionId} ${request}`).digest("hex").slice(0, 16)}`;
}

export function governorFor(env: Env): Governor {
  return ({ app, sessionId, request, rounds }) => {
    const id = hookLoopId(app, sessionId, request);
    const file = syncRounds(
      env,
      id,
      rounds.map(
        (r): LoopRound => ({
          at: r.at,
          failures: r.failures.filter((text) => text.trim()).slice(0, 50).map((text) => ({ text })),
          cost: { tokens: r.tokens, ms: r.ms },
        }),
      ),
    );
    const decision = decideLoop(file, { home: markschemeHome(env) });
    // A hook cannot refuse a round that has happened. Carrying on past a request for a diagnosis, and failing the
    // same way again, ends the loop instead.
    if (decision.action === "diagnose" || decision.action === "redesign") {
      const before = decideLoop({ ...file, rounds: file.rounds.slice(0, -1) });
      if (before.action !== "continue" && !file.diagnoses.some((d) => d.afterRound === file.rounds.length - 1)) {
        return { action: "stop", message: `No diagnosis was recorded and it failed again. ${decision.reasons.join(" ")} This needs a person.` };
      }
    }
    return { action: decision.action, message: decision.message };
  };
}
