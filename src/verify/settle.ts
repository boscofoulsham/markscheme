// Turns a checker's findings into verdicts. markscheme runs every proof itself, each command in its own fresh copy of
// the repository, and a verdict stands only when a proof reproduces. No model is asked anything here.
//
// Limits: a reproduced proof shows the command behaves as the checker said, not that the command tests the claim: that
// judgement is the checker's. Proof commands run as the user in a copy, with the network closed where the system can do
// that (wall.ts), and they can still read and write the user's files. Installed tools are whatever this machine has.
// Two identical proof commands are run once.

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configPath } from "../agents/config.ts";
import { redactTyped, secretValues } from "../secrets.ts";
import { cleanOneLine, stripUnsafeChars } from "../util/text.ts";
import { parseFindings, type ParsedFindings, type Standing, type TaskFinding } from "./brief.ts";
import { wholeOutput } from "./connection.ts";
import { namesIn, projectEnvironment, standIn, takesAway, withheldNote } from "./environment.ts";
import { boundsOf, whyRefused, type Bounds } from "./bounds.ts";
import { DEFAULT_PROOF_TIMEOUT_MS } from "./guard.ts";
import { stopLeftovers, temporaryOf } from "./holder.ts";
import { ownRun, passOnRecord } from "./record.ts";
import { fakeProofReason, judgeReplay, lacked, outputContains, runCommand, type CommandOutcome } from "./replay.ts";
import { LOG_FILE, SESSION_LOG, withoutTyped, type SessionCommand } from "./session-log.ts";
import { skippedItself } from "./skips.ts";
import type { CarriedClaim, CheckerFinding, CheckerInfo, ClaimInput, ClaimResult, HandbackInput, Proof, ReplayedProof, TaskCheck, Verdict, VerifyResult } from "./types.ts";
import { findWall, missingNote, needsClosed, notCovered, notCoveredNote, socketsToClose, type FoundWall } from "./wall.ts";
import { copyRepo, onInterrupt, pathSpellings, repoEnv, repoFingerprint, replacePaths } from "./workspace.ts";

type Env = Record<string, string | undefined>;

export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
/** Starts a warning that means a proof could not be run for a reason of this machine's, so nothing is worth storing. */
export const REPLAY_TROUBLE = "replay incomplete";
export const TASK_CLAIM = "The task as stated is done";

const MAX_EVIDENCE = 2000;
const MAX_REPLAY_OUTPUT = 1500;
const PLACE = "<repo>";

export interface SettleOptions {
  input: HandbackInput;
  /** A parsed answer (parseFindings), a list of findings, or the checker's raw answer. */
  findings: unknown;
  /** With a list of findings: the claims it numbers, when they are more than the handback's. */
  claims?: ClaimInput[];
  /** With a list of findings: the checker's answer about the task. */
  task?: TaskFinding | null;
  repo: string;
  /** Left out, the findings are marked self-reported: nothing is known about who wrote them. */
  checker?: CheckerInfo;
  env?: Env;
  /** Holds the project's own variables, when `env` does not. What of it a proof gets: environment.ts. */
  proofEnv?: Env;
  /** All replays together. */
  timeoutMs?: number;
  proofTimeoutMs?: number;
  signal?: AbortSignal;
  finalMessage?: string;
  /** Where the checker worked: a proof that names it is pointed at the replay copy. */
  checkerDirs?: string[];
  /** The commands the builder ran, as its app recorded them (session-log.ts). Proofs can read it, at $MARKSCHEME_SESSION_LOG. */
  sessionLog?: string;
  /** The same commands as a list, for a pass that is on record (record.ts). */
  ran?: readonly SessionCommand[];
  /** What closes the network to proofs. Looked for when it is left out. */
  wall?: FoundWall;
  usage?: VerifyResult["usage"];
  warnings?: string[];
  fingerprint?: string;
}

/** The claims asked about and the exact state of the repository they were made about. */
export function claimFingerprint(input: HandbackInput, repoState: string, finalMessage?: string): string {
  return createHash("sha256").update(JSON.stringify(["markscheme.verify/v1", input.task, input.claims, finalMessage ?? null, repoState, ...(input.workdir ? [input.workdir] : []), ...(input.background ? [{ background: input.background }] : [])])).digest("hex");
}

