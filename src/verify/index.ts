// The done check: an independent checker tries to prove or refute each claim in a handback, and markscheme replays its
// proofs. runDoneCheck is the one entry point for the command line, the stop hook and the MCP server.
//
// Limits: stored verdicts are plain files that the user, and so an agent running as the user, can write. A stored
// verdict is reused only for the same claims, repository state and checker settings (see repoFingerprint for what the
// state covers). The checker's work and the replays run in copies, with the network closed
// where the system can do that (wall.ts). The user's files are not closed to them.

import { createHash } from "node:crypto";
import { statSync, writeFileSync } from "node:fs";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { findBinary } from "../agents/program.ts";
import type { AgentAdapter, AgentResult, Lab } from "../agents/types.ts";
import { UsageError } from "../errors.ts";
import type { postVerdict as PostVerdict } from "../runstate/index.ts";
import type { RunStore } from "../runstate/types.ts";
import { redactTyped, secretValues } from "../secrets.ts";
import type { CliIo, CommandHandler } from "../types.ts";
import { cleanOneLine, stripUnsafeChars } from "../util/text.ts";
import { HARNESS_VERSION } from "../version.ts";
import { whyRefused } from "./bounds.ts";
import { buildBrief, buildSecondBrief, NOT_READ, parseFindings, type FailedProof, type ParsedFindings } from "./brief.ts";
import { checkerEnvironment, environmentKey, projectEnvironment, type ProjectEnvironment } from "./environment.ts";
import { DEFAULT_PROOF_TIMEOUT_MS, refusalsIn, shellGuard } from "./guard.ts";
import { normaliseHandback } from "./handback.ts";
import { clearHolder, COPY_VARIABLE, makeHolder, stopLeftovers, sweepHolders, temporaryOf } from "./holder.ts";
import { redactResult } from "./redact.ts";
import { LOG_FILE, SESSION_LOG } from "./session-log.ts";
import { claimFingerprint, DEFAULT_TIMEOUT_MS, mergeSecondLook, REPLAY_TROUBLE, settleFindings } from "./settle.ts";
import type { CheckerInfo, ClaimResult, HandbackInput, Verdict, VerifyResult } from "./types.ts";
import { findWall, type FoundWall } from "./wall.ts";
import { copyRepo, enclosingRepository, onInterrupt, pathSpellings, repoEnv, repoFingerprint, replacePaths, tooBroadToCheck, type RepoCopy } from "./workspace.ts";

export { repoFingerprint };

type Env = Record<string, string | undefined>;

export interface CheckerChoice {
  adapter: AgentAdapter;
  model?: string;
  independence: CheckerInfo["independence"];
}
export type PickFn = (opts: { env: Env; spec?: string; builderLab?: Lab; adapters?: AgentAdapter[]; avoid?: readonly string[]; refuseFake?: boolean }) => Promise<{ candidates: CheckerChoice[]; skipped: { id: string; reason: string }[] }>;

export interface DoneCheckOptions {
  repo: string;
  env: Env;
  /** Holds the project's own variables, for the checker's shell and the proofs. Left out, `env`. */
  proofEnv?: Env;
  spec?: string;
  model?: string;
  effort?: string;
  builderLab?: Lab;
  /** Checker and replays together. Default 10 minutes. */
  timeoutMs?: number;
  /** The builder's final message: its claims are read out by the checker and checked too. */
  finalMessage?: string;
  /**
   * The commands the builder ran, as its app recorded them, written by formatSessionLog (session-log.ts). The checker
   * and the proofs can read it, so that what was done on the outside is judged without doing it again.
   */
  sessionLog?: string;
  /** What closes the network to the check. Looked for when it is left out. */
  wall?: FoundWall;
  signal?: AbortSignal;
  adapters?: AgentAdapter[];
  /** Set by the stop hook and the MCP server, where the stand-in checker for tests must never run. */
  refuseFake?: boolean;
  /** Checks again even when there is a stored verdict, and stores the new one. */
  fresh?: boolean;
  /** null: post nothing. Left out: the store the environment names. */
  store?: RunStore | null;
  cacheDir?: string;
  /** Replaced in tests. */
  pick?: PickFn;
  post?: typeof PostVerdict;
}

const SAME_LAB = "the checker is not known to come from a different lab than the builder: it is a fresh session";
const REUSED =
  "reused the stored verdict for the same claims and repository state; installed packages (node_modules, virtual environments) were not compared (--fresh checks again)";

