// Turns a checker's findings into verdicts. markscheme runs every proof itself, each command in its own fresh copy of
// the repository, and a verdict stands only when a proof reproduces. No model is asked anything here.
//
// Limits: a reproduced proof shows the command behaves as the checker said, not that the command tests the claim: that
// judgement is the checker's. Proof commands run as the user in a copy, not in a sandbox. Services, databases and
// installed tools are whatever this machine has. Two identical proof commands are run once.

import { createHash } from "node:crypto";
import { cleanOneLine, stripUnsafeChars } from "../util/text.ts";
import { parseFindings, type ParsedFindings, type Standing, type TaskFinding } from "./brief.ts";
import { namesIn, projectEnvironment, takesAway, withheldNote } from "./environment.ts";
import { fakeProofReason, judgeReplay, runCommand, type CommandOutcome } from "./replay.ts";
import type { CarriedClaim, CheckerFinding, CheckerInfo, ClaimInput, ClaimResult, HandbackInput, Proof, ReplayedProof, TaskCheck, Verdict, VerifyResult } from "./types.ts";
import { copyRepo, pathSpellings, repoEnv, repoFingerprint, replacePaths } from "./workspace.ts";

type Env = Record<string, string | undefined>;

export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_PROOF_TIMEOUT_MS = 120_000;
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
  usage?: VerifyResult["usage"];
  warnings?: string[];
  fingerprint?: string;
}