export function rollUp(claims: ReadonlyArray<{ verdict: Verdict }>): Verdict {
  if (claims.some((c) => c.verdict === "refuted")) return "refuted";
  return claims.length > 0 && claims.every((c) => c.verdict === "verified") ? "verified" : "unproven";
}

function summarise(claims: ClaimResult[], gap?: string): string {
  if (claims.length === 0) return "Unproven: nothing was claimed, so nothing was proved.";
  const stated = claims.filter((c) => !c.implicit);
  if (stated.length === 0 && claims[0]?.verdict === "unproven") return "Unproven: the task was said to be done, and that was not confirmed.";
  const count = (verdict: Verdict): number => stated.filter((c) => c.verdict === verdict).length;
  const [verified, refuted, unproven] = [count("verified"), count("refuted"), count("unproven")];
  const tail = `${verified} verified, ${unproven} unproven`;
  if (stated.length < claims.length) {
    if (stated.length > 0 && verified === stated.length) return `The claims are true, and the task is not finished: ${gap ?? "no reason was given"} (${verified} verified; the missing part was reproduced)`;
    return stated.length === 0 ? "Refuted: the task is not done, and nothing was claimed." : `Refuted: the task is not done; ${refuted} of ${stated.length} claim(s) shown to be false (${tail}).`;
  }
  if (refuted > 0) return `Refuted: ${refuted} of ${claims.length} claim(s) shown to be false (${tail}).`;
  if (unproven > 0) return `Unproven: ${unproven} of ${claims.length} claim(s) could not be proved (${verified} verified).`;
  return `Verified: ${claims.length} claim(s), each with a proof that reproduced.`;
}

function summaryOf(claims: ClaimResult[], task: TaskCheck | undefined): string {
  let rest = "";
  if (task?.state === "not_done" && !task.claimed_whole) rest = ` The task itself is not finished, and the builder did not say it was: ${task.gap}`;
  if (task?.doubt) rest = ` The checker also thinks the task is not finished, but its proof did not hold: ${task.doubt}`;
  return `${summarise(claims, task?.gap)}${rest}`;
}

const needsNote = (what: string): string => `not checked here: needs ${what}`;
const NEEDS_DOCKER = /\b(?:docker|podman|testcontainers|containers?)\b/i;

const NO_FINDING = "The checker gave no finding for this claim.";

/**
 * The first result with what a second look settled. Whatever the first look proved stands: only claims it left unproven,
 * and a task it could not settle, can change. `second` holds the claims and the task that were asked about again.
 */
export function mergeSecondLook(first: VerifyResult, second: VerifyResult, askedTask: boolean): VerifyResult {
  const better = <T extends ClaimResult>(old: T, from: readonly T[] | undefined): T => {
    const now = old.verdict === "unproven" && !old.implicit ? from?.find((c) => c.text === old.text && !c.implicit) : undefined;
    return now && (now.verdict !== "unproven" || now.cannot_check) ? now : old;
  };
  let claims = first.claims.map((c) => better(c, second.claims));
  const carried = first.carried?.map((c) => better(c, second.carried));
  let task = first.task_check;
  if (askedTask && task?.state === "unknown" && second.task_check && second.task_check.state !== "unknown") {
    task = { ...second.task_check, claimed_whole: task.claimed_whole, ...(task.left ? { left: task.left } : {}) };
    claims = [...claims.filter((c) => !c.implicit), ...second.claims.filter((c) => c.implicit)];
  }
  const passedOver = [...claims, ...(carried ?? [])].some((c) => c.evidence === NO_FINDING);
  const warnings = [...new Set([...first.warnings, ...second.warnings])].filter((w) => passedOver || !w.startsWith("the checker gave no finding"));
  return { ...first, claims, verdict: rollUp(claims), summary: summaryOf(claims, task), warnings, ...(task ? { task_check: task } : {}), ...(carried ? { carried } : {}) };
}