const NO_CHECKER: CheckerInfo = { id: "none", lab: "other", model: null, independence: "none" };
const MAX_ATTEMPTS = 2;
const MIN_SECOND_LOOK_MS = 15_000;

const message = (err: unknown): string => cleanOneLine(err instanceof Error ? err.message : String(err)).slice(0, 300);

function notChecked(input: HandbackInput, reason: string, fingerprint: string, warnings: string[], ms: number): VerifyResult {
  return {
    schema: "markscheme.verify/v1",
    verdict: "skipped",
    claims: input.claims.map((c): ClaimResult => ({ text: c.text, verdict: "skipped", evidence: `Not checked: ${reason}.`, checker: "none", proofs: [] })),
    summary: `Not checked: ${reason}.`,
    checker: NO_CHECKER,
    usage: { ms: Math.round(ms), input_tokens: 0, output_tokens: 0 },
    fingerprint,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Stored verdicts
// ---------------------------------------------------------------------------

interface Stored {
  result: VerifyResult;
  /** Run ids the verdict has been posted to. */
  posted: string[];
  /** False when the checker's lab was not known, so that independence is never claimed for it later. */
  labKnown?: boolean;
}

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

/** A change to the brief changes what a verdict means, so it is part of the key. */
const briefVersion = (): string =>
  [undefined, "x"].map((finalMessage) => JSON.stringify(buildBrief({ task: "x", claims: [], files_changed: [], commands_run: [] }, { disposable: true, finalMessage, withheld: ["X"], sessionLog: true }))).join("");

/** The checker the user's own config names. A change there must not bring back a verdict from the old checker. */
async function configuredChecker(env: Env): Promise<string> {
  const { loadUserConfig } = await import("../agents/config.ts");
  try {
    return loadUserConfig(env).checker ?? "auto";
  } catch {
    return "auto";
  }
}

/** A program or command named for one check. Its verdict is not the usual checker's, even under the same name. */
async function programsNamed(env: Env): Promise<string[]> {
  const variables = await import("../agents/variables.ts");
  return Object.values(variables).map((name) => env[name] ?? "");
}

async function cacheFile(opts: DoneCheckOptions, project: ProjectEnvironment, repo: string, fingerprint: string, warnings: string[]): Promise<string | undefined> {
  let dir: string;
  if (opts.cacheDir !== undefined) dir = resolve(opts.cacheDir);
  else {
    const home = opts.env.MARKSCHEME_HOME?.trim() || join(opts.env.HOME?.trim() || homedir(), ".markscheme");
    dir = join(resolve(home), "verdicts");
  }
  if (pathSpellings(repo).some((root) => inside(root, dir))) {
    // Files in the repository are the builder's to write, a forged verdict among them.
    warnings.push("verdicts are not stored: the verdict folder is inside the repository");
    return undefined;
  }
  const key = createHash("sha256")
    .update(JSON.stringify([HARNESS_VERSION, briefVersion(), fingerprint, opts.spec ?? opts.env.MARKSCHEME_CHECKER ?? (await configuredChecker(opts.env)), opts.model ?? null, opts.effort ?? null, await programsNamed(opts.env), environmentKey(project, opts.proofEnv ?? opts.env), ...(opts.sessionLog === undefined ? [] : [createHash("sha256").update(opts.sessionLog).digest("hex")])]))
    .digest("hex");
  return join(dir, `${key}.json`);
}

async function readStored(path: string, fingerprint: string): Promise<Stored | undefined> {
  try {
    if ((await stat(path)).size > 4 * 1024 * 1024) return undefined;
    const stored = JSON.parse(await readFile(path, "utf8")) as Stored;
    const r = stored.result;
    const usable = r?.schema === "markscheme.verify/v1" && r.fingerprint === fingerprint && ["verified", "refuted"].includes(r.verdict)
      && Array.isArray(r.claims) && Array.isArray(r.warnings) && typeof r.summary === "string" && typeof r.checker?.id === "string";
    return usable ? { result: r, posted: Array.isArray(stored.posted) ? stored.posted : [], labKnown: stored.labKnown === true } : undefined;
  } catch {
    return undefined;
  }
}

async function writeStored(path: string, stored: Stored): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  const part = `${path}.${process.pid}.part`;
  await writeFile(part, JSON.stringify(stored), { mode: 0o600 });
  await rename(part, path);
}

// ---------------------------------------------------------------------------
// Run state
// ---------------------------------------------------------------------------

/** Posts the verdict and returns the run it went to. A failure is a warning and nothing else. */
async function postRun(opts: DoneCheckOptions, repo: string, input: HandbackInput, result: VerifyResult): Promise<string | undefined> {
  if (opts.store === null) return undefined;
  try {
    let { store, post } = opts;
    const runstate = await import("../runstate/index.ts");
    store ??= runstate.openRunStore(opts.env);
    post ??= runstate.postVerdict;
    // With no run to belong to, the check is the whole run and nobody will update it again, so it is finished here.
    const status = input.run_id === undefined ? runstate.finalStatus(input, result) : {};
    const posted = await post(store, input.run_id, result, input, { repo, ...status });
    result.warnings.push(...posted.warnings);
    return posted.runId;
  } catch (err) {
    result.warnings.push(`run state not posted: ${message(err)}`);
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

async function pickDefault(opts: Parameters<PickFn>[0]): ReturnType<PickFn> {
  return (await import("../agents/index.ts")).pickCheckers(opts);
}

/** The app we run inside says which lab built this. The builder's own word counts only when no app has left a mark. */
async function labFrom(input: HandbackInput, env: Env): Promise<Lab | undefined> {
  const { detectHostLab, labOf } = await import("../agents/index.ts");
  const { builder } = input;
  return detectHostLab(env) ?? builder?.lab ?? labOf(builder?.model) ?? labOf(builder?.agent);
}

/** A stored verdict as it stands for whoever asks now. */
async function reuse(stored: Stored, builderLab: Lab | undefined, ms: number): Promise<VerifyResult> {
  const { independenceOf } = await import("../agents/index.ts");
  const { result } = stored;
  const independence = independenceOf({ lab: result.checker.lab, labKnown: stored.labKnown !== false }, builderLab);
  return {
    ...result,
    checker: { ...result.checker, independence },
    usage: { ms, input_tokens: 0, output_tokens: 0 },
    warnings: [...result.warnings.filter((w) => w !== SAME_LAB), ...(independence === "same-lab-fresh-session" ? [SAME_LAB] : []), REUSED],
  };
}

/** After a checker is told to stop, how long to wait for it: its folder is removed next. */
const STOP_WAIT_MS = 4000;

/** Runs the checker, and gives up on it (stopping it, but not the whole check) a little after its own time limit. */
async function ask(adapter: AgentAdapter, request: Parameters<AgentAdapter["run"]>[0], limitMs: number, abort: AbortSignal): Promise<AgentResult> {
  const one = new AbortController();
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  let stop: (() => void) | undefined;
  const running = (async () => adapter.run({ ...request, signal: one.signal }))();
  const gaveUp = new Promise<AgentResult>((done) => {
    const giveUp = (reason: string): void => {
      one.abort();
      const answer = (): void => done({ status: "error", reason, ms: Date.now() - started });
      setTimeout(answer, STOP_WAIT_MS).unref();
      running.then(answer, answer);
    };
    stop = () => giveUp("the check was interrupted");
    abort.addEventListener("abort", stop, { once: true });
    timer = setTimeout(() => giveUp("the checker did not answer in time"), limitMs + 10_000);
  });
  try {
    const first = await Promise.race([running, gaveUp]);
    return one.signal.aborted ? await gaveUp : first;
  } catch (err) {
    return { status: "error", reason: message(err), ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
    if (stop) abort.removeEventListener("abort", stop);
  }
}

interface Checked {
  parsed: ParsedFindings;
  checker: CheckerInfo;
  labKnown: boolean;
  dirs: string[];
  candidate: CheckerChoice;
}

/** The checker's words for something that markscheme would not run for it. */
const SAYS_REFUSED = /markscheme (?:did not run|refused|would not|does not (?:run|allow))|\bnot (?:allowed|permitted) to run\b|\b(?:refused|declined|blocked) to run\b|act on the outside/i;

/**
 * What markscheme would not run for the checker is a limit of markscheme's, and never the checker's word that a claim
 * cannot be checked. Such claims are asked about again, and are plain "unproven" if that does not help.
 */
function withoutRefusals(parsed: ParsedFindings, refusals: readonly string[]): { parsed: ParsedFindings; refused: Set<number> } {
  const refused = new Set<number>();
  if (refusals.length === 0) return { parsed, refused };
  const findings = parsed.findings.map((f) => {
    if (f.verdict !== "unproven" || !(f.cannot_check || SAYS_REFUSED.test(f.reason))) return f;
    refused.add(f.claim);
    return { claim: f.claim, verdict: f.verdict, proofs: f.proofs, reason: `markscheme did not run a command that the checker wanted: ${whyRefused(refusals.join("; ").slice(0, 300))}. The checker's words: ${f.reason}` };
  });
  return { parsed: { ...parsed, findings }, refused };
}

/** Claims the checker passed over, or decided on with no proof that held when it was run again, or that `refused` names. The same for a gap in the task. */
function failedProofs(parsed: ParsedFindings, result: VerifyResult, refused: ReadonlySet<number> = new Set()): { claims: FailedProof[]; task?: string } {
  const settled = [...result.claims, ...(result.carried ?? [])];
  const decided = parsed.findings.flatMap((f): FailedProof[] => {
    const text = parsed.claims[f.claim]!.text;
    const now = settled.find((c) => c.text === text);
    return (f.verdict !== "unproven" || refused.has(f.claim)) && now?.verdict === "unproven" && !now.withheld && !now.cannot_check && !("withdrawn" in now) ? [{ claim: f.claim, text, why: now.evidence }] : [];
  });
  const found = new Set(parsed.findings.map((f) => f.claim));
  const passedOver = parsed.claims.flatMap(({ text }, claim): FailedProof[] => {
    const now = found.has(claim) || NOT_READ.test(text) ? undefined : result.claims.find((c) => c.text === text && !c.implicit);
    return now?.verdict === "unproven" ? [{ claim, text, why: now.evidence }] : [];
  });
  const claims = [...decided, ...passedOver].sort((a, b) => a.claim - b.claim);
  const lostGap = parsed.task?.verdict === "not_done" && result.task_check?.state === "unknown" && !result.task_check.withheld;
  return { claims, ...(lostGap ? { task: `The earlier checker said the task is not done, but its proof did not hold. Its reason: ${parsed.task!.reason}` } : {}) };
}

export async function runDoneCheck(input: HandbackInput, opts: DoneCheckOptions): Promise<VerifyResult> {
  const started = performance.now();
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const repo = resolve(opts.repo);
  try {
    if (!statSync(repo).isDirectory()) throw new Error("not a folder");
  } catch {
    throw new UsageError(`the repository ${cleanOneLine(opts.repo).slice(0, 300)} is not a folder`);
  }
  // Refused before the fingerprint, which would otherwise read the whole of it.
  if (tooBroadToCheck(repo)) throw new UsageError("the repository is the home folder or holds it: point --repo at the project");
  const warnings: string[] = [];
  const usage = { ms: 0, input_tokens: 0, output_tokens: 0 };
  const state = repoFingerprint(repo);
  const fingerprint = claimFingerprint(input, state, opts.finalMessage);
  const elapsed = (): number => Math.round(performance.now() - started);

  const done = async (raw: VerifyResult): Promise<VerifyResult & { run_id?: string }> => {
    const result = redactResult(raw, { ...opts.proofEnv, ...opts.env });
    const runId = await postRun(opts, repo, input, result);
    return runId === undefined ? result : { ...result, run_id: runId };
  };
  const skip = (reason: string): Promise<VerifyResult> => done({ ...notChecked(input, reason, fingerprint, warnings, elapsed()), usage: { ...usage, ms: elapsed() } });

  if (input.claims.length === 0 && !input.task && opts.finalMessage === undefined) {
    const empty = await settleFindings({ input, findings: [], repo, checker: NO_CHECKER, fingerprint, usage: { ...usage, ms: elapsed() } });
    return done(empty);
  }
  if (opts.spec === "none") return skip("no checker was asked for");

  const builderLab = opts.builderLab ?? (await labFrom(input, opts.env));
  const project = projectEnvironment(opts.proofEnv ?? opts.env, repo, opts.env);
  const stored = await cacheFile(opts, project, repo, fingerprint, warnings);
  const earlier = stored && !opts.fresh ? await readStored(stored, fingerprint) : undefined;
  if (stored && earlier) {
    const result = await reuse(earlier, builderLab, elapsed());
    const known = input.run_id === undefined ? earlier.posted.length > 0 : earlier.posted.includes(input.run_id);
    if (known) return result;
    const posted = await done(result);
    if (posted.run_id !== undefined) await writeStored(stored, { ...earlier, posted: [...earlier.posted, posted.run_id] }).catch(() => {});
    return posted;
  }

  const abort = new AbortController();
  const stop = (): void => abort.abort();
  opts.signal?.addEventListener("abort", stop, { once: true });
  if (opts.signal?.aborted) stop();
  const forgetStop = onInterrupt(stop);
  // One folder for the checker's copies, so that the environment can point into it before the copy exists.
  sweepHolders();
  const holder = makeHolder();
  const forgetHolder = onInterrupt(() => clearHolder(holder));
  const forgetLeftovers = onInterrupt(() => stopLeftovers(holder));
  let checked: Checked | undefined;
  const reasons: string[] = [];
  try {
    const root = join(holder, "copy");
    const env = repoEnv(checkerEnvironment(opts.env, project), pathSpellings(repo), join(root, basename(await realpath(repo))));
    delete env[SESSION_LOG];
    env[COPY_VARIABLE] = basename(holder);
    if (opts.sessionLog !== undefined) env[SESSION_LOG] = join(root, LOG_FILE);
    const found = opts.wall ?? (await findWall(opts.env, { avoid: pathSpellings(repo) }));
    const limits = found.wall?.closes === "machine" ? {} : { reaches: found.wall ? "machine" as const : "all" as const };
    const refusals = join(holder, "refusals");
    const tmp = join(temporaryOf(holder), "t");
    await mkdir(tmp, { mode: 0o700 });
    const bash = findBinary("bash", opts.env, pathSpellings(repo));
    const guard = bash === undefined || process.platform === "win32" ? undefined : shellGuard(join(holder, "shell"), {
      bash, wall: found.wall, holder, tmp, refusals,
      limitMs: Math.max(DEFAULT_PROOF_TIMEOUT_MS, (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 5),
    });
    /** The copy for a checker, with the session log beside it. */
    const copyForChecker = async (): Promise<RepoCopy> => {
      const copy = await copyRepo(repo, { root, signal: abort.signal });
      const log = opts.sessionLog === undefined ? undefined : redactTyped(opts.sessionLog, secretValues({ ...opts.proofEnv, ...opts.env }));
      if (log !== undefined) writeFileSync(join(root, LOG_FILE), replacePaths(log, pathSpellings(repo), copy.dir), { mode: 0o600 });
      return copy;
    };
    // The builder can write anywhere in its own repository, so the checker's program must come from outside it.
    const outer = enclosingRepository(await realpath(repo));
    const avoid = [...pathSpellings(repo), ...(outer === undefined || tooBroadToCheck(outer) ? [] : pathSpellings(outer)), holder, temporaryOf(holder)];
    const picked = await (opts.pick ?? pickDefault)({
      env,
      ...(opts.spec === undefined ? {} : { spec: opts.spec }),
      ...(builderLab ? { builderLab } : {}),
      ...(opts.adapters ? { adapters: opts.adapters } : {}),
      ...(opts.refuseFake ? { refuseFake: true } : {}),
      avoid,
    });
    for (const s of picked.skipped) reasons.push(`${s.id}: ${cleanOneLine(s.reason).slice(0, 200)}`);
    // Worth saying when a missing checker changed who checked: with another lab's chosen, it did not.
    if (picked.candidates[0]?.independence !== "other-lab") warnings.push(...reasons.map((r) => `checker skipped, ${r}`));

    const { prompt, schema } = buildBrief(input, { disposable: true, ...limits, withheld: project.withheld, sessionLog: opts.sessionLog !== undefined, ...(opts.finalMessage === undefined ? {} : { finalMessage: opts.finalMessage }) });
    for (const candidate of picked.candidates.slice(0, MAX_ATTEMPTS)) {
      const left = deadline - Date.now();
      if (abort.signal.aborted || left <= 0) {
        reasons.push(abort.signal.aborted ? "the check was interrupted" : "the check ran out of time");
        break;
      }
      const failed = (why: string): void => {
        reasons.push(`${candidate.adapter.id}: ${why}`);
        warnings.push(`checker ${candidate.adapter.id} did not give a verdict: ${why}`);
      };
      let copy;
      try {
        copy = await copyForChecker();
      } catch (err) {
        failed(`the repository could not be copied (${message(err)})`);
        break;
      }
      try {
        warnings.push(...copy.warnings.filter((w) => !warnings.includes(w)));
        // Keep some of the time back for the replays.
        const budget = Math.max(1000, deadline - Date.now() - Math.min(120_000, (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 4));
        const model = opts.model ?? candidate.model;
        const answer = await ask(candidate.adapter, {
          prompt, schema, cwd: copy.dir, tools: "run", timeoutMs: budget, ...(guard ? { shellGuard: guard } : {}),
          ...(model === undefined ? {} : { model }),
          ...(opts.effort === undefined ? {} : { effort: opts.effort }),
        }, budget, abort.signal);
        if (answer.status !== "ok") {
          failed(cleanOneLine(answer.reason).slice(0, 300));
          continue;
        }
        usage.input_tokens += answer.usage?.inputTokens ?? 0;
        usage.output_tokens += answer.usage?.outputTokens ?? 0;
        let parsed: ParsedFindings;
        try {
          parsed = parseFindings(answer.json ?? answer.text, input, opts.finalMessage === undefined ? {} : { finalMessage: opts.finalMessage });
        } catch (err) {
          failed(message(err));
          continue;
        }
        warnings.push(...answer.notes.map((n) => cleanOneLine(n).slice(0, 300)));
        if (candidate.independence === "same-lab-fresh-session") warnings.push(SAME_LAB);
        checked = {
          parsed,
          checker: { id: candidate.adapter.id, lab: candidate.adapter.lab, model: answer.model, independence: candidate.independence },
          labKnown: (candidate.adapter as { labKnown?: boolean }).labKnown !== false,
          dirs: pathSpellings(copy.dir),
          candidate,
        };
        break;
      } finally {
        await copy.cleanup();
      }
    }

    if (!checked) return await skip(reasons.length > 0 ? `no checker could run (${reasons.join("; ")})` : "no checker is available");

    const { checker, candidate } = checked;
    const dirs = [...checked.dirs];
    const settle = (findings: ParsedFindings): Promise<VerifyResult> => settleFindings({
      input, repo, findings,
      warnings,
      checker,
      env: opts.env,
      ...(opts.proofEnv ? { proofEnv: opts.proofEnv } : {}),
      timeoutMs: Math.max(1000, deadline - Date.now()),
      checkerDirs: dirs,
      fingerprint,
      signal: abort.signal,
      wall: found,
      ...(opts.finalMessage === undefined ? {} : { finalMessage: opts.finalMessage }),
      ...(opts.sessionLog === undefined ? {} : { sessionLog: opts.sessionLog }),
    });

    /** What the checker says when asked again about the lost verdicts alone, or undefined when it could not be asked. */
    const askAgain = async (parsed: ParsedFindings, failed: ReturnType<typeof failedProofs>): Promise<ParsedFindings | undefined> => {
      const budget = Math.floor((deadline - Date.now()) * 0.6);
      if (abort.signal.aborted || budget < MIN_SECOND_LOOK_MS) return undefined;
      const { prompt, schema, asked } = buildSecondBrief(input, failed.claims, failed.task, project.withheld, opts.sessionLog !== undefined, limits);
      const copy = await copyForChecker();
      try {
        const model = opts.model ?? candidate.model;
        const answer = await ask(candidate.adapter, { prompt, schema, cwd: copy.dir, tools: "run", timeoutMs: budget, ...(guard ? { shellGuard: guard } : {}), ...(model === undefined ? {} : { model }), ...(opts.effort === undefined ? {} : { effort: opts.effort }) }, budget, abort.signal);
        if (answer.status !== "ok") return undefined;
        usage.input_tokens += answer.usage?.inputTokens ?? 0;
        usage.output_tokens += answer.usage?.outputTokens ?? 0;
        const second = parseFindings(answer.json ?? answer.text, asked);
        dirs.push(...pathSpellings(copy.dir));
        const standing = new Map(failed.claims.flatMap((f, at) => (parsed.standing.has(f.claim) ? [[at, parsed.standing.get(f.claim)!] as const] : [])));
        return { ...second, claims: failed.claims.map((f) => parsed.claims[f.claim]!), standing, claimedWhole: parsed.claimedWhole };
      } finally {
        await copy.cleanup();
      }
    };

    const first = withoutRefusals(checked.parsed, refusalsIn(refusals));
    let settled = await settle(first.parsed);
    const failed = failedProofs(first.parsed, settled, first.refused);
    // Not when a proof could not be run here at all: a second one would meet the same trouble.
    if ((failed.claims.length > 0 || failed.task !== undefined) && !settled.warnings.some((w) => w.startsWith(REPLAY_TROUBLE))) {
      const second = await askAgain(first.parsed, failed).catch(() => undefined);
      if (second) {
        settled = mergeSecondLook(settled, await settle(withoutRefusals(second, refusalsIn(refusals)).parsed), failed.task !== undefined);
        // Called false at first, so it is not let go because that could not be shown.
        const doubted = first.parsed.findings.filter((f) => f.verdict === "refuted").map((f) => first.parsed.claims[f.claim]!.text);
        for (const claim of [...settled.claims, ...(settled.carried ?? [])]) if (doubted.includes(claim.text)) delete claim.cannot_check;
      } else settled.warnings.push("a claim or the task was left open, and the checker could not be asked again");
    }
    const result: VerifyResult = { ...settled, usage: { ...usage, ms: elapsed() } };
    if (abort.signal.aborted) return await skip("the check was interrupted");

    // An unproven claim may only have lacked a tool or a service, so it is asked again next time.
    let keep = result.verdict !== "unproven" && !result.task_check?.doubt && !result.task_check?.withheld && !result.warnings.some((w) => w.startsWith(REPLAY_TROUBLE)) && [...result.claims, ...(result.carried ?? [])].every((c) => !c.withheld && c.proofs.every((p) => p.replay !== "timeout"));
    if (repoFingerprint(repo) !== state) {
      result.warnings.push("the repository changed while it was being checked, so this verdict is not stored");
      keep = false;
    }
    const posted = await done(result);
    if (stored && keep) {
      const { run_id: runId, ...rest } = posted;
      await writeStored(stored, { result: rest, posted: runId === undefined ? [] : [runId], labKnown: checked.labKnown }).catch((err: unknown) => posted.warnings.push(`the verdict was not stored: ${message(err)}`));
    }
    return posted;
  } finally {
    opts.signal?.removeEventListener("abort", stop);
    stopLeftovers(holder);
    forgetLeftovers();
    for (const folder of [holder, temporaryOf(holder)]) await rm(folder, { recursive: true, force: true });
    forgetHolder();
    forgetStop();
  }
}

// ---------------------------------------------------------------------------
// markscheme verify
// ---------------------------------------------------------------------------

const HELP = `Usage: markscheme verify --handback <file.json | -> [--repo <dir>] [--checker auto|claude|codex|gemini|antigravity|generic|none]
                         [--model <m>] [--effort <e>] [--builder-lab anthropic|openai|google|other] [--run-id <id>]
                         [--timeout <seconds>] [--fresh] [--json]

An independent checker tries to prove or refute each claim in the handback by running things in a copy of the
repository, and markscheme runs its proofs again. A handback is {"task": "...", "claims": ["..."]}, with optional
files_changed, commands_run and builder, or a markscheme.handback/v1 record.

A verified or refuted verdict is reused while the claims and the repository stay the same, though installed packages
are not compared. --fresh checks again.

Exit codes: 0 verified; 1 refuted or unproven; 2 usage error; 3 skipped (no checker ran).
`;

const MAX_HANDBACK_BYTES = 1024 * 1024;
const LABS: readonly Lab[] = ["anthropic", "openai", "google", "other"];

export const exitCodeFor = (verdict: Verdict): number => (verdict === "verified" ? 0 : verdict === "skipped" ? 3 : 1);

async function readHandbackText(source: string, cwd: string): Promise<string> {
  if (source === "-") {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += (chunk as Buffer).length;
      if (size > MAX_HANDBACK_BYTES) throw new UsageError("the handback is larger than 1 MB");
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const path = resolve(cwd, source);
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new UsageError(`${source} is not a file`);
    if (info.size > MAX_HANDBACK_BYTES) throw new UsageError("the handback is larger than 1 MB");
    return await readFile(path, "utf8");
  } catch (err) {
    if (err instanceof UsageError) throw err;
    throw new UsageError(`cannot read the handback ${source} (${(err as NodeJS.ErrnoException).code ?? "unknown error"})`);
  }
}

/** Claims, reasons and output are model text: one cleaned line each, so none of it can drive the terminal. */
const line = (text: string, max: number): string => {
  const clean = cleanOneLine(text);
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
};

export function renderResult(result: VerifyResult & { run_id?: string }): string {
  // Open about what is left, or not asked: the claims stand, so "refuted" alone would call the builder a liar.
  const onlyUnfinished = result.verdict === "refuted" && result.claims.length > 1 && result.claims.every((c) => c.implicit || c.verdict === "verified");
  const out = [`markscheme verify: ${onlyUnfinished ? "NOT FINISHED" : result.verdict.toUpperCase()}`, line(result.summary, 1000), ""];
  for (const claim of result.claims) {
    out.push(claim.implicit && claim.verdict === "refuted" ? "  not done  The task as stated" : `  ${claim.verdict.padEnd(9)} ${line(claim.text, 300)}${claim.implicit ? " (checked though not claimed)" : ""}`);
    if (claim.verdict === "skipped") continue;
    if (claim.verdict !== "verified") out.push(`            ${line(claim.evidence, 700)}`);
    const proof = claim.proofs.find((p) => p.replay === "reproduced");
    if (!proof) continue;
    out.push(`            $ ${line(proof.command, 300)}  (exit ${proof.replay_exit_code ?? proof.exit_code})`);
    if (claim.verdict === "refuted") {
      const printed = stripUnsafeChars(proof.replay_output ?? "").trim().split("\n").slice(-6);
      for (const l of printed) if (l) out.push(`            | ${line(l, 200)}`);
    }
  }
  const { checker, usage } = result;
  if (result.claims.length > 0) out.push("");
  const who = checker.id === "none" ? "none" : `${checker.id}${checker.model ? ` ${line(checker.model, 80)}` : ""} (${checker.independence})`;
  out.push(`checker: ${who}; ${Math.round(usage.ms / 1000)} s, ${usage.input_tokens} tokens in, ${usage.output_tokens} out`);
  if (result.run_id) out.push(`run: ${line(result.run_id, 100)}`);
  for (const warning of result.warnings) out.push(`warning: ${line(warning, 500)}`);
  return `${out.join("\n")}\n`;
}

export const cmdVerify: CommandHandler = async (args: string[], io: CliIo): Promise<number> => {
  const { values } = parseArgs({
    args,
    options: {
      handback: { type: "string" },
      repo: { type: "string" },
      checker: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      "builder-lab": { type: "string" },
      "run-id": { type: "string" },
      timeout: { type: "string" },
      fresh: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) {
    io.stdout(HELP);
    return 0;
  }
  if (values.handback === undefined) throw new UsageError("verify needs --handback <file.json | ->");
  const builderLab = values["builder-lab"];
  if (builderLab !== undefined && !LABS.includes(builderLab as Lab)) throw new UsageError(`--builder-lab must be one of ${LABS.join(", ")}`);
  const seconds = values.timeout === undefined ? undefined : Number(values.timeout);
  if (seconds !== undefined && !(Number.isFinite(seconds) && seconds >= 1 && seconds <= 86_400)) throw new UsageError("--timeout must be a number of seconds from 1 to 86400");

  const text = await readHandbackText(values.handback, io.cwd);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new UsageError(`the handback is not valid JSON (${message(err)})`);
  }
  const { handback, warnings } = normaliseHandback(raw);
  if (values["run-id"] !== undefined) handback.run_id = values["run-id"];

  // A checker that runs this command would otherwise start a checker of its own, and so on.
  const nested = io.env.MARKSCHEME_CHECKING === "1" && values.checker !== "fake" && values.checker !== "none";
  const result = await runDoneCheck(handback, {
    repo: resolve(io.cwd, values.repo ?? "."),
    env: io.env,
    ...(nested ? { spec: "none", store: null } : values.checker === undefined || values.checker === "auto" ? {} : { spec: values.checker }),
    ...(values.model === undefined ? {} : { model: values.model }),
    ...(values.effort === undefined ? {} : { effort: values.effort }),
    ...(values.fresh ? { fresh: true } : {}),
    ...(builderLab === undefined ? {} : { builderLab: builderLab as Lab }),
    ...(seconds === undefined ? {} : { timeoutMs: seconds * 1000 }),
  });
  if (nested) result.warnings.push("this command was run by a checker (MARKSCHEME_CHECKING is set), which may not start another");
  result.warnings.unshift(...warnings);
  io.stdout(values.json ? `${JSON.stringify(result, null, 2)}\n` : renderResult(result));
  return exitCodeFor(result.verdict);
};