/** The claims asked about and the exact state of the repository they were made about. */
export function claimFingerprint(input: HandbackInput, repoState: string, finalMessage?: string): string {
  return createHash("sha256").update(JSON.stringify(["markscheme.verify/v1", input.task, input.claims, finalMessage ?? null, repoState, ...(input.workdir ? [input.workdir] : [])])).digest("hex");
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

const NO_FINDING = "The checker gave no finding for this claim.";

/**
 * The first result with what a second look settled. Whatever the first look proved stands: only claims it left unproven,
 * and a task it could not settle, can change. `second` holds the claims and the task that were asked about again.
 */
export function mergeSecondLook(first: VerifyResult, second: VerifyResult, askedTask: boolean): VerifyResult {
  const better = <T extends ClaimResult>(old: T, from: readonly T[] | undefined): T => {
    const now = old.verdict === "unproven" && !old.implicit ? from?.find((c) => c.text === old.text && !c.implicit) : undefined;
    return now && now.verdict !== "unproven" ? now : old;
  };
  let claims = first.claims.map((c) => better(c, second.claims));
  const carried = first.carried?.map((c) => better(c, second.carried));
  let task = first.task_check;
  if (askedTask && task?.state === "unknown" && second.task_check && second.task_check.state !== "unknown") {
    task = { ...second.task_check, claimed_whole: task.claimed_whole };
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

/** Runs proofs for one settlement. */
function replayer(o: SettleOptions, warnings: string[]) {
  const deadline = Date.now() + (o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const spellings = pathSpellings(o.repo);
  const known = [...spellings, ...(o.checkerDirs ?? [])];
  const memo = new Map<string, CommandOutcome>();
  const settings = o.env ?? process.env;
  const project = projectEnvironment(o.proofEnv ?? settings, o.repo, settings);
  const trouble = (text: string): void => {
    const line = `${REPLAY_TROUBLE}: ${text}`;
    if (!warnings.includes(line)) warnings.push(line);
  };

  async function outcomeOf(command: string): Promise<CommandOutcome | string> {
    const key = replacePaths(command, known, PLACE);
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
    try {
      const left = deadline - Date.now();
      if (left <= 0) return "the check ran out of time";
      const env = repoEnv(project.env, copy.from, copy.dir);
      env.MARKSCHEME_CHECKING = "1";
      const ran = await runCommand(replacePaths(command, known, copy.dir), {
        cwd: copy.dir,
        env,
        timeoutMs: Math.min(o.proofTimeoutMs ?? DEFAULT_PROOF_TIMEOUT_MS, left),
        ...(o.signal ? { signal: o.signal } : {}),
      });
      if (o.signal?.aborted) return "the check was interrupted";
      // The same words whichever folder the command ran in.
      const outcome = { ...ran, output: replacePaths(ran.output, [...known, ...pathSpellings(copy.dir)], PLACE) };
      memo.set(key, outcome);
      return outcome;
    } finally {
      await copy.cleanup();
    }
  }

  /** `withheld`: the variables kept back that a proof or its output names. */
  async function replay(proofs: Proof[], supports: "verified" | "refuted", about: string): Promise<{ replayed: ReplayedProof[]; notes: string[]; withheld: string[] }> {
    const replayed: ReplayedProof[] = [];
    const withheld = new Set<string>();
    const notes: string[] = [];
    for (const proof of proofs) {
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
      const judged = judgeReplay({ ...proof, output_contains: quote }, ran, supports, o.repo);
      if (judged.note) notes.push(judged.note);
      for (const name of namesIn(project.withheld, proof.command, ran.output)) withheld.add(name);
      replayed.push({ ...proof, replay: judged.replay, ...(ran.exitCode === null ? {} : { replay_exit_code: ran.exitCode }), replay_output: excerpt(ran.output, quote) });
    }
    return { replayed, notes, withheld: [...withheld] };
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
  const { replay, withheld } = replayer(o, warnings);
  /** What the finding rests on that was kept back. The checker's own words count too: a proof can fail without a name. */
  const missing = (reason: string, named: readonly string[] = []): string[] => [...new Set([...named, ...namesIn(withheld, reason)])];
  const fingerprint = o.fingerprint ?? claimFingerprint(o.input, repoFingerprint(o.repo), o.finalMessage);

  // The checker's folder is gone when this is read, so a command names the repository itself.
  const here = (text: string): string => replacePaths(text, o.checkerDirs ?? [], o.repo);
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
      const kept = missing(reason);
      into.push({ ...base, verdict: "unproven", evidence: `${kept.length ? `${withheldNote(kept)}. ` : ""}${reason}`.slice(0, MAX_EVIDENCE), ...(kept.length ? { withheld: kept } : {}), proofs: visible(finding.proofs.map((p) => ({ ...p, replay: "not_run" as const }))) });
      continue;
    }
    const { replayed: ran, notes, withheld: named } = await replay(finding.proofs, finding.verdict, claim.text);
    const replayed = visible(ran);
    const without = finding.verdict === "refuted" ? missing(reason, named) : [];
    if (without.length > 0) {
      into.push({ ...base, verdict: "unproven", evidence: `${withheldNote(without)}. The checker's words: ${reason}`.slice(0, MAX_EVIDENCE), proofs: replayed, withheld: without });
      continue;
    }
    const proof = replayed.find((p) => p.replay === "reproduced");
    const why = replayed.length === 0 ? "gave no proof" : `its proof did not reproduce (${[...new Set(notes)].join("; ")})`;
    const evidence = proof ? `${reason} ${shown(proof)}` : `The checker said ${finding.verdict}, but ${why}. Its reason: ${reason}`;
    into.push({ ...base, verdict: proof ? finding.verdict : "unproven", evidence: evidence.slice(0, MAX_EVIDENCE), proofs: replayed });
  }

  // The task counts only as a concrete, reproduced gap: a checker that would merely like more cannot block.
  const task: TaskCheck = { state: o.input.task && parsed.task?.verdict === "done" ? "done" : "unknown", claimed_whole: parsed.claimedWhole };
  if (o.input.task && parsed.task?.verdict === "not_done") {
    const { replayed: ran, withheld: named } = await replay(parsed.task.proofs, "refuted", o.input.task);
    const replayed = visible(ran);
    const proof = replayed.find((p) => p.replay === "reproduced");
    const reason = here(parsed.task.reason) || "No reason given.";
    const without = missing(reason, named);
    if (without.length > 0) task.withheld = without;
    else if (!proof) task.doubt = reason;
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
    stated.push({ text: TASK_CLAIM, checker: by, verdict: "unproven", evidence: `${task.withheld ? withheldNote(task.withheld) : "The check could not confirm that the task is done"}. The checker's words: ${why}`.slice(0, MAX_EVIDENCE), proofs: [], implicit: true, ...(task.withheld ? { withheld: task.withheld } : {}) });
  }
  const needed = [...new Set([...stated, ...carried, task].flatMap((r) => r.withheld ?? []))];
  if (needed.length > 0) warnings.push(`${withheldNote(needed)}, as a secret or a setting of the checker: to let checks use it, list it under pass_env in ~/.markscheme/config.yml (the checker's lab may then see its value)`);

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