function readFindings(o: SettleOptions): ParsedFindings {
  const given = o.findings as Partial<ParsedFindings> | CheckerFinding[] | null;
  const extra = o.warnings ?? [];
  const already = (claims: ClaimInput[], findings: unknown, task: unknown, claimedWhole: boolean, warnings: string[], standing?: Map<number, Standing>): ParsedFindings => {
    // Checked again whoever parsed it, so that a caller cannot pass a shape replay would trip over.
    const parsed = parseFindings({ findings, task }, { ...o.input, claims });
    return { ...parsed, claimedWhole, ...(standing ? { standing } : {}), warnings: [...new Set([...warnings, ...parsed.warnings])] };
  };
  if (Array.isArray(given)) return already(o.claims ?? o.input.claims, given, o.task, o.finalMessage === undefined, extra);
  if (given && Array.isArray(given.warnings) && Array.isArray(given.claims)) return already(given.claims, given.findings, given.task, given.claimedWhole ?? o.finalMessage === undefined, [...extra, ...given.warnings], given.standing);
  const parsed = parseFindings(o.findings, o.input, o.finalMessage === undefined ? {} : { finalMessage: o.finalMessage });
  return { ...parsed, warnings: [...extra, ...parsed.warnings] };
}

function excerpt(output: string, quote: string): string {
  const at = quote === "" ? -1 : output.lastIndexOf(quote);
  const part = at < 0 ? output.slice(-MAX_REPLAY_OUTPUT) : output.slice(Math.max(0, at - 400), at + quote.length + 400);
  return stripUnsafeChars(part.slice(0, MAX_REPLAY_OUTPUT));
}

const TALLY = /\b(pass(ed|ing)?|fail(ed|ing|ures?)?|skip(ped)?|tests?|suites?|cancelled|pending|todo)\b/i;

/** The lines of an output, without what differs from run to run and without counts of tests. */
function steadyLines(output: string): Set<string> {
  const lines = stripUnsafeChars(output).split("\n").map((line) => {
    const steady = line.trim()
      .replace(/\d{4}-\d\d-\d\dT?|\d\d:\d\d(:\d\d)?([.,]\d+)?Z?|0x[\da-f]+/gi, "#")
      .replace(/(duration_ms|took|in)\s+[\d.]+/gi, "$1 #")
      .replace(/\b[\d.]+\s?(ms|s|secs?|seconds?|us|µs|ns)\b/g, "#");
    return TALLY.test(steady) ? steady.replace(/(\d+)(?=\s+[a-z]+)|(?<=[a-z]\s)(\d+)$/gi, "#") : steady;
  });
  return new Set(lines.filter((line) => line !== ""));
}

