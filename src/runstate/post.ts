// Puts a verdict on the run. Posting never changes the verdict: whatever goes wrong becomes a warning.

import type { HandbackInput, VerifyResult } from "../verify/types.ts";
import { cap, MAX_TITLE } from "./clean.ts";
import type { Run, RunNeeds, RunStatus, RunStore } from "./types.ts";

export interface PostOptions {
  /**
   * The status to leave the run in. "done" only for a verified result. Left out: "running" when someone else is
   * following the run, which shows in its being queued, running or checking; else as finalStatus says.
   */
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

/**
 * Where a check leaves a run that nobody will update again. "done" is about the task, not only about the claims: true
 * claims about half a job do not finish it. Not checked is not failed: someone has to sign a checker in or accept it.
 */
export function finalStatus(input: HandbackInput, result: VerifyResult): Pick<PostOptions, "status" | "needs"> {
  const ask = (question: string, options: string[]): Pick<PostOptions, "status" | "needs"> => ({ status: "needs_you", needs: { question, options, url: null } });
  if (result.verdict === "skipped") return ask(result.summary, ["Sign in to a checker and run it again", "Accept it unchecked"]);
  // Only the task was refuted, and nothing the builder said.
  const honest = result.claims.length > 1 && result.claims.every((c) => c.verdict === "verified" || c.implicit === true);
  if (result.verdict !== "verified" && !honest) return { status: "failed" };
  const task = input.task.trim() === "" ? undefined : result.task_check;
  if (task?.state === "not_done") return ask(cap(`The claims are true, but the task is not done: ${task.gap ?? "no reason was given"}`, 1000), ["Carry on with it", "Accept it as it is"]);
  if (task?.state === "unknown") return ask("The claims are true, but the check could not tell whether the whole task is done.", ["Look at it", "Accept it as done"]);
  return { status: "done" };
}

/** True for a run that had ended or was waiting, or that the store does not know: nobody would set it again. */
async function atRest(store: RunStore, id: string): Promise<boolean> {
  try {
    const run = (await store.list()).find((r) => r.id === id);
    return run === undefined || ["done", "failed", "needs_you"].includes(run.status);
  } catch {
    return false;
  }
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

  const asked = runId ?? input.run_id;
  const rest = options.status === undefined && asked !== undefined && (await atRest(store, asked)) ? finalStatus(input, result) : {};
  const needs = options.needs ?? rest.needs ?? null;
  let status: RunStatus = options.status ?? rest.status ?? "running";
  if (status === "done" && result.verdict !== "verified") {
    status = "running";
    warnings.push(`run not set to done: the check was ${result.verdict}`);
  } else if (status === "done" && result.task_check?.state === "not_done") {
    status = "running";
    warnings.push("run not set to done: the task is not done");
  }

  let id: string;
  try {
    id = await markChecking(store, asked, input, options.repo);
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
    else await store.update({ id, status, needs });
  } catch (error) {
    failed(error);
  }
  return { runId: id, warnings };
}
