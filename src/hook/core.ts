// The stop hook's decision, the same for every app: is there anything to check, is it true, and may the agent finish.
// A check that did not run is never reported as a pass, and no failure in here may trap the agent.
//
// The task is every message from the person that no finished turn has answered, and what came before the agent's last
// question. The checker reads them and decides what is still asked. The request before is only background.
//
// A turn is let through without a check only when no file changed, the final message has no claim word, and the
// person's messages are plainly chat.
//
// A run is one request, and `leave` alone says how a stop leaves it. done: every claim verified and the task found
// done. running: the agent was sent back. needs_you, with the reason: everything else. A new request closes the run
// before it. Chat opens no run of its own unless the check finds something wrong.

import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, parse, relative, resolve } from "node:path";
import type { AgentAdapter, Lab } from "../agents/types.ts";
import type { RunStatus, RunStore } from "../runstate/types.ts";
import { findRepository } from "../util/git.ts";
import type { HandbackInput, VerifyResult } from "../verify/types.ts";
import type { AppAdapter, HookAnswer, StopEvent } from "./apps.ts";
import { changesIn } from "./changes.ts";
import { asksToChoose, claimsDone, finalQuestion, mentionsHandback, onlyAsks, onlySaysFinished, onlyTakesBack, takesBack, withdrawn } from "./claims.ts";
import { cutMiddle, fitTogether, isChat, MAX_TASK, unread } from "./request.ts";
import { handbackName, homeOf, loadState, MAX_REFUSED, redactedPrompt, redacted, saveState, sha, type Refused, type Round, type SessionState } from "./state.ts";

export const MAX_BLOCKS = 3;
const HANDBACK_DIR = ".markscheme";
const MAX_HANDBACK_BYTES = 1024 * 1024;
/** A handback file older than this was not written for the turn that is ending. */
const HANDBACK_FRESH_MS = 6 * 60 * 60 * 1000;
const MAX_REASON = 6000;
const STORE_TIMEOUT_MS = 5000;
/** How much of the request before is shown as background. */
const MAX_BACKGROUND = 12_000;
/** How much of the agent's last message is kept, for a person who answers with "the second one". */
const MAX_SAID = 6000;
const MAX_QUESTION = 4000;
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
  /** What the agent ran since the request, as session-log.ts writes it. */
  sessionLog?: string;
  /** The stand-in checker for tests is never used here, whatever the settings say. */
  refuseFake?: boolean;
}