/** Runs proofs for one settlement. */
function replayer(o: SettleOptions, warnings: string[], wall: Bounds["wall"]) {
  const deadline = Date.now() + (o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const spellings = pathSpellings(o.repo);
  const known = [...spellings, ...(o.checkerDirs ?? [])];
  /** The checker's own copy of the log lay beside its folder. */
  const checkerLogs = (o.checkerDirs ?? []).map((dir) => join(dirname(dir), LOG_FILE));
  const memo = new Map<string, CommandOutcome>();
  const settings = o.env ?? process.env;
  const project = projectEnvironment(o.proofEnv ?? settings, o.repo, settings);
  for (const warning of project.warnings) if (!warnings.includes(warning)) warnings.push(warning);
  const values = o.proofEnv ?? settings;
  const log = o.sessionLog === undefined ? undefined : redactTyped(o.sessionLog, secretValues({ ...o.proofEnv, ...settings }));
  const trouble = (text: string): void => {
    const line = `${REPLAY_TROUBLE}: ${text}`;
    if (!warnings.includes(line)) warnings.push(line);
  };

  /**
   * `withDummies`: set these withheld variables to made-up values. `again`: run it anew though it has been run.
   * `untyped`: the session log is without the words that the builder typed. `whole`: nothing of its output is cut off.
   */
  async function outcomeOf(command: string, { withDummies = [], again = false, untyped = false, whole = false }: { withDummies?: readonly string[]; again?: boolean; untyped?: boolean; whole?: boolean } = {}): Promise<CommandOutcome | string> {
    const key = JSON.stringify([replacePaths(command, known, PLACE), withDummies, again, untyped, whole]);
    const seen = memo.get(key);
    if (seen) return seen;
    if (o.signal?.aborted) return "the check was interrupted";
    if (Date.now() >= deadline) return "the check ran out of time";
    let copy;
    try {
      copy = await copyRepo(o.repo, o.signal ? { signal: o.signal } : {});
    } catch (err) {
      return `the repository could not be copied (${cleanOneLine(err instanceof Error ? err.message : "error").slice(0, 200)})`;
    }
    const { root } = copy;
    const forget = onInterrupt(() => stopLeftovers(root));
    try {
      const left = deadline - Date.now();
      if (left <= 0) return "the check ran out of time";
      const env = repoEnv(project.env, copy.from, copy.dir);
      // Short, as the path of a socket may have about 100 characters.
      const tmp = join(temporaryOf(copy.root), copy.dir.endsWith("/t") ? "u" : "t");
      mkdirSync(tmp, { mode: 0o700 });
      Object.assign(env, { MARKSCHEME_CHECKING: "1", TMPDIR: tmp, TMP: tmp, TEMP: tmp });
      delete env[SESSION_LOG];
      const logFile = join(copy.root, LOG_FILE);
      if (log !== undefined) {
        // Its paths are changed like those of the command, or a proof that names one would not find it.
        writeFileSync(logFile, replacePaths(untyped ? withoutTyped(log) : log, known, copy.dir), { mode: 0o600 });
        env[SESSION_LOG] = logFile;
      }
      for (const name of withDummies) env[name] = standIn(values[name] ?? "");
      const line = replacePaths(replacePaths(command, checkerLogs, logFile), known, copy.dir);
      const behind = boundsOf(line, copy.dir, { wall, holder: root }, { env }).enclose(env);
      const ran = await runCommand(whole ? (wholeOutput(line) ?? line) : line, {
        cwd: copy.dir,
        env,
        behind,
        timeoutMs: Math.min(o.proofTimeoutMs ?? DEFAULT_PROOF_TIMEOUT_MS, left),
        ...(o.signal ? { signal: o.signal } : {}),
      });
      if (o.signal?.aborted) return "the check was interrupted";
      // The same words whichever folder the command ran in.
      const outcome = { ...ran, output: replacePaths(ran.output, [...known, ...pathSpellings(copy.dir)], PLACE) };
      memo.set(key, outcome);
      return outcome;
    } finally {
      stopLeftovers(root);
      forget();
      await copy.cleanup();
    }
  }

  /**
   * Whether a command does something else when these withheld variables have a value: it no longer ends as it did, or
   * what it printed is gone and something else is there instead. Undefined when that could not be tried.
   */
  async function changedBy(names: readonly string[], command: string, before: CommandOutcome, quote: string): Promise<boolean | undefined> {
    const after = await outcomeOf(command, { withDummies: names });
    if (typeof after === "string") return undefined;
    if (after.timedOut || after.exitCode !== before.exitCode || outputContains(after.output, quote) !== outputContains(before.output, quote)) return true;
    const [old, now] = [steadyLines(before.output), steadyLines(after.output)];
    const added = [...now].filter((line) => !old.has(line));
    if (added.length === 0 || [...old].every((line) => now.has(line))) return false;
    // Some output is new at every run, so only what comes back counts.
    const twice = await outcomeOf(command, { withDummies: names, again: true });
    if (typeof twice === "string") return undefined;
    const back = steadyLines(twice.output);
    return added.some((line) => back.has(line));
  }

  /** The withheld variables that a proof turns on. Those it names are the ones to report, and else they are found by halves. */
  async function turnsOn(command: string, ran: CommandOutcome, quote: string): Promise<string[]> {
    const named = namesIn(project.withheld, command, ran.output);
    if (project.withheld.length === 0 || ran.timedOut) return [];
    const changed = await changedBy(project.withheld, command, ran, quote);
    if (changed === undefined) return named;
    if (!changed) return [];
    if (named.length > 0) return named;
    let left = project.withheld;
    while (left.length > 1) {
      const half = left.slice(0, Math.ceil(left.length / 2));
      const other = left.slice(half.length);
      if (await changedBy(half, command, ran, quote)) left = half;
      else if (await changedBy(other, command, ran, quote)) left = other;
      else break;
    }
    return left;
  }

  /** Why a refutation that reproduced shows nothing: the project's own tests or checks passed in the session, or only skipped themselves here. */
  function showsNothing(command: string, output: string, exitCode: number | null, about: string): string | undefined {
    const run = ownRun(command, output, exitCode, o.repo);
    if (!run) return undefined;
    const line = (text: string): string => `"${cleanOneLine(redactTyped(text, secretValues({ ...o.proofEnv, ...settings }))).slice(0, 160)}"`;
    const pass = o.ran && passOnRecord(run, about, o.ran, o.repo);
    if (pass) return `On record: \`${cleanOneLine(pass.command).slice(0, 200)}\` passed in the session at ${new Date(pass.at).toISOString().slice(0, 16).replace("T", " ")} UTC (${line(pass.line)}), and no file of the project has changed since. Here, in a copy and away from your services, the same did not pass (${line(run.line)}). So this is not shown to be false`;
    const skipped = skippedItself(run, output, o.repo);
    return skipped && `not checked here: a test skips itself when something it needs is not there (${line(skipped)})`;
  }

  /**
   * `standing`: the first proof that holds. `withheld`: for a refutation, the variables kept back that the others turn
   * on. `closed`: what the others lacked that is closed to checks. `excused`: why the others show nothing, though they
   * reproduced.
   */
  async function replay(proofs: Proof[], supports: "verified" | "refuted", about: string): Promise<{ replayed: ReplayedProof[]; standing: number; notes: string[]; withheld: string[]; closed?: "Docker"; excused?: string; outside: boolean }> {
    const replayed: ReplayedProof[] = [];
    const withheld = new Set<string>();
    const notes: string[] = [];
    let standing = -1;
    let refused = 0;
    let closed: "Docker" | undefined;
    let excused: string | undefined;
    for (const proof of proofs) {
      const outside = boundsOf(replacePaths(proof.command, known, o.repo), o.repo, { wall, holder: "" }, { env: project.env });
      if (outside.refused !== undefined) {
        refused++;
        const why = `not run: ${whyRefused(outside.refused)}`;
        notes.push(why);
        replayed.push({ ...proof, replay: "not_run", replay_output: why });
        continue;
      }
      const gone = supports === "refuted" ? takesAway(proof.command, project.env) : undefined;
      const fake = fakeProofReason(proof) ?? (gone && !about.includes(gone) ? `the command takes away ${gone}, which the project has set, so its failure says nothing about the claim` : undefined);
      if (fake) {
        notes.push(`rejected: ${fake}`);
        replayed.push({ ...proof, replay: "not_run", replay_output: `rejected: ${fake}` });
        continue;
      }
      const ran = await outcomeOf(proof.command);
      if (typeof ran === "string") {
        trouble(ran);
        notes.push(ran);
        replayed.push({ ...proof, replay: "not_run", replay_output: ran });
        continue;
      }
      const quote = replacePaths(proof.output_contains, known, PLACE);
      let judged = judgeReplay({ ...proof, output_contains: quote }, ran, supports, o.repo);
      if (judged.replay === "reproduced" && log !== undefined && (proof.command.includes(SESSION_LOG) || checkerLogs.some((path) => proof.command.includes(path)))) {
        const real = await outcomeOf(proof.command, { untyped: true });
        if (supports === "refuted" && !/^\$ /m.test(log)) judged = { replay: "different", note: "the session log is empty, which proves nothing" };
        else if (typeof real === "string" || judgeReplay({ ...proof, output_contains: quote }, real, supports, o.repo).replay !== "reproduced") {
          judged = { replay: "different", note: "what it finds in the session log is words that the builder typed, and not what a program printed" };
        }
      }
      let output = ran.output;
      if (judged.replay === "reproduced" && supports === "refuted" && wholeOutput(proof.command) !== undefined) {
        const all = await outcomeOf(proof.command, { whole: true });
        const why = typeof all === "string" ? all : lacked(proof, all, supports, o.repo);
        if (why) judged = { replay: "different", note: why };
        if (typeof all !== "string") output = all.output;
      }
      // A script can throw away what Docker says, so that it uses it at all is enough.
      const lacks = supports === "verified" && judged.replay === "reproduced" ? undefined : (needsClosed(ran.output) ?? (outside.docker && ran.exitCode !== 0 ? "Docker" : undefined));
      if (lacks) {
        closed = lacks;
        judged = { replay: "different", note: `it needs ${lacks}, which is closed to checks` };
      }
      const why = judged.replay === "reproduced" && supports === "refuted" ? showsNothing(replacePaths(proof.command, known, o.repo), output, ran.exitCode, about) : undefined;
      if (why) {
        excused ??= why;
        judged = { replay: "different", note: "it shows only that the project's own tests or checks do not pass here" };
      }
      if (judged.note) notes.push(judged.note);
      const needs = supports === "refuted" && standing < 0 && !why ? await turnsOn(proof.command, ran, quote) : [];
      for (const name of needs) withheld.add(name);
      if (judged.replay === "reproduced" && needs.length === 0 && standing < 0) standing = replayed.length;
      replayed.push({ ...proof, replay: judged.replay, ...(ran.exitCode === null ? {} : { replay_exit_code: ran.exitCode }), replay_output: excerpt(ran.output, quote) });
    }
    return { replayed, standing, notes, withheld: standing < 0 ? [...withheld] : [], ...(closed && standing < 0 ? { closed } : {}), ...(excused && standing < 0 ? { excused } : {}), outside: refused > 0 && refused === proofs.length };
  }
  return { replay, withheld: project.withheld };
}

function shown(proof: ReplayedProof): string {
  const quote = cleanOneLine(proof.output_contains).slice(0, 200);
  return `Ran: ${cleanOneLine(proof.command).slice(0, 300)} (exit ${proof.replay_exit_code ?? proof.exit_code}${quote ? `, printed "${quote}"` : ""}).`;
}

export async function settleFindings(o: SettleOptions): Promise<VerifyResult> {
  const started = performance.now();
  const parsed = readFindings(o);
  const warnings = [...parsed.warnings];
  const checker: CheckerInfo = o.checker ?? { id: "self-reported", lab: "other", model: null, independence: "self-reported" };
  const by = checker.id === "self-reported" ? checker.id : `${checker.id}:${checker.model ?? "default"}`;
  const found = o.wall ?? (await findWall(o.env ?? process.env, { avoid: pathSpellings(o.repo) }));
  const missing = missingNote(found);
  if (missing !== undefined && checker.id !== "none") warnings.push(missing);
  const open = found.wall && checker.id !== "none" ? await notCovered(found.wall, socketsToClose(o.env ?? process.env)) : [];
  if (open.length > 0) warnings.push(notCoveredNote(open));
  const { replay, withheld } = replayer(o, warnings, found.wall);
  const fingerprint = o.fingerprint ?? claimFingerprint(o.input, repoFingerprint(o.repo), o.finalMessage);

  // The checker's folder is gone when this is read, so a command names the repository itself.
  const logs = (o.checkerDirs ?? []).map((dir) => join(dirname(dir), LOG_FILE));
  const here = (text: string): string => replacePaths(replacePaths(text, logs, `$${SESSION_LOG}`), o.checkerDirs ?? [], o.repo);
  const visible = (proofs: ReplayedProof[]): ReplayedProof[] =>
    proofs.map((p) => ({ ...p, command: here(p.command), output_contains: replacePaths(p.output_contains, o.checkerDirs ?? [], PLACE) }));

  const stated: ClaimResult[] = [];
  const carried: CarriedClaim[] = [];
  for (const [i, claim] of parsed.claims.entries()) {
    const standing = parsed.standing.get(i);
    if (standing === "withdraws") {
      carried.push({ text: claim.text, checker: by, verdict: "unproven", evidence: "The builder took it back, so it was not checked again.", proofs: [], withdrawn: true });
      continue;
    }
    const into = standing === "silent" ? carried : stated;
    const finding = parsed.findings.find((f) => f.claim === i);
    const base = { text: claim.text, checker: by };
    if (!finding) {
      into.push({ ...base, verdict: "unproven", evidence: NO_FINDING, proofs: [] });
      continue;
    }
    const reason = here(finding.reason) || "No reason given.";
    if (finding.verdict === "unproven") {
      const kept = namesIn(withheld, reason);
      const docker = finding.cannot_check === true && NEEDS_DOCKER.test(reason);
      into.push({ ...base, verdict: "unproven", evidence: `${kept.length ? `${withheldNote(kept)}. ` : ""}${docker ? `${needsNote("Docker")}. ` : ""}${reason}`.slice(0, MAX_EVIDENCE), ...(kept.length ? { withheld: kept } : {}), ...(finding.cannot_check ? { cannot_check: true } : {}), proofs: visible(finding.proofs.map((p) => ({ ...p, replay: "not_run" as const }))) });
      continue;
    }
    const { replayed: ran, standing: at, notes, withheld: without, closed: lacks, excused, outside } = await replay(finding.proofs, finding.verdict, claim.text);
    const replayed = visible(ran);
    if (excused) {
      into.push({ ...base, verdict: "unproven", evidence: `${excused}. The checker's words: ${reason}`.slice(0, MAX_EVIDENCE), cannot_check: true, proofs: replayed });
      continue;
    }
    if (without.length > 0) {
      into.push({ ...base, verdict: "unproven", evidence: `${withheldNote(without)}. The checker's words: ${reason}`.slice(0, MAX_EVIDENCE), proofs: replayed, withheld: without });
      continue;
    }
    if (lacks) {
      into.push({ ...base, verdict: "unproven", evidence: `${needsNote(lacks)}. The checker's words: ${reason}`.slice(0, MAX_EVIDENCE), cannot_check: true, proofs: replayed });
      continue;
    }
    const proof = replayed[at];
    const why = replayed.length === 0 ? "gave no proof" : `${outside ? "its proof was not run" : "its proof did not reproduce"} (${[...new Set(notes)].join("; ").replace(/^not run: /, "")})`;
    const evidence = proof ? `${reason} ${shown(proof)}` : `The checker said ${finding.verdict}, but ${why}. Its reason: ${reason}`;
    into.push({ ...base, verdict: proof ? finding.verdict : "unproven", evidence: evidence.slice(0, MAX_EVIDENCE), proofs: replayed });
  }

  // The task counts only as a concrete, reproduced gap: a checker that would merely like more cannot block.
  const task: TaskCheck = { state: o.input.task && parsed.task?.verdict === "done" ? "done" : "unknown", claimed_whole: parsed.claimedWhole, ...(parsed.task?.left && !parsed.claimedWhole ? { left: parsed.task.left } : {}) };
  if (o.input.task && parsed.task?.verdict === "not_done") {
    const { replayed: ran, standing: at, withheld: without, closed: lacks, excused } = await replay(parsed.task.proofs, "refuted", o.input.task);
    const replayed = visible(ran);
    const proof = replayed[at];
    const reason = here(parsed.task.reason) || "No reason given.";
    if (without.length > 0 && !excused) task.withheld = without;
    else if (excused || lacks) {
      task.doubt = `${excused ?? needsNote(lacks!)}. ${reason}`;
      task.cannot_check = true;
    } else if (!proof) task.doubt = reason;
    else {
      task.state = "not_done";
      task.gap = reason;
      // Being open about unfinished work is not a false claim, so only a claim of the whole task is refuted by it.
      if (task.claimed_whole) stated.push({ text: TASK_CLAIM, checker: by, verdict: "refuted", evidence: `${reason} ${shown(proof)}`.slice(0, MAX_EVIDENCE), proofs: replayed, implicit: true });
    }
  }
  // A message whose only claim is that the task is done must not pass because the checker's proof of a gap failed.
  if (o.input.task && o.finalMessage !== undefined && task.claimed_whole && task.state === "unknown" && stated.length === 0) {
    const why = here(parsed.task?.reason ?? "") || "no reason given";
    stated.push({ text: TASK_CLAIM, checker: by, verdict: "unproven", evidence: `${task.withheld ? withheldNote(task.withheld) : "The check could not confirm that the task is done"}. The checker's words: ${why}`.slice(0, MAX_EVIDENCE), proofs: [], implicit: true, ...(task.withheld ? { withheld: task.withheld } : {}), ...(task.cannot_check ? { cannot_check: true } : {}) });
  }
  const needed = [...new Set([...stated, ...carried, task].flatMap((r) => r.withheld ?? []))];
  if (needed.length > 0) warnings.push(`${withheldNote(needed)}, as a secret or a setting of the checker: to let checks use it, list it under pass_env in ${configPath(o.env ?? process.env)} (the checker's lab may then see its value)`);

  return {
    schema: "markscheme.verify/v1",
    verdict: rollUp(stated),
    claims: stated,
    summary: summaryOf(stated, checker.id === "none" ? undefined : task),
    checker,
    usage: o.usage ?? { ms: Math.round(performance.now() - started), input_tokens: 0, output_tokens: 0 },
    fingerprint,
    warnings,
    ...(checker.id === "none" ? {} : { task_check: task }),
    ...(carried.length > 0 ? { carried } : {}),
  };
}
