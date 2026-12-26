// Puts a verdict on the run. Posting never changes the verdict: whatever goes wrong becomes a warning.

import type { HandbackInput, VerifyResult } from "../verify/types.ts";
import { cap, MAX_TITLE } from "./clean.ts";
import type { Run, RunNeeds, RunStatus, RunStore } from "./types.ts";

export interface PostOptions {
  /** The status to leave the run in. Default "running": the agent carries on. "done" only for a verified result. */
  status?: RunStatus;
  needs?: RunNeeds | null;
  repo?: string;
}

export interface Posted {
  runId?: string;
  warnings: string[];
}

const why = (error: unknown) => cap(error instanceof Error ? error.message : String(error), 500);

/**
 * Sets the run to "checking", starting one if there is none or the store has not heard of the id. Call it before a
 * check so the run shows what is happening; postVerdict calls it too.
 */
export async function markChecking(store: RunStore, runId: string | undefined, input: HandbackInput, repo?: string): Promise<string> {
  const title = cap(input.task.trim().split("\n")[0] || "Done check", MAX_TITLE);
  const create = () =>
    store.start({
      ...(runId === undefined ? {} : { id: runId }),
      ...(repo === undefined ? {} : { repo }),
      title,
      agent: input.builder?.agent ?? "unknown",
      status: "checking",
    });
  let run: Run;
  if (runId === undefined) run = await create();
  else {
    try {
      await store.update({ id: runId, status: "checking" });
      return runId;
    } catch (error) {
      if (!/no such run|not.?found|unknown run/i.test(why(error))) throw error;
      run = await create();
    }
  }
  // The store may hand back a run that already existed under this id.
  if (run.status !== "checking") await store.update({ id: run.id, status: "checking" });
  return run.id;
}

export async function postVerdict(
  store: RunStore,
  runId: string | undefined,
  result: VerifyResult,
  input: HandbackInput,
  options: PostOptions = {},
): Promise<Posted> {
  const warnings: string[] = [];
  const failed = (error: unknown) => warnings.push(`run state not posted to ${store.id}: ${why(error)}`);

  let status: RunStatus = options.status ?? "running";
  if (status === "done" && result.verdict !== "verified") {
    status = "running";
    warnings.push(`run not set to done: the check was ${result.verdict}`);
  }

  let id: string;
  try {
    id = await markChecking(store, runId ?? input.run_id, input, options.repo);
  } catch (error) {
    failed(error);
    return { warnings };
  }

  try {
    for (const claim of result.claims) {
      const data = { claim: claim.text, verdict: claim.verdict, evidence: claim.evidence, checker: claim.checker || result.checker.id };
      await store.update({ id, event: { kind: "check", text: `${claim.verdict}: ${claim.text}`, data } });
    }
    if (result.claims.length === 0) await store.update({ id, event: { kind: "progress", text: `${result.verdict}: ${result.summary}`, data: null } });
  } catch (error) {
    failed(error);
    // "done" would claim the checks are on record.
    if (status === "done") status = "running";
  }

  // Tried even after a failed event, so that the run is not left saying "checking".
  try {
    if (status === "done" || status === "failed") await store.finish(id, status, result.summary);
    else await store.update({ id, status, needs: options.needs ?? null });
  } catch (error) {
    failed(error);
  }
  return { runId: id, warnings };
}