export interface GovernorState {
  app: string;
  sessionId: string;
  /** Each request is a loop of its own. */
  request: string;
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
function freshHandback(folders: string[], sessionId: string, mentioned: boolean, seen: string[], now: Date, warnings: string[]): HandbackFile | undefined {
  const names = [handbackName(sessionId), ...(mentioned ? ["handback.json"] : [])];
  for (const path of names.flatMap((name) => folders.map((folder) => join(folder, HANDBACK_DIR, name)))) {
    try {
      const info = lstatSync(path);
      // A link could point anywhere, so only a plain file is read.
      if (!info.isFile() || now.getTime() - info.mtimeMs > HANDBACK_FRESH_MS) continue;
      if (info.size > MAX_HANDBACK_BYTES) {
        warnings.push(`${path} is larger than 1 MB and was not read`);
        continue;
      }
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
    "Never repeat a push, a deployment, a payment or a message to prove a claim. " +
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
  for (const claim of result.claims.filter((c) => (c.verdict === "unproven" || c.verdict === "skipped") && !c.cannot_check)) {
    lines.push(`- ${clip(claim.text, 300)} (${clip(claim.evidence, 300)})`);
  }
  return `${clip(lines.join("\n"), MAX_REASON)}\n\nGive a command that proves each one, or withdraw the claim. ${howToAnswer(file)}`;
}

const wereWithheld = (names: string[]): string => {
  const all = [...new Set(names)];
  return `${all.join(", ")} ${all.length === 1 ? "was" : "were"} withheld`;
};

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
  /** Aborted when the hook itself is told to stop. */
  signal?: AbortSignal;
}

/** What this stop answers. */
interface Turn {
  /** The person's messages, and what they are to be read with. Empty when it is not known. */
  messages: string[];
  background?: string;
  /** The id of the first message, from where the session's log is read. */
  since?: string;
  /** Only thanks, a greeting or a question, as far as words can tell. */
  chat: boolean;
  /** Something was asked that no finished turn has answered. */
  asked: boolean;
  /** The app shows what the person wrote, and it was not found. */
  missing: boolean;
  /** A run that the agent's own verify_done opened since then. */
  toolRunId?: string;
  /** The run of a request that was left for this one, and the claims that were still open in it. */
  left?: { id: string; open: string; unfinished: boolean };
}

const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";
/** `after`: the chat it was asked in, as in "is it slow?" and then "Yes. Shall I cache it?". */
const agentAsked = (question: string, after: string[] = []): string => `[The agent asked${after.length ? `, after ${after.map((m) => JSON.stringify(m)).join(" and ")}` : ""}] ${cutMiddle(question, MAX_QUESTION)}`;
const fromAgent = (line: string): boolean => line.startsWith("[The agent asked");

function taskOf(messages: string[]): string {
  const kept = fitTogether(messages, MAX_TASK);
  return kept.length < 2 ? (kept[0] ?? "") : kept.map((m, i) => (fromAgent(m) ? m : `[Message ${i + 1}] ${m}`)).join("\n\n");
}

function titleOf(messages: string[]): string {
  const said = messages.filter((m) => !fromAgent(m));
  // "yes" says little without the question.
  if (said.length === 1 && messages.length > 1 && said[0]!.length <= 20) return `${said[0]} (to: ${clip(messages[0]!.replace(/^\[The agent asked[^\n]*?\] /, ""), 120)})`;
  return said.length < 2 ? clip(said[0] ?? "", 160) : `${clip(firstLine(said[0]!), 80)} (then: ${clip(firstLine(said.at(-1)!), 80)})`;
}

/** What a request must not inherit from the one before. */
const newLoop = (): Partial<SessionState> => ({ loop: randomUUID(), blocks: 0, unprovenAsked: false, stopped: false, rounds: [] });

/** Makes these messages the session's request, with nothing left over from the one before. */
function startRequest(state: SessionState, turn: Turn): void {
  if (state.runId && !state.runFinished) turn.left = { id: state.runId, open: stillOpen(state.refused), unfinished: state.unfinished ?? state.refused.some((r) => r.verdict === "refuted") };
  Object.assign(state, { messages: turn.messages, background: turn.background, since: turn.since, refused: [], chat: false, waiting: undefined, waitingRun: false, told: undefined, unfinished: undefined, runId: undefined, runFinished: false, ...newLoop() });
}

function takeMessages(state: SessionState, event: StopEvent, env: DecideInput["env"]): Turn {
  const reading = event.read?.(state.seen);
  const fresh = (reading?.messages ?? []).map((m) => cutMiddle(redactedPrompt(m.text, env), MAX_TASK));
  const last = reading?.messages.at(-1);
  if (last) state.seen = last.id;
  const tool = reading?.toolRunId ? { toolRunId: reading.toolRunId } : {};
  const current = (asked: boolean): Turn => ({ messages: state.messages ?? [], ...(state.background ? { background: state.background } : {}), ...(state.since ? { since: state.since } : {}), chat: false, asked, missing: false, ...tool });

  if (state.loop && (state.open || event.active)) {
    // The request was not answered yet, so whatever was added belongs to it.
    if (fresh.length) state.messages = [...(state.messages ?? []), ...fresh];
    return { ...current(state.open === true || fresh.length > 0), chat: state.chat === true && !state.open && fresh.length === 0 };
  }
  // A turn that no message started, such as the end of a background task.
  if (reading?.reached && fresh.length === 0) return { ...current(false), chat: state.chat === true };
  const before = [state.messages?.length ? cutMiddle(taskOf(state.messages), MAX_BACKGROUND) : "", state.said ? `[The agent's answer ended] ${state.said}` : ""].filter(Boolean).join("\n\n");
  const turn: Turn = { messages: fresh, ...(before ? { background: before } : {}), ...(fresh.length > 0 ? { since: reading!.messages[0]!.id } : {}), chat: false, asked: true, missing: reading !== undefined && fresh.length === 0, ...tool };
  if (!reading) {
    // Codex: one run for the session, as there is no telling whether this is another request.
    if (state.loop) Object.assign(state, newLoop());
    else startRequest(state, turn);
    return current(false);
  }
  // Still not known, so it is not taken for another request.
  if (turn.missing && state.loop && !state.messages?.length) return { ...current(true), missing: true };
  if (fresh.length > 0 && fresh.every((m) => isChat(m, state.waiting !== undefined))) return { ...turn, chat: true, asked: false };
  if (state.waiting && fresh.length > 0) {
    turn.messages = [...state.waiting, ...fresh];
    if (state.waitingRun) {
      Object.assign(state, { messages: turn.messages, chat: false, waiting: undefined, waitingRun: false });
      return current(true);
    }
  }
  startRequest(state, turn);
  return turn;
}

const quoted = (claims: Refused[]): string => claims.map((r) => `"${clip(textOf(r), 200)}"`).join("; ");
const textOf = (r: Refused): string => (r.task === undefined ? r.text : `The earlier task is done: "${clip(r.task, 500)}"`);

/** "Still not true: ...", with what was refuted kept apart from what was only not proved. */
function stillOpen(refused: Refused[]): string {
  const refuted = refused.filter((r) => r.verdict === "refuted");
  const unproven = refused.filter((r) => r.verdict === "unproven");
  return [refuted.length ? `Still not true: ${quoted(refuted)}.` : "", unproven.length ? `Still not proved: ${quoted(unproven)}.` : ""].filter(Boolean).join(" ");
}

/** What only lacks a proof is not called undone. */
const openAs = (refused: Refused[]): string => (refused.some((r) => r.verdict === "refuted") ? "NOT DONE" : "NOT VERIFIED");

/** Brings the refused claims up to date with a check, and says what was settled and whether anything was taken back. */
function updateRefused(state: SessionState, turn: Turn, result: VerifyResult, message: string | undefined): { said: string[]; takenBack: boolean } {
  const settled: Refused[] = [];
  const gone: Refused[] = [];
  // The checker was asked what the message does with each one. Words count only for one it was not asked about.
  const asked = new Set([...result.claims, ...(result.carried ?? [])].map((c) => c.text));
  const takenBack = withdrawn(message, state.refused.map(textOf).filter((text) => !asked.has(text)));
  const kept: Refused[] = [];
  for (const r of state.refused) {
    const text = textOf(r);
    const own = r.task !== undefined;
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
    if (claim.verdict === "verified" || claim.cannot_check || kept.some((r) => (claim.implicit ? r.task !== undefined : textOf(r) === claim.text))) continue;
    kept.push({ text: claim.text, verdict: claim.verdict === "refuted" ? "refuted" : "unproven", ...(claim.implicit ? { task: taskOf(turn.messages) } : {}) });
  }
  const forgotten = kept.splice(0, Math.max(0, kept.length - MAX_REFUSED));
  state.refused = kept;
  const said = [
    settled.length ? `Now true: ${quoted(settled)}.` : "",
    gone.length ? `Withdrawn by the agent: ${quoted(gone)}.` : "",
    forgotten.length ? `More than ${MAX_REFUSED} claims are open, so markscheme is no longer following ${quoted(forgotten)}.` : "",
  ].filter(Boolean);
  return { said, takenBack: gone.length > 0 };
}

export async function decide(input: DecideInput): Promise<HookAnswer> {
  const sessionId = input.event.sessionId || `no-session:${input.event.cwd || input.cwd}`;
  const state = loadState(input.env, input.app.id, sessionId);
  const turn = takeMessages(state, input.event, input.env);
  try {
    const answer = await answerFor(input, sessionId, state, turn);
    // Sent back or cut short, the turn has answered nothing yet.
    state.open = answer.block !== undefined || (input.signal?.aborted === true && !turn.chat);
    if (!state.open) turnEnded(state, turn, input.event.finalMessage);
    else if (input.event.finalMessage) state.told = cutMiddle([state.told, input.event.finalMessage].filter(Boolean).join("\n\n"), MAX_BACKGROUND);
    return answer;
  } finally {
    saveState(input.env, input.app.id, sessionId, state);
  }
}

/** Keeps what the person's next message may be an answer to. */
function turnEnded(state: SessionState, turn: Turn, message: string | undefined): void {
  const question = finalQuestion(message);
  state.said = message?.slice(-MAX_SAID);
  if (question && turn.chat) state.waiting = [...(state.waitingRun ? (state.waiting ?? []) : []), agentAsked(question, turn.messages)];
  // What is done is not asked for again by an answer to an offer of more.
  else if (question) Object.assign(state, state.runFinished ? { waiting: [agentAsked(question)], waitingRun: false } : { waiting: [...turn.messages, agentAsked(question)], waitingRun: true });
  else if (!turn.chat) Object.assign(state, { waiting: undefined, waitingRun: false });
  state.chat = turn.chat;
}

async function answerFor({ app, event, env, proofEnv, cwd, budgetMs, deps, signal, warnings: known = [] }: DecideInput, sessionId: string, state: SessionState, turn: Turn): Promise<HookAnswer> {
  const workdir = event.cwd || cwd;
  const message = event.finalMessage;
  // Not a git repository: the session's folder is the best there is.
  const repo = findRepository(real(workdir)) ?? real(workdir);
  const tooBroad = repo === real(homeOf(env)) || repo === parse(repo).root;
  const warnings = [...known];
  if (turn.missing) warnings.push("what you asked for was not found in the transcript, so it is not known whether the task is done");
  const task = taskOf(turn.messages);
  const missed = unread(task);
  const notRead = missed && `part of what you asked was not read (${missed}), so it is not known whether the task is done`;
  if (notRead) warnings.push(notRead);
  const say = (text: string, extra: string[] = []): string => {
    const all = [...(repo === real(workdir) || text.startsWith("markscheme: not checked") ? [] : [`checked ${repo}`]), ...warnings, ...extra.filter((w) => !LAB_WARNING.test(w))];
    return all.length ? `${text} (${clip(all.join("; "), 600)})` : text;
  };

  const earlier = state.files?.repo === repo ? state.files.state : undefined;
  const changes = tooBroad ? {} : changesIn(repo, earlier, event.startedAt);
  /** From here on, only later changes count. Not called for a check that was stopped half way. */
  const filesSeen = (): void => {
    if (changes.state) state.files = { repo, state: changes.state };
  };
  const changed = changes.note !== undefined && !changes.unsure;

  const claimed = claimsDone(message);
  const mentioned = mentionsHandback(message);
  const question = finalQuestion(message);
  const fresh = freshHandback([...new Set([repo, real(workdir)])], sessionId, mentioned, state.handbacks, deps.now(), warnings);
  const openText = (): string | undefined => (state.refused.length ? `markscheme: ${openAs(state.refused)}. ${stillOpen(state.refused)} Not checked again since.` : undefined);

  let opened: Promise<RunStore | null | undefined> | undefined;
  const openStore = (): Promise<RunStore | null | undefined> => (opened ??= quietly(warnings, async () => deps.store()));
  /** The run this stop is about: the open one, or a new one. A question about finished work does not reopen its run. */
  const openRun = async (status: RunStatus): Promise<string | undefined> => {
    const used = turn.toolRunId;
    delete turn.toolRunId;
    if (state.runId && (!used || used === state.runId)) return state.runId;
    const store = await openStore();
    if (!store) return state.runId;
    const title = titleOf(turn.messages) || `Done check in ${basename(repo)}`;
    const ofTool = used !== undefined && (await quietly(warnings, () => store.list()))?.some((r) => r.id === used && r.repo !== null && real(r.repo) === repo);
    if (state.runId) {
      // The agent's own verify_done opened a second run for a request that has one. It cannot be taken away.
      if (ofTool) await quietly(warnings, () => store.update({ id: used, title: clip(`Checked on the way to: ${title}`, 160) }));
      return state.runId;
    }
    if (ofTool) {
      // The agent's own verify_done has already opened a run for this work.
      await quietly(warnings, () => store.update({ id: used, status, needs: null }));
      await quietly(warnings, () => store.update({ id: used, title }));
      state.runId = used;
    } else {
      const run = await quietly(warnings, () => store.start({ title, agent: app.id, repo, status }));
      if (!run) return undefined;
      state.runId = run.id;
    }
    state.runFinished = false;
    return state.runId;
  };
  /** The one place that says how this stop leaves the run. */
  const leave = async (as: "done" | "sent back" | "needs you", text: string, trouble = false): Promise<void> => {
    // Nothing was asked for and nothing is wrong, so there is no run to speak of.
    if (turn.chat) return;
    const id = await openRun("checking");
    const store = id ? await openStore() : undefined;
    if (!id || !store) return;
    state.runFinished = as === "done";
    if (as === "done") await quietly(warnings, () => store.finish(id, "done", text));
    else if (as === "sent back") await quietly(warnings, () => store.update({ id, status: "running", needs: null, event: { kind: "decision", text, data: null } }));
    else {
      // The agent's own question comes first: it is what the person has to answer.
      const why = question ? `${question}${trouble ? ` (${text})` : ""}` : text;
      await quietly(warnings, () => store.update({ id, status: "needs_you", needs: { question: why, options: question ? [] : ["Look at it", "Accept it as it is"], url: null }, event: { kind: "decision", text: why, data: null } }));
    }
  };

  const closeLeft = async (): Promise<void> => {
    if (!turn.left) return;
    const { id, open, unfinished } = turn.left;
    delete turn.left;
    // With only a proof missing it is no failure: it stays as it is, with its reason.
    if (!unfinished) return;
    const store = await openStore();
    if (store) await quietly(warnings, () => store.finish(id, "failed", `Left unfinished when the next request came.${open ? ` ${open}` : ""}`));
  };
  await closeLeft();
  if (state.runId && !turn.chat && turn.asked && turn.messages.length > 1) {
    const id = state.runId;
    const store = await openStore();
    if (store) await quietly(warnings, () => store.update({ id, title: titleOf(turn.messages) }));
  }

  // Nothing to pay for. An earlier failed check is still said out loud, so silence never reads as a pass.
  const quiet = async (): Promise<HookAnswer> => {
    filesSeen();
    const back = withdrawn(message, state.refused.map(textOf));
    const gone = state.refused.filter((r) => back.includes(textOf(r)));
    state.refused = state.refused.filter((r) => !gone.includes(r));
    const notDone = openText();
    const withdrew = gone.length ? `Withdrawn by the agent: ${quoted(gone)}.` : "";
    if (notDone) await leave("needs you", notDone.replace("markscheme: ", ""), true);
    else if (!state.runFinished && (withdrew || turn.asked || (state.runId && question))) {
      await leave("needs you", withdrew || "The agent stopped, and there was nothing in its last message to check.");
    }
    const unsure = changes.unsure ? `No claim was recognised in the final message, and ${changes.note}.` : "";
    const unchecked = unsure ? `markscheme: not checked. ${unsure}` : "";
    const text = [withdrew && `markscheme: ${withdrew}`, notDone ?? unchecked].filter(Boolean).join(" ");
    return text ? { message: say(text) } : {};
  };
  // A message that only takes back what was refused, or only asks, has nothing in it to check.
  const nothingSaid = !message || onlyAsks(message) || onlyTakesBack(message);
  const wanted = turn.asked && !nothingSaid;
  if (!fresh && !claimed && !changed && !wanted) return quiet();
  if (tooBroad) {
    if (!turn.chat) await leave("needs you", "Not checked: the session is in your home or root folder.");
    return { message: say("markscheme: not checked. The session is in your home or root folder, which is too large to copy.") };
  }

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
  if (!fromFile && !claimed && !changed && !wanted) {
    const answer = await quiet();
    return answer.message || warnings.length === known.length ? answer : { message: `markscheme: not checked. ${warnings.join("; ")}` };
  }
  const inside = relative(repo, real(workdir));
  const claimsOfFile = input.claims.map((c) => c.text);
  // A refused claim is owed until it is verified or withdrawn, so each check of the request brings the open ones along.
  // The checker says whether the message repeats them. "Finished." names nothing, so it stands for all of them.
  const bare = !fromFile && onlySaysFinished(message);
  // One that the message plainly takes back is not asked about again.
  const back = withdrawn(message, state.refused.map(textOf));
  const owed = turn.chat ? [] : state.refused.filter((r) => r.task === undefined && !back.includes(textOf(r)) && !input.claims.some((c) => c.text === textOf(r)));
  input.claims = [...input.claims, ...owed.map((r) => ({ text: textOf(r), ...(bare ? {} : { carried: true }) }))];
  const told = !turn.chat && state.told ? `[What the builder told the person earlier in this request, before a check sent it back] ${state.told}` : "";
  const background = [turn.background, told].filter(Boolean).join("\n\n");
  input = {
    ...input,
    // Never the file's own task: the agent wrote it.
    task,
    ...(background ? { background } : {}),
    builder: { agent: app.id, lab: app.lab, ...(event.model ? { model: event.model } : {}) },
    ...(inside ? { workdir: inside } : {}),
  };

  // A question gets a run only if something turns out to be wrong, so until then the check has none to post to.
  const store = turn.chat ? null : await openStore();
  if (store) {
    const before = state.runId;
    const id = await openRun("checking");
    if (id && id === before) await quietly(warnings, () => store.update({ id, status: "checking", needs: null }));
    if (id) input.run_id = id;
    state.runFinished = false;
  }
  // Kept now, so that the next stop finds this run and its request if the hook is killed.
  if (!turn.chat) state.open = true;
  saveState(env, app.id, sessionId, state);

  const ran = event.log?.(turn.since);
  const log = ran && `${ran.leftOut > 0 ? `(the ${ran.leftOut} oldest commands are left out)\n\n` : ""}${(await import("../verify/session-log.ts")).formatSessionLog(redacted(ran.commands, env), ran.before)}`;

  // The check is stopped a little before the app's own limit, so the person sees "not checked" and not silence.
  const deadline = Date.now() + budgetMs;
  const check = async (what: HandbackInput): Promise<VerifyResult> => {
    const left = Math.max(1, deadline - Date.now());
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let stop: (() => void) | undefined;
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
          ...(log !== undefined ? { sessionLog: log } : {}),
        }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            abort.abort();
            reject(new Error(`ran out of time after ${Math.round(budgetMs / 1000)} s`));
          }, left);
          stop = () => {
            abort.abort();
            reject(new Error("the hook was stopped before the check ended"));
          };
          if (signal?.aborted) stop();
          else signal?.addEventListener("abort", stop, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (stop) signal?.removeEventListener("abort", stop);
    }
  };
  let result: VerifyResult;
  try {
    result = await check(input);
  } catch (err) {
    const why = clip(err instanceof Error ? err.message : "error", 300);
    if (!signal?.aborted) filesSeen();
    await leave("needs you", `The done check did not run: ${why}`, true);
    return { message: say(`markscheme: not checked. ${why}.${openText() ? ` ${openText()}` : ""}`) };
  }

  filesSeen();
  if (result.verdict === "skipped") {
    await leave("needs you", "The done check was skipped, so the work is unchecked.", true);
    return { message: say(`markscheme: not checked. ${clip(result.summary, 300)}${openText() ? ` ${openText()}` : ""}`, result.warnings) };
  }

  // Only a file that was really checked counts as used.
  if (fresh) state.handbacks.push(fresh.hash);
  // The checker also says what the message says. One that reports a missing part, or stops to ask, is not finished.
  const waits = question && "an answer to its question";
  // "Ask me which first" is followed to the letter by a question, and the work is still to come.
  const left = result.task_check?.claimed_whole === false ? (result.task_check.left ?? waits) : !changed && asksToChoose(question) ? waits : undefined;
  // Without the person's own words nothing can be said of the task.
  const found = result.task_check?.state ?? "unknown";
  const taskState = found === "done" && (left || task === "" || notRead) ? "unknown" : found;
  const doubt = result.task_check?.doubt ? ` The checker thinks the task is not finished, but could not prove it: ${clip(result.task_check.doubt, 400)}` : "";
  const openGap = taskState === "not_done" && !result.claims.some((c) => c.implicit) ? ` The task is not finished: ${clip(result.task_check?.gap ?? "no reason given", 400)}` : doubt;
  state.lastVerdict = result.verdict;
  if (!turn.chat) state.unfinished = result.verdict === "refuted" || taskState === "not_done" || Boolean(left);
  state.claimsSeen.push(...result.claims.map((c) => sha(c.text).slice(0, 16)));
  const failed = result.claims.filter((c) => c.verdict !== "verified");
  if (turn.chat && failed.length > 0) {
    if (!changed) {
      // Nothing was asked for and nothing was done, so there is nothing to send the agent back to.
      return { message: say(`markscheme: ${result.verdict === "refuted" ? "the answer may be wrong" : "part of the answer could not be proved"}. ${failed.map((c) => `${c.verdict === "refuted" ? "Refuted" : "Not proved"}: "${clip(c.text, 200)}" (${clip(c.evidence, 300)})`).join(" ")}`, result.warnings) };
    }
    // The agent did something after all, so this is a request with a run of its own.
    startRequest(state, turn);
    turn.chat = false;
    await closeLeft();
  }
  const { said: settled, takenBack } = updateRefused(state, turn, result, message);
  const failures = failed.map((c) => c.text);
  // What the agent is sent back for is shown on its own, not among the open ones.
  const others = state.refused.filter((r) => !failed.some((c) => (c.implicit ? r.task !== undefined : c.text === textOf(r))));
  const owing = turn.chat ? "" : stillOpen(others);
  const history = [...settled, owing].filter(Boolean).map((text) => ` ${text}`).join("");
  // Taking a claim back is not another failed attempt, so the loop governor does not hear of it.
  // Nor of a claim that no agent could prove here, or that the checker passed over or accepted and then failed twice to prove.
  const keptBack = failed.length > 0 && failed.every((c) => c.verdict === "unproven" && (c.withheld?.length || c.cannot_check || /^The checker (?:said verified, but |gave no finding)/.test(c.evidence)));
  if (result.claims.length > 0 && !keptBack && (failed.length > 0 || !takenBack)) {
    state.rounds.push({
      at: deps.now().toISOString(),
      verdict: result.verdict,
      failures,
      tokens: result.usage.input_tokens + result.usage.output_tokens,
      ms: result.usage.ms,
    });
  }
  const taskNeeds = result.task_check?.withheld?.length ? `: ${wereWithheld(result.task_check.withheld)}` : "";
  const notKnown = `It is not known whether the task is done${taskNeeds}.`;
  const notFinished = openGap.trim() || (left && task ? `The agent says that a part is left: ${clip(left, 300)}` : "") || notKnown;
  // The message to the person has this among its warnings already.
  const whyNotDone = notRead && notFinished === notKnown ? `P${notRead.slice(1)}.` : notFinished;

  if (result.claims.length === 0) {
    state.unprovenAsked = false;
    await leave("needs you", owing ? `${openAs(others)}. ${owing}` : `No claim to check.${history} ${whyNotDone}`, owing !== "");
    if (owing || history || openGap) return { message: say(`markscheme: ${owing ? openAs(others) : "no new claim to check"}.${history}${openGap}`, owing ? result.warnings : []) };
    if (taskState === "done") return { message: say("markscheme: the message made no claim that could be proved. The checker found nothing missing from the task.") };
    if (changed) return { message: say(`markscheme: the checker found no claim in the final message, though ${changes.note}.`) };
    return warnings.length > known.length ? { message: `markscheme: ${warnings.join("; ")}` } : {};
  }

  if (result.verdict === "verified") {
    // Proven work ends the loop. A later claim in a long session starts with its own allowance.
    Object.assign(state, { unprovenAsked: false, blocks: 0, stopped: false });
    if (taskState === "done" && !owing) await leave("done", result.summary);
    else await leave("needs you", owing || `Verified ${result.claims.length} claim(s).${history} ${whyNotDone}`, owing !== "");
    return { message: say(`markscheme: verified ${result.claims.length} claim(s) (checker ${checkerName(result)}).${history}${openGap || (taskState === "unknown" && !turn.chat && whyNotDone === notFinished ? ` ${notFinished}` : "")}`, result.warnings) };
  }

  const isRefuted = result.verdict === "refuted";
  // The file may be older than the message, which is the agent's last word.
  if (fromFile && !claimed && !mentioned && failed.every((c) => claimsOfFile.includes(c.text))) {
    const text = `${isRefuted ? "NOT DONE" : "NOT VERIFIED"}: ${clip(failures.join("; "), 400)}`;
    await leave("needs you", text, true);
    return { message: say(`markscheme: ${text}. This was claimed in ${fresh?.path}, not in the agent's last message, so the agent was not sent back.${history}`, result.warnings) };
  }
  if (keptBack) {
    const names = failed.flatMap((c) => c.withheld ?? []);
    const text = `Could not be checked here: ${clip(failures.join("; "), 400)}. ${names.length ? `${wereWithheld(names)}.` : clip(failed[0]!.evidence, 300)}`;
    await leave("needs you", text, true);
    return { message: say(`markscheme: NOT VERIFIED. ${text} The agent was not sent back for that.${history}${openGap}`, result.warnings) };
  }
  if (!isRefuted && (state.unprovenAsked || takenBack || takesBack(message))) {
    const why = state.unprovenAsked ? "The agent was asked once and may finish; treat these as unchecked." : "The agent took back what was refused, so it was not sent back; treat these as unchecked.";
    await leave("needs you", `Claims could not be proved: ${clip(failures.join("; "), 300)}`, true);
    return { message: say(`markscheme: NOT VERIFIED. Still unproven: ${clip(failures.join("; "), 400)}. ${why}${history}${openGap}`, result.warnings) };
  }

  let verdictOfGovernor: ReturnType<Governor> | undefined;
  try {
    verdictOfGovernor = deps.governor?.({ app: app.id, sessionId, request: state.loop ?? "", repo, blocks: state.blocks, rounds: state.rounds });
  } catch (err) {
    warnings.push(`loop governor failed (${err instanceof Error ? err.message : "error"})`);
  }
  if (verdictOfGovernor?.action === "stop") state.stopped = true;

  if (state.stopped || state.blocks >= MAX_BLOCKS) {
    const why = state.stopped ? clip(verdictOfGovernor?.message ?? "The loop is not converging.", 300) : `It was sent back ${state.blocks} times.`;
    const text = `NOT DONE: ${clip(failures.join("; "), 400)}`;
    await leave("needs you", `${text}. ${why}`, true);
    return { message: say(`markscheme: ${text}. ${why} markscheme has stopped blocking; this needs you.${history}`, result.warnings) };
  }

  state.blocks += 1;
  if (!isRefuted) state.unprovenAsked = true;
  const file = join(repo, HANDBACK_DIR, handbackName(sessionId));
  let reason = isRefuted ? refutedReason(result, file) : unprovenReason(result, file);
  if (verdictOfGovernor && verdictOfGovernor.action !== "continue") {
    reason = `[markscheme] Loop governor: ${verdictOfGovernor.action} before another attempt. ${clip(verdictOfGovernor.message, 3000)}\n\n${reason}`;
  }
  if (owing) reason += `\n\nAlso open from earlier in this session. ${owing} Fix it, or withdraw it in words.`;
  await leave("sent back", `Sent back (${state.blocks} of ${MAX_BLOCKS}): ${clip(failures.join("; "), 300)}`, true);
  return { block: reason, message: say(`markscheme: ${isRefuted ? "refuted" : "unproven"}, agent sent back (${state.blocks} of ${MAX_BLOCKS}, checker ${checkerName(result)}).${history}`, result.warnings) };
}
