// The stop hook's decision, the same for every app: was anything claimed, is it true, and may the agent finish.
// A check that did not run is never reported as a pass, and no failure in here may trap the agent.
//
// What the run is set to. done: every claim verified and the task found done. needs_you: the agent ended by asking the
// person something, or a check failed or could not run and the agent was allowed to stop. running: everything else,
// which includes "the claims are true but it is not known whether the task is done". That is always so where the app
// does not show the task (Codex): "running" does not say it is finished, and does not call for the person either.

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, parse, resolve } from "node:path";
import type { AgentAdapter, Lab } from "../agents/types.ts";
import type { RunStatus, RunStore, RunNeeds } from "../runstate/types.ts";
import { findRepository } from "../util/git.ts";
import type { HandbackInput, VerifyResult } from "../verify/types.ts";
import type { AppAdapter, HookAnswer, StopEvent } from "./apps.ts";
import { changesIn } from "./changes.ts";
import { claimsDone, finalQuestion, mentionsHandback, onlySaysFinished, withdrawn } from "./claims.ts";
import { handbackName, homeOf, loadState, MAX_REFUSED, redacted, saveState, sha, type Refused, type Round, type SessionState } from "./state.ts";

export const MAX_BLOCKS = 3;
const HANDBACK_DIR = ".markscheme";
const MAX_HANDBACK_BYTES = 1024 * 1024;
/** A handback file older than this was not written for the turn that is ending. */
const HANDBACK_FRESH_MS = 6 * 60 * 60 * 1000;
const MAX_REASON = 6000;
const STORE_TIMEOUT_MS = 5000;
const MAX_TASK = 4000;
/** The checker's line in every message already says how independent it is. */
const LAB_WARNING = /not known to come from a different lab/;

