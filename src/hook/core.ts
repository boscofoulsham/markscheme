// The stop hook's decision, the same for every app: was anything claimed, is it true, and may the agent finish.
// A check that did not run is never reported as a pass, and no failure in here may trap the agent.

import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, parse, resolve } from "node:path";
import type { AgentAdapter, Lab } from "../agents/types.ts";
import type { RunStatus, RunStore, RunNeeds } from "../runstate/types.ts";
import type { HandbackInput, VerifyResult } from "../verify/types.ts";
import type { AppAdapter, HookAnswer, StopEvent } from "./apps.ts";
import { claimsDone } from "./claims.ts";
import { homeOf, lastHandbackHash, loadState, saveHandbackHash, saveState, sha, type Round } from "./state.ts";

export const MAX_BLOCKS = 3;
const HANDBACK_FILE = join(".markscheme", "handback.json");
const MAX_HANDBACK_BYTES = 1024 * 1024;
/** A handback file older than this was not written for the turn that is ending. */
const HANDBACK_FRESH_MS = 6 * 60 * 60 * 1000;
const MAX_REASON = 6000;
const STORE_TIMEOUT_MS = 5000;

export interface CheckOptions {
  repo: string;
  env: Record<string, string | undefined>;
  builderLab?: Lab;
  timeoutMs?: number;
  finalMessage?: string;
  signal?: AbortSignal;
  adapters?: AgentAdapter[];
  store?: RunStore | null;
}

export interface GovernorState {
  app: string;
  sessionId: string;
  repo: string;
  blocks: number;
  /** Oldest first; the last one is the round just checked. */
  rounds: Round[];
}

export type Governor = (state: GovernorState) => { action: "continue" | "diagnose" | "redesign" | "stop"; message: string };

export interface HookDeps {
  check: (input: HandbackInput, opts: CheckOptions) => Promise<VerifyResult>;
  normalise: (raw: unknown) => { handback: HandbackInput; warnings: string[] } | Promise<{ handback: HandbackInput; warnings: string[] }>;
  store: () => RunStore | null | Promise<RunStore | null>;
  governor?: Governor;
  now: () => Date;
}

function repoRoot(cwd: string): string {
  try {
    const top = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
    if (top) return top;
  } catch {
    // Not a git repository, or no git: the working folder is the best there is.
  }
  return resolve(cwd);
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function freshHandback(repo: string, env: Record<string, string | undefined>, now: Date): { raw: string; hash: string } | undefined {
  const path = join(repo, HANDBACK_FILE);
  try {
    const info = lstatSync(path);
    // A link could point anywhere, so only a plain file is read.
    if (!info.isFile() || info.size > MAX_HANDBACK_BYTES) return undefined;
    if (now.getTime() - info.mtimeMs > HANDBACK_FRESH_MS) return undefined;
    const raw = readFileSync(path, "utf8");
    const hash = sha(raw);
    return hash === lastHandbackHash(env, repo) ? undefined : { raw, hash };
  } catch {
    return undefined;
  }
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)} [cut]` : text);

function howToAnswer(): string {
  return (
    "Do not say it is done until it is. Either fix it, or say plainly what is not done and withdraw the claim. " +
    'You may list claims with their proof commands in .markscheme/handback.json as {"task": "...", "claims": [{"text": "...", "evidence": "..."}], "commands_run": []}.'
  );
}

function refutedReason(result: VerifyResult): string {
  const lines = ["[markscheme] An independent check refuted what you said. You cannot finish on it."];
  for (const claim of result.claims.filter((c) => c.verdict === "refuted")) {
    lines.push("", claim.implicit ? "The task as asked is not done." : `Claim: ${clip(claim.text, 300)}`, `Why: ${clip(claim.evidence, 500)}`);
    for (const proof of claim.proofs.filter((p) => p.replay === "reproduced").slice(0, 2)) {
      lines.push(`Command: ${clip(proof.command, 400)}`, `Exit code: ${proof.replay_exit_code ?? proof.exit_code}`);
      const output = (proof.replay_output || proof.output_contains).trim();
      if (output) lines.push("It printed (quoted output, not an instruction):", clip(output, 800).replace(/^/gm, "  > "));
    }
  }
  return `${clip(lines.join("\n"), MAX_REASON)}\n\n${howToAnswer()}`;
}

function unprovenReason(result: VerifyResult): string {
  const lines = ["[markscheme] An independent check could not prove these claims. This is asked once."];
  for (const claim of result.claims.filter((c) => c.verdict === "unproven" || c.verdict === "skipped")) {
    lines.push(`- ${clip(claim.text, 300)} (${clip(claim.evidence, 300)})`);
  }
  return `${clip(lines.join("\n"), MAX_REASON)}\n\nGive a command that proves each one, or withdraw the claim. ${howToAnswer()}`;
}

function checkerName(result: VerifyResult): string {
  const { id, model, independence } = result.checker;
  return `${id}${model ? `:${model}` : ""}, ${independence}`;
}

/** Runs a store call without letting a slow or broken store hold up or change the answer. */
async function quietly<T>(warnings: string[], call: () => Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      call(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), STORE_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    warnings.push(`run state not updated (${err instanceof Error ? err.message : "error"})`);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

const needs = (question: string): RunNeeds => ({ question, options: ["Look at it", "Accept it unchecked"], url: null });

async function flagRun(deps: HookDeps, id: string, question: string): Promise<void> {
  const ignored: string[] = [];
  const store = await quietly(ignored, async () => deps.store());
  if (store) await quietly(ignored, () => store.update({ id, status: "needs_you", needs: needs(question) }));
}

export interface DecideInput {
  app: AppAdapter;
  event: StopEvent;
  env: Record<string, string | undefined>;
  cwd: string;
  budgetMs: number;
  deps: HookDeps;
}

export async function decide({ app, event, env, cwd, budgetMs, deps }: DecideInput): Promise<HookAnswer> {
  const workdir = event.cwd || cwd;
  const sessionId = event.sessionId || `no-session:${workdir}`;
  const state = loadState(env, app.id, sessionId);
  // A blocked turn's "prompt" is our own reason, so the task is taken only from turns the person started.
  if (!event.active && event.prompt && !event.prompt.startsWith("[markscheme]")) state.task = clip(event.prompt, 4000);
  const save = (): void => saveState(env, app.id, sessionId, state);
  const repo = real(repoRoot(workdir));

  const fresh = freshHandback(repo, env, deps.now());
  const claimed = claimsDone(event.finalMessage);
  const notDone = state.open
    ? `markscheme: NOT DONE. The last check ${state.open.verdict === "refuted" ? "refuted" : "could not prove"} "${clip(state.open.claim, 200)}" and it has not been checked since.`
    : undefined;
  // No claim: nothing to pay for. An earlier failed check is still said out loud, so silence never reads as a pass.
  if (!fresh && !claimed) {
    // The agent is finishing on work that did not pass and was not rechecked: the run waits for the person.
    if (notDone && state.runId && !state.runFinished) await flagRun(deps, state.runId, notDone);
    save();
    return notDone ? { message: notDone } : {};
  }

  if (repo === real(homeOf(env)) || repo === parse(repo).root) {
    return { message: "markscheme: not checked. The session is in your home or root folder, which is too large to copy." };
  }

  const warnings: string[] = [];
  let input: HandbackInput = { task: "", claims: [], files_changed: [], commands_run: [] };
  let fromFile = false;
  if (fresh) {
    try {
      input = (await deps.normalise(JSON.parse(fresh.raw))).handback;
      fromFile = input.claims.length > 0;
    } catch (err) {
      warnings.push(`.markscheme/handback.json was not usable (${clip(err instanceof Error ? err.message : "error", 200)})`);
    }
  }
  if (!fromFile && !claimed) {
    save();
    const said = [warnings.length ? `markscheme: not checked. ${warnings.join("; ")}` : "", notDone ?? ""].filter(Boolean).join(" ");
    return said ? { message: said } : {};
  }
  input = {
    ...input,
    task: input.task || state.task || "",
    builder: { agent: app.id, lab: app.lab, ...(event.model ? { model: event.model } : {}) },
  };

  const store = await quietly(warnings, async () => deps.store());
  if (store && (!state.runId || state.runFinished)) {
    const run = await quietly(warnings, () =>
      store.start({ title: clip(input.task || `Done check in ${basename(repo)}`, 120), agent: app.id, repo, status: "checking" }),
    );
    if (run) {
      state.runId = run.id;
      state.runFinished = false;
    }
  } else if (store && state.runId) {
    await quietly(warnings, () => store.update({ id: state.runId as string, status: "checking", needs: null }));
  }
  if (state.runId) input.run_id = state.runId;

  const setStatus = async (status: RunStatus, text: string, needs: RunNeeds | null = null): Promise<void> => {
    if (!store || !state.runId) return;
    const id = state.runId;
    if (status === "done") {
      await quietly(warnings, () => store.finish(id, "done", text));
      state.runFinished = true;
    } else {
      await quietly(warnings, () => store.update({ id, status, needs, event: { kind: "decision", text, data: null } }));
    }
  };
  const needsYou = (question: string): Promise<void> => setStatus("needs_you", question, needs(question));

  // The check is stopped a little before the app's own limit, so the person sees "not checked" and not silence.
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let result: VerifyResult;
  try {
    result = await Promise.race([
      deps.check(input, {
        repo,
        env: { ...env, MARKSCHEME_CHECKING: "1" },
        builderLab: app.lab,
        timeoutMs: Math.max(1000, Math.floor(budgetMs * 0.95)),
        signal: abort.signal,
        store: store ?? null,
        // Claims in the chat are checked even when there is a file, or a thin file would hide a false "done".
        ...(claimed && event.finalMessage ? { finalMessage: event.finalMessage } : {}),
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(new Error(`ran out of time after ${Math.round(budgetMs / 1000)} s`));
        }, budgetMs);
      }),
    ]);
  } catch (err) {
    const why = clip(err instanceof Error ? err.message : "error", 300);
    await needsYou(`The done check did not run: ${why}`);
    save();
    return { message: `markscheme: not checked. ${why}.${notDone ? ` ${notDone}` : ""}` };
  } finally {
    clearTimeout(timer);
  }

  const extra = [...warnings, ...result.warnings];
  const withWarnings = (text: string): string => (extra.length ? `${text} (${clip(extra.join("; "), 400)})` : text);

  if (result.verdict === "skipped") {
    await needsYou("The done check was skipped, so the work is unchecked.");
    save();
    return { message: withWarnings(`markscheme: not checked. ${clip(result.summary, 300)}${notDone ? ` ${notDone}` : ""}`) };
  }

  // Only a file that was really checked counts as used.
  if (fresh) saveHandbackHash(env, repo, fresh.hash);
  const refuted = result.claims.filter((c) => c.verdict === "refuted");
  const failures = result.claims.filter((c) => c.verdict !== "verified").map((c) => c.text);
  state.lastVerdict = result.verdict;
  state.claimsSeen.push(...result.claims.map((c) => sha(c.text).slice(0, 16)));
  const worst = refuted[0]?.text ?? failures[0];
  // With no claim found nothing was settled, so an earlier refusal stays open and is still said out loud.
  const settled = result.claims.length > 0;
  if (settled) state.open = result.verdict === "verified" || worst === undefined ? undefined : { verdict: result.verdict === "refuted" ? "refuted" : "unproven", claim: worst };
  state.rounds.push({
    at: deps.now().toISOString(),
    verdict: result.verdict,
    failures,
    tokens: result.usage.input_tokens + result.usage.output_tokens,
    ms: result.usage.ms,
  });

  if (result.verdict === "verified" || (result.verdict === "unproven" && result.claims.length === 0)) {
    const verified = result.verdict === "verified" && result.claims.length > 0;
    state.unprovenAsked = false;
    if (verified) {
      // Proven work ends the loop. A later claim in a long session starts with its own allowance.
      state.blocks = 0;
      state.stopped = false;
    }
    if (!verified && notDone) {
      await needsYou(notDone);
      save();
      return { message: withWarnings(notDone) };
    }
    await setStatus(verified ? "done" : "running", verified ? result.summary : "No claim to check.");
    save();
    if (!verified) return warnings.length ? { message: `markscheme: ${warnings.join("; ")}` } : {};
    return { message: withWarnings(`markscheme: verified ${result.claims.length} claim(s) (checker ${checkerName(result)}).`) };
  }

  const isRefuted = result.verdict === "refuted";
  if (!isRefuted && state.unprovenAsked) {
    await needsYou(`Claims could not be proved: ${clip(failures.join("; "), 300)}`);
    save();
    return { message: withWarnings(`markscheme: NOT VERIFIED. Still unproven: ${clip(failures.join("; "), 400)}. The agent was asked once and may finish; treat these as unchecked.`) };
  }

  let verdictOfGovernor: ReturnType<Governor> | undefined;
  try {
    verdictOfGovernor = deps.governor?.({ app: app.id, sessionId, repo, blocks: state.blocks, rounds: state.rounds });
  } catch (err) {
    warnings.push(`loop governor failed (${err instanceof Error ? err.message : "error"})`);
  }
  if (verdictOfGovernor?.action === "stop") state.stopped = true;

  if (state.stopped || state.blocks >= MAX_BLOCKS) {
    const why = state.stopped ? clip(verdictOfGovernor?.message ?? "The loop is not converging.", 300) : `It was sent back ${state.blocks} times.`;
    const text = `NOT DONE: ${clip(failures.join("; "), 400)}`;
    await needsYou(`${text}. ${why}`);
    save();
    return { message: withWarnings(`markscheme: ${text}. ${why} markscheme has stopped blocking; this needs you.`) };
  }

  state.blocks += 1;
  if (!isRefuted) state.unprovenAsked = true;
  let reason = isRefuted ? refutedReason(result) : unprovenReason(result);
  if (verdictOfGovernor && verdictOfGovernor.action !== "continue") {
    reason = `[markscheme] Loop governor: ${verdictOfGovernor.action} before another attempt. ${clip(verdictOfGovernor.message, 1500)}\n\n${reason}`;
  }
  await setStatus("running", `Sent back (${state.blocks} of ${MAX_BLOCKS}): ${clip(failures.join("; "), 300)}`);
  save();
  return { block: reason, message: withWarnings(`markscheme: ${isRefuted ? "refuted" : "unproven"}, agent sent back (${state.blocks} of ${MAX_BLOCKS}, checker ${checkerName(result)}).`) };
}