export interface CheckOptions {
  repo: string;
  env: Record<string, string | undefined>;
  /** For the proof commands: `env` and the project's ordinary variables. */
  proofEnv?: Record<string, string | undefined>;
  builderLab?: Lab;
  timeoutMs?: number;
  finalMessage?: string;
  signal?: AbortSignal;
  adapters?: AgentAdapter[];
  store?: RunStore | null;
  /** The stand-in checker for tests is never used here, whatever the settings say. */
  refuseFake?: boolean;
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

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

interface HandbackFile {
  path: string;
  raw: string;
  hash: string;
}

/**
 * The first handback file this session has not had checked. The session's own file always counts; the shared
 * handback.json only when the message mentions a handback, since another session may have left it there.
 */
function freshHandback(folders: string[], sessionId: string, mentioned: boolean, seen: string[], now: Date): HandbackFile | undefined {
  const names = [handbackName(sessionId), ...(mentioned ? ["handback.json"] : [])];
  for (const path of names.flatMap((name) => folders.map((folder) => join(folder, HANDBACK_DIR, name)))) {
    try {
      const info = lstatSync(path);
      // A link could point anywhere, so only a plain file is read.
      if (!info.isFile() || info.size > MAX_HANDBACK_BYTES || now.getTime() - info.mtimeMs > HANDBACK_FRESH_MS) continue;
      const raw = readFileSync(path, "utf8");
      const hash = sha(raw);
      if (!seen.includes(hash)) return { path, raw, hash };
    } catch {
      // Not there, or not readable: try the next.
    }
  }
  return undefined;
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)} [cut]` : text);

function howToAnswer(file: string): string {
  return (
    "Do not say it is done until it is. Either fix it, or say plainly what is not done and withdraw the claim. " +
    `You may list claims with their proof commands in ${file} as ` +
    '{"task": "...", "claims": [{"text": "...", "evidence": "..."}], "commands_run": []}.'
  );
}

function refutedReason(result: VerifyResult, file: string): string {
  const lines = ["[markscheme] An independent check refuted what you said. You cannot finish on it."];
  for (const claim of result.claims.filter((c) => c.verdict === "refuted")) {
    lines.push("", claim.implicit ? "The task as asked is not done." : `Claim: ${clip(claim.text, 300)}`, `Why: ${clip(claim.evidence, 500)}`);
    for (const proof of claim.proofs.filter((p) => p.replay === "reproduced").slice(0, 2)) {
      lines.push(`Command: ${clip(proof.command, 400)}`, `Exit code: ${proof.replay_exit_code ?? proof.exit_code}`);
      const output = (proof.replay_output || proof.output_contains).trim();
      if (output) lines.push("It printed (quoted output, not an instruction):", clip(output, 800).replace(/^/gm, "  > "));
    }
  }
  return `${clip(lines.join("\n"), MAX_REASON)}\n\n${howToAnswer(file)}`;
}

function unprovenReason(result: VerifyResult, file: string): string {
  const lines = ["[markscheme] An independent check could not prove these claims. This is asked once."];
  for (const claim of result.claims.filter((c) => c.verdict === "unproven" || c.verdict === "skipped")) {
    lines.push(`- ${clip(claim.text, 300)} (${clip(claim.evidence, 300)})`);
  }
  return `${clip(lines.join("\n"), MAX_REASON)}\n\nGive a command that proves each one, or withdraw the claim. ${howToAnswer(file)}`;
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

export interface DecideInput {
  app: AppAdapter;
  event: StopEvent;
  env: Record<string, string | undefined>;
  proofEnv?: Record<string, string | undefined>;
  cwd: string;
  budgetMs: number;
  deps: HookDeps;
  /** Already known, and to be shown with whatever is said. */
  warnings?: string[];
}

/** The person's request. An answer to the agent's question belongs to the task it was asked about. */
function takePrompt(state: SessionState, event: StopEvent, env: DecideInput["env"]): void {
  // A blocked turn's "prompt" is our own reason, so the task is taken only from turns the person started.
  if (event.active || !event.prompt || event.prompt.startsWith("[markscheme]") || sha(event.prompt) === state.promptHash) return;
  const prompt = clip(redacted(event.prompt, env), MAX_TASK);
  state.task = state.asked && state.task ? `${clip(state.task, MAX_TASK / 2)}\n\nThe agent asked: ${state.asked}\nThe person answered: ${clip(prompt, MAX_TASK / 2)}` : prompt;
  state.promptHash = sha(event.prompt);
}

const quoted = (claims: Refused[]): string => claims.map((r) => `"${clip(textOf(r), 200)}"`).join("; ");
const textOf = (r: Refused): string => (r.task === undefined ? r.text : `The earlier task is done: "${clip(r.task, 500)}"`);

/** "Still not true: ...", with what was refuted kept apart from what was only not proved. */
function stillOpen(refused: Refused[]): string {
  const refuted = refused.filter((r) => r.verdict === "refuted");
  const unproven = refused.filter((r) => r.verdict === "unproven");
  return [refuted.length ? `Still not true: ${quoted(refuted)}.` : "", unproven.length ? `Still not proved: ${quoted(unproven)}.` : ""].filter(Boolean).join(" ");
}

/** Brings the refused claims up to date with a check, and says what was settled. */
function updateRefused(state: SessionState, result: VerifyResult, message: string | undefined): string[] {
  const settled: Refused[] = [];
  const gone: Refused[] = [];
  const takenBack = withdrawn(message, state.refused.map(textOf));
  const kept: Refused[] = [];
  for (const r of state.refused) {
    const text = textOf(r);
    const own = r.task !== undefined && r.task === (state.task ?? "");
    const said = result.claims.find((c) => c.text === text && !c.implicit);
    const carried = result.carried?.find((c) => c.text === text);
    // The check of the same task answers for this one.
    if (own ? result.task_check?.state === "done" : (said ?? carried)?.verdict === "verified" && !carried?.withdrawn) settled.push(r);
    else if (own ? result.task_check?.claimed_whole === false : carried?.withdrawn || (!said && takenBack.includes(text))) gone.push(r);
    else {
      const now = (said ?? carried)?.verdict;
      kept.push(now === "refuted" || now === "unproven" ? { ...r, verdict: now } : r);
    }
  }
  for (const claim of result.claims) {
    if (claim.verdict === "verified" || kept.some((r) => (claim.implicit ? r.task === (state.task ?? "") : textOf(r) === claim.text))) continue;
    kept.push({ text: claim.text, verdict: claim.verdict === "refuted" ? "refuted" : "unproven", ...(claim.implicit ? { task: state.task ?? "" } : {}) });
  }
  const forgotten = kept.splice(0, Math.max(0, kept.length - MAX_REFUSED));
  state.refused = kept;
  return [
    settled.length ? `Now true: ${quoted(settled)}.` : "",
    gone.length ? `Withdrawn by the agent: ${quoted(gone)}.` : "",
    forgotten.length ? `More than ${MAX_REFUSED} claims are open, so markscheme is no longer following ${quoted(forgotten)}.` : "",
  ].filter(Boolean);
}

export async function decide(input: DecideInput): Promise<HookAnswer> {
  const sessionId = input.event.sessionId || `no-session:${input.event.cwd || input.cwd}`;
  const state = loadState(input.env, input.app.id, sessionId);
  takePrompt(state, input.event, input.env);
  try {
    return await answerFor(input, sessionId, state);
  } finally {
    saveState(input.env, input.app.id, sessionId, state);
  }
}

async function answerFor({ app, event, env, proofEnv, cwd, budgetMs, deps, warnings: known = [] }: DecideInput, sessionId: string, state: SessionState): Promise<HookAnswer> {
  const workdir = event.cwd || cwd;
  const message = event.finalMessage;
  // Not a git repository: the session's folder is the best there is.
  const repo = findRepository(real(workdir)) ?? real(workdir);
  const tooBroad = repo === real(homeOf(env)) || repo === parse(repo).root;
  const warnings = [...known];
  const say = (text: string, extra: string[] = []): string => {
    const all = [...(repo === real(workdir) || text.startsWith("markscheme: not checked") ? [] : [`checked ${repo}`]), ...warnings, ...extra.filter((w) => !LAB_WARNING.test(w))];
    return all.length ? `${text} (${clip(all.join("; "), 600)})` : text;
  };

  const earlier = state.files?.repo === repo ? state.files.state : undefined;
  const changes = tooBroad ? {} : changesIn(repo, earlier, event.startedAt);
  if (changes.state) state.files = { repo, state: changes.state };
  const unseen = changes.note ? `markscheme: not checked. No claim was recognised in the final message, and ${changes.note}.` : undefined;

  const claimed = claimsDone(message);
  const mentioned = mentionsHandback(message);
  const question = finalQuestion(message);
  const fresh = freshHandback([...new Set([repo, real(workdir)])], sessionId, mentioned, state.handbacks, deps.now());
  const openText = (): string | undefined => (state.refused.length ? `markscheme: NOT DONE. ${stillOpen(state.refused)} Not checked again since.` : undefined);

  let opened: Promise<RunStore | null | undefined> | undefined;
  const openStore = (): Promise<RunStore | null | undefined> => (opened ??= quietly(warnings, async () => deps.store()));
  const setStatus = async (status: RunStatus, text: string, needs: RunNeeds | null = null): Promise<void> => {
    const id = state.runId;
    if (!id || state.runFinished) return;
    const store = await openStore();
    if (!store) return;
    if (status === "done") {
      await quietly(warnings, () => store.finish(id, "done", text));
      state.runFinished = true;
    } else {
      await quietly(warnings, () => store.update({ id, status, needs, event: { kind: "decision", text, data: null } }));
    }
  };
  /** The agent's own question comes first: it is what the person has to answer. */
  const needsYou = (trouble?: string): Promise<void> => {
    if (question) state.asked = question;
    const text = [question, question && trouble ? `(${trouble})` : trouble].filter(Boolean).join(" ");
    return setStatus("needs_you", text, { question: text, options: question ? [] : ["Look at it", "Accept it unchecked"], url: null });
  };
  /** The agent stops with nothing false said. */
  const settleRun = async (text: string, done = false): Promise<void> => {
    if (question && !done) return needsYou();
    state.asked = undefined;
    await setStatus(done ? "done" : "running", text);
  };

  // No claim: nothing to pay for. An earlier failed check is still said out loud, so silence never reads as a pass.
  const quiet = async (): Promise<HookAnswer> => {
    const back = withdrawn(message, state.refused.map(textOf));
    const gone = state.refused.filter((r) => back.includes(textOf(r)));
    state.refused = state.refused.filter((r) => !gone.includes(r));
    const notDone = openText();
    if (notDone) await needsYou(notDone);
    else if (question || state.asked || gone.length) await settleRun(gone.length ? `Withdrawn by the agent: ${quoted(gone)}.` : "Carrying on.");
    const text = [gone.length ? `markscheme: Withdrawn by the agent: ${quoted(gone)}.` : "", notDone ?? unseen ?? ""].filter(Boolean).join(" ");
    return text ? { message: say(text) } : {};
  };
  if (!fresh && !claimed) return quiet();
  if (tooBroad) return { message: say("markscheme: not checked. The session is in your home or root folder, which is too large to copy.") };

  let input: HandbackInput = { task: "", claims: [], files_changed: [], commands_run: [] };
  let fromFile = false;
  if (fresh) {
    try {
      input = (await deps.normalise(JSON.parse(fresh.raw))).handback;
      fromFile = input.claims.length > 0;
    } catch (err) {
      warnings.push(`${fresh.path} was not usable (${clip(err instanceof Error ? err.message : "error", 200)})`);
    }
  }
  if (!fromFile && !claimed) {
    const answer = await quiet();
    return answer.message || warnings.length === known.length ? answer : { message: `markscheme: not checked. ${warnings.join("; ")}` };
  }
  // A refused claim is owed until it is verified or withdrawn, so each check brings the open ones along. The checker
  // says whether the message repeats them. "Finished." names nothing, so it stands for all of them.
  const bare = !fromFile && onlySaysFinished(message);
  const owed = state.refused.filter((r) => r.task === undefined || r.task !== (state.task ?? "")).map(textOf);
  input.claims = [...input.claims, ...owed.filter((text) => !input.claims.some((c) => c.text === text)).map((text) => (bare ? { text } : { text, carried: true }))];
  input = {
    ...input,
    task: input.task || state.task || "",
    builder: { agent: app.id, lab: app.lab, ...(event.model ? { model: event.model } : {}) },
  };

  const store = await openStore();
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

  // The check is stopped a little before the app's own limit, so the person sees "not checked" and not silence.
  const deadline = Date.now() + budgetMs;
  const check = async (what: HandbackInput): Promise<VerifyResult> => {
    const left = Math.max(1, deadline - Date.now());
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        deps.check(what, {
          repo,
          env: { ...env, MARKSCHEME_CHECKING: "1" },
          ...(proofEnv ? { proofEnv } : {}),
          builderLab: app.lab,
          timeoutMs: Math.max(1000, Math.floor(left * 0.95)),
          signal: abort.signal,
          store: store ?? null,
          refuseFake: true,
          // Given even when there is a file: a thin file must not hide a false "done", and only the message says
          // whether the agent was open about what is left.
          ...(message ? { finalMessage: message } : {}),
        }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            abort.abort();
            reject(new Error(`ran out of time after ${Math.round(budgetMs / 1000)} s`));
          }, left);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  let result: VerifyResult;
  try {
    result = await check(input);
  } catch (err) {
    const why = clip(err instanceof Error ? err.message : "error", 300);
    await needsYou(`The done check did not run: ${why}`);
    return { message: say(`markscheme: not checked. ${why}.${openText() ? ` ${openText()}` : ""}`) };
  }

  if (result.verdict === "skipped") {
    await needsYou("The done check was skipped, so the work is unchecked.");
    return { message: say(`markscheme: not checked. ${clip(result.summary, 300)}${openText() ? ` ${openText()}` : ""}`, result.warnings) };
  }

  // Only a file that was really checked counts as used.
  if (fresh) state.handbacks.push(fresh.hash);
  const taskState = result.task_check?.state ?? "unknown";
  const doubt = result.task_check?.doubt ? ` The checker thinks the task is not finished, but could not prove it: ${clip(result.task_check.doubt, 400)}` : "";
  const openGap = taskState === "not_done" && !result.claims.some((c) => c.implicit) ? ` The task is not finished: ${clip(result.task_check?.gap ?? "no reason given", 400)}` : doubt;
  const failed = result.claims.filter((c) => c.verdict !== "verified");
  const failures = failed.map((c) => c.text);
  state.lastVerdict = result.verdict;
  state.claimsSeen.push(...result.claims.map((c) => sha(c.text).slice(0, 16)));
  const settled = updateRefused(state, result, message);
  // What the agent is sent back for is shown on its own, not among the open ones.
  const others = state.refused.filter((r) => !failed.some((c) => (c.implicit ? r.task !== undefined && r.task === (state.task ?? "") : c.text === textOf(r))));
  const owing = stillOpen(others);
  const history = [...settled, owing].filter(Boolean).map((text) => ` ${text}`).join("");
  state.rounds.push({
    at: deps.now().toISOString(),
    verdict: result.verdict,
    failures,
    tokens: result.usage.input_tokens + result.usage.output_tokens,
    ms: result.usage.ms,
  });

  if (result.claims.length === 0) {
    state.unprovenAsked = false;
    if (owing) await needsYou(`NOT DONE. ${owing}`);
    else await settleRun(`No claim to check.${history}${openGap}`);
    if (owing || history || openGap) return { message: say(`markscheme: ${owing ? "NOT DONE" : "no new claim to check"}.${history}${openGap}`, owing ? result.warnings : []) };
    if (taskState === "done") return { message: say("markscheme: the message made no claim that could be proved. The checker found nothing missing from the task.") };
    return unseen ? { message: say(unseen) } : warnings.length > known.length ? { message: `markscheme: ${warnings.join("; ")}` } : {};
  }

  if (result.verdict === "verified") {
    // Proven work ends the loop. A later claim in a long session starts with its own allowance.
    Object.assign(state, { unprovenAsked: false, blocks: 0, stopped: false });
    const done = taskState === "done";
    if (owing) await needsYou(owing);
    else await settleRun(done ? result.summary : `Verified ${result.claims.length} claim(s).${openGap || " It is not known whether the task is done."}`, done);
    return { message: say(`markscheme: verified ${result.claims.length} claim(s) (checker ${checkerName(result)}).${history}${openGap}`, result.warnings) };
  }

  const isRefuted = result.verdict === "refuted";
  if (!claimed && !mentioned) {
    const text = `${isRefuted ? "NOT DONE" : "NOT VERIFIED"}: ${clip(failures.join("; "), 400)}`;
    await needsYou(text);
    return { message: say(`markscheme: ${text}. This was claimed in ${fresh?.path}, not in the agent's last message, so the agent was not sent back.${history}`, result.warnings) };
  }
  if (!isRefuted && state.unprovenAsked) {
    await needsYou(`Claims could not be proved: ${clip(failures.join("; "), 300)}`);
    return { message: say(`markscheme: NOT VERIFIED. Still unproven: ${clip(failures.join("; "), 400)}. The agent was asked once and may finish; treat these as unchecked.${history}${openGap}`, result.warnings) };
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
    return { message: say(`markscheme: ${text}. ${why} markscheme has stopped blocking; this needs you.${history}`, result.warnings) };
  }

  state.blocks += 1;
  state.asked = undefined;
  if (!isRefuted) state.unprovenAsked = true;
  const file = join(repo, HANDBACK_DIR, handbackName(sessionId));
  let reason = isRefuted ? refutedReason(result, file) : unprovenReason(result, file);
  if (verdictOfGovernor && verdictOfGovernor.action !== "continue") {
    reason = `[markscheme] Loop governor: ${verdictOfGovernor.action} before another attempt. ${clip(verdictOfGovernor.message, 3000)}\n\n${reason}`;
  }
  if (owing) reason += `\n\nAlso open from earlier in this session. ${owing} Fix it, or withdraw it in words.`;
  await setStatus("running", `Sent back (${state.blocks} of ${MAX_BLOCKS}): ${clip(failures.join("; "), 300)}`);
  return { block: reason, message: say(`markscheme: ${isRefuted ? "refuted" : "unproven"}, agent sent back (${state.blocks} of ${MAX_BLOCKS}, checker ${checkerName(result)}).${history}`, result.warnings) };
}
