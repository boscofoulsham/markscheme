// Runs every arm on every case in a fresh temporary folder, stores each attempt as it lands, and builds bench.json.

import { cpSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { AdapterId, AgentAdapter, AgentResult, AgentUsage, ToolLevel } from "../agents/types.ts";
import { evaluateAssertion, type AssertionContext } from "../assertions.ts";
import { maskLeakedAttempt, privacyMasker } from "../assertions/memory.ts";
import type { CalibrationGate } from "../assertions/rubric.ts";
import { isTrajectoryType } from "../assertions/trajectory.ts";
import { UsageError } from "../errors.ts";
import { attemptScore } from "../runner.ts";
import { seededRng } from "../stats/index.ts";
import type { CheckResult, Judge, SuiteCase, SuiteConfig } from "../types.ts";
import { mapLimit } from "../util/concurrency.ts";
import { compareAll, measured, summariseCosts, summariseScores } from "./analyse.ts";
import { FOLDER_NOTE, isPlaceholderModel, promptFor, sha256, type Arm } from "./arms.ts";
import { isFloating, problemsOf } from "./problems.ts";
import { BENCH_SCHEMA, type Bench, type BenchArm, type BenchCase } from "./schema.ts";
import { redactDeep, redactText, secretValues } from "../secrets.ts";
import { onInterrupt } from "../util/interrupt.ts";
import { openStore } from "./store.ts";
import { folderHash, folderText, ignoredFiles, outsidePaths, projectFolders, workspaceOf } from "./workspace.ts";

export interface BenchOptions {
  suite: SuiteConfig;
  suiteDir: string;
  suiteFile: string;
  arms: Arm[];
  kinds: Map<string, string>;
  outDir: string;
  repeat: number;
  seed: number;
  concurrency: number;
  timeoutMs: number;
  judge?: Judge;
  calibration?: CalibrationGate;
  getAdapter: (id: AdapterId) => AgentAdapter;
  /** The app's version or command, or null when it is not known. Attempts are stored apart for each. */
  appIdentity: (id: AdapterId) => Promise<string | null>;
  progress?: (line: string) => void;
  now?: () => Date;
}

export interface Planned {
  armId: string;
  caseId: string;
  repeat: number;
}

function shuffled<T>(xs: readonly T[], rng: () => number): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Every arm tries a case before the next case starts, in random order, so drift over time favours no arm. */
export function planAttempts(armIds: readonly string[], caseIds: readonly string[], repeat: number, seed: number): Planned[] {
  const rng = seededRng(seed);
  const plan: Planned[] = [];
  for (let r = 1; r <= repeat; r++) {
    for (const caseId of shuffled(caseIds, rng)) {
      for (const armId of shuffled(armIds, rng)) plan.push({ armId, caseId, repeat: r });
    }
  }
  return plan;
}

export interface Attempt {
  key: string;
  arm: string;
  caseId: string;
  repeat: number;
  /** What appIdentity said when it ran. */
  app: string | null;
  /** When it ended; an attempt from before this was stored has none. */
  at?: string;
  timeoutMs: number;
  status: "ok" | "error" | "skipped";
  reason?: string;
  timedOut?: boolean;
  output?: string;
  model?: string;
  ms?: number;
  usage?: AgentUsage;
  checks?: CheckResult[];
  /** The judge that was asked. */
  judge?: string | null;
  /** Paths in the suite's, the project's or another attempt's folder that the answer named. */
  outside?: string[];
  /** Other paths outside the attempt's folder that it named. */
  elsewhere?: string[];
  notes?: string[];
  /** What the app said about a model or effort it did not use. */
  notApplied?: string[];
}

/** Refuses cases bench cannot score honestly: fixed outputs, and checks that need traces. */
export function checkSuite(suite: SuiteConfig): void {
  for (const c of suite.cases) {
    if (c.output !== undefined) throw new UsageError(`case "${c.id}" has a fixed output, so there is nothing for an arm to do`);
    const traced = c.assert.find((a) => isTrajectoryType(a.type));
    if (traced) throw new UsageError(`case "${c.id}": "${traced.type}" needs traces, which bench does not collect`);
    if (c.assert.length === 0) throw new UsageError(`case "${c.id}" has no checks`);
  }
}

const MAX_OUTPUT = 100_000;
/** A timer may fire a little early. */
const TIMER_SLACK_MS = 50;

function check(o: BenchOptions, c: SuiteCase, index: number, output: string, ms: number): Promise<CheckResult> {
  const ctx: AssertionContext = { caseId: c.id, index, output, exitCode: 0, input: c.input, durationMs: ms };
  if (o.judge) ctx.judge = o.judge;
  if (o.calibration) ctx.calibration = o.calibration;
  return evaluateAssertion(c.assert[index]!, ctx);
}

const privacyValues = (c: SuiteCase): unknown[] => c.assert.filter((a) => a.type === "privacy-leak").map((a) => a.value);

/** Masks what an app said beside its answer, which may quote the answer or the task. */
function cleaner(c: SuiteCase): (text: string) => string {
  const values = privacyValues(c);
  const mask = values.length > 0 ? privacyMasker(values) : (text: string) => text;
  const secrets = secretValues(process.env);
  return (text) => redactText(mask(text), secrets);
}

/** The masking `run` does, before anything is written to disk. */
function masked(c: SuiteCase, output: string, checks: CheckResult[]): { output: string; checks: CheckResult[] } {
  const kept = redactDeep(maskLeakedAttempt(privacyValues(c), output, checks), secretValues(process.env));
  return { output: kept.output.slice(0, MAX_OUTPUT), checks: kept.checks };
}

const noVerdict = (k: CheckResult): boolean => k.judged && k.status !== "pass" && k.status !== "fail";
const judgeId = (o: BenchOptions): string | null => o.judge?.id ?? null;

/**
 * True when an attempt says how the case went under this time limit. An error is final: running it again until it goes
 * away would hide how often the arm fails. Only a time-out says nothing about a longer limit.
 */
const decides = (o: BenchOptions, a: Attempt): boolean => a.status === "ok" || (a.status === "error" && (!a.timedOut || a.timeoutMs >= o.timeoutMs));

/** An attempt from under a longer limit, as it would have gone under this one. */
function underLimit(o: BenchOptions, a: Attempt): Attempt {
  if (!(a.status === "ok" ? (a.ms ?? 0) > o.timeoutMs : a.timedOut && (a.ms ?? 0) > o.timeoutMs)) return a;
  const { key, arm, caseId, repeat, app, at } = a;
  const reason = `took ${Math.round(a.ms! / 1000)} s, over the limit of ${o.timeoutMs / 1000} s`;
  return { key, arm, caseId, repeat, app, ...(at === undefined ? {} : { at }), timeoutMs: o.timeoutMs, status: "error", reason, timedOut: true, ms: o.timeoutMs };
}

/** True when only the judge has to be asked again: it failed or was away, or another judge is wanted now. */
function needsJudge(o: BenchOptions, a: Attempt): boolean {
  if (a.status !== "ok" || !o.judge?.available() || !a.checks?.some((k) => k.judged)) return false;
  return a.judge !== judgeId(o) || a.checks.some(noVerdict);
}

/** True when every judged check has a verdict from the judge asked for now. */
const settled = (o: BenchOptions, a: Attempt): boolean => !a.checks?.some((k) => k.judged && (noVerdict(k) || a.judge !== judgeId(o)));

async function judgeAgain(o: BenchOptions, c: SuiteCase, a: Attempt): Promise<Attempt> {
  const checks = await Promise.all(a.checks!.map((k, i) => (k.judged ? check(o, c, i, a.output!, a.ms!) : k)));
  return { ...a, ...masked(c, a.output!, checks), judge: judgeId(o) };
}

/**
 * The score of one attempt. An attempt that a judge should have marked and did not has no score, rather than 0 or a
 * score on the easier half of its checks. With no judge chosen, judged checks are left out for every arm alike.
 */
function scoreOf(o: BenchOptions, a: Attempt): { score: number | null; passed: boolean | null; unjudged: number } {
  if (a.status !== "ok") return { score: 0, passed: false, unjudged: 0 };
  const checks = a.checks ?? [];
  const judge = judgeId(o);
  if (judge === null || judge === "none") return { ...attemptScore(checks.filter((k) => !k.judged)), unjudged: 0 };
  const unjudged = checks.filter((k) => noVerdict(k) || (k.judged && a.judge !== judge)).length;
  return unjudged > 0 ? { score: null, passed: null, unjudged } : { ...attemptScore(checks), unjudged };
}

/** One attempt. An answer is given to `save` before a judge sees it, and again with the verdicts. */
async function runOne(save: (a: Attempt) => void, o: BenchOptions, arm: Arm, adapter: AgentAdapter, c: SuiteCase, base: Pick<Attempt, "key" | "arm" | "caseId" | "repeat" | "app" | "timeoutMs">): Promise<Attempt> {
  const workspace = workspaceOf(c, o);
  const clean = cleaner(c);
  const cwd = mkdtempSync(join(tmpdir(), "markscheme-bench-"));
  const remove = () => rmSync(cwd, { recursive: true, force: true });
  const forget = onInterrupt(remove);
  const started = performance.now();
  try {
    if (workspace) cpSync(workspace, cwd, { recursive: true, filter: (src) => !lstatSync(src).isSymbolicLink() });
    const tools: ToolLevel = workspace ? "write" : "none";
    let result: AgentResult;
    try {
      result = await adapter.run({
        prompt: promptFor(arm, c.input, workspace !== undefined),
        cwd,
        tools,
        timeoutMs: o.timeoutMs,
        ...(arm.model === undefined ? {} : { model: arm.model }),
        ...(arm.effort === undefined ? {} : { effort: arm.effort }),
      });
    } catch (err) {
      result = { status: "error", reason: (err as Error).message, ms: Math.round(performance.now() - started) };
    }
    if (result.status === "skipped") return { ...base, status: "skipped", reason: clean(result.reason) };
    if (result.status === "error") return { ...base, status: "error", reason: clean(result.reason), ms: result.ms, at: new Date().toISOString(), timedOut: result.ms >= o.timeoutMs - TIMER_SLACK_MS };
    const { text, ms } = result;
    const checks: CheckResult[] = [];
    const unjudged = { ...o };
    delete unjudged.judge;
    for (const index of c.assert.keys()) checks.push(await check(unjudged, c, index, text, ms));
    const attempt: Attempt = { ...base, status: "ok", at: new Date().toISOString(), model: result.model, ms, ...masked(c, text, checks), judge: null, notes: result.notes.map(clean) };
    if (result.notApplied) attempt.notApplied = result.notApplied.map(clean);
    if (workspace) {
      const { originals, elsewhere } = outsidePaths(attempt.output!, cwd, `${c.input}\n${folderText(workspace)}`, [...projectFolders(o.suiteDir), o.outDir]);
      Object.assign(attempt, { outside: originals, elsewhere });
    }
    if (result.usage) attempt.usage = result.usage;
    save(attempt);
    if (!o.judge || !checks.some((k) => k.judged)) return attempt;
    for (const [index, k] of checks.entries()) if (k.judged) checks[index] = await check(o, c, index, text, ms);
    const judged = { ...attempt, ...masked(c, text, checks), judge: judgeId(o) };
    if (settled(o, judged)) save(judged);
    return judged;
  } finally {
    forget();
    remove();
  }
}

const present = (xs: ReadonlyArray<number | null | undefined>): number[] => xs.filter((x): x is number => typeof x === "number");
const meanOrNull = (xs: ReadonlyArray<number | null | undefined>): number | null => {
  const v = present(xs);
  return v.length === 0 ? null : v.reduce((a, b) => a + b, 0) / v.length;
};

function benchCase(o: BenchOptions, caseId: string, kind: string, attempts: readonly Attempt[]): BenchCase {
  const ok = attempts.filter((a) => a.status === "ok");
  const timeouts = attempts.filter((a) => a.timedOut);
  const scores = attempts.map((a) => scoreOf(o, a));
  return {
    caseId,
    kind,
    attempts: attempts.length,
    errors: attempts.length - ok.length,
    timeouts: timeouts.length,
    unjudged: scores.reduce((n, s) => n + s.unjudged, 0),
    quality: meanOrNull(scores.map((s) => s.score)),
    passRate: meanOrNull(scores.map((s) => (s.passed === null ? null : Number(s.passed)))),
    ms: meanOrNull([...ok, ...timeouts].map((a) => a.ms)),
    inputTokens: meanOrNull(ok.map((a) => a.usage?.inputTokens)),
    outputTokens: meanOrNull(ok.map((a) => a.usage?.outputTokens)),
    // Zero when usage was reported without a cached figure.
    cachedInputTokens: meanOrNull(ok.map((a) => (a.usage ? (a.usage.cachedInputTokens ?? 0) : null))),
  };
}

function summaries(cases: readonly BenchCase[], seed: number) {
  const over = (pick: (c: BenchCase) => number | null) => summariseCosts(present(cases.map(pick)), seed);
  const input = over((c) => c.inputTokens);
  const output = over((c) => c.outputTokens);
  const cachedInput = over((c) => c.cachedInputTokens);
  return {
    quality: summariseScores(present(cases.map((c) => c.quality))),
    passRate: summariseScores(present(cases.map((c) => c.passRate))),
    ms: over((c) => c.ms),
    tokens: input && output && cachedInput ? { input, output, cachedInput } : null,
  };
}

interface State {
  arm: Arm;
  adapter: AgentAdapter | undefined;
  done: Attempt[];
  /** Keys of attempts that timed out before and got a longer limit. */
  rerun: Set<string>;
  /** Why no further attempt of this arm was or will be made. */
  stopped?: string;
}

function benchArm(o: BenchOptions, s: State, kinds: readonly string[]): BenchArm {
  const kindOf = (caseId: string) => o.kinds.get(caseId) ?? "unspecified";
  const planned = o.suite.cases.length * o.repeat;
  const scored = s.done.length > 0 && s.done.some((a) => a.status === "ok");
  let status: BenchArm["status"];
  if (s.done.length === 0) status = "skipped";
  else if (!scored) status = "failed";
  else status = s.done.length < planned ? "incomplete" : "complete";
  const cases = o.suite.cases.flatMap((c) => {
    const mine = s.done.filter((a) => a.caseId === c.id);
    return mine.length === 0 ? [] : [benchCase(o, c.id, kindOf(c.id), mine)];
  });
  const usable = status === "complete" || status === "incomplete";
  const all = summaries(usable ? cases : [], o.seed);
  const errors = s.done.filter((a) => a.status === "error");
  const notes = new Set(s.done.flatMap((a) => a.notes ?? []));
  const models = [...new Set(s.done.flatMap((a) => (a.model && !isPlaceholderModel(a.model) ? [a.model] : [])))].sort();
  const rerun = s.done.filter((a) => s.rerun.has(a.key));
  if (rerun.length > 0) notes.add(`${rerun.length} ${rerun.length === 1 ? "attempt" : "attempts"} had timed out and ${rerun.length === 1 ? "was" : "were"} run again under a longer limit`);
  const elsewhere = s.done.filter((a) => a.elsewhere?.length);
  if (elsewhere.length > 0) notes.add(`named a path outside its folder, which does not count against it: ${elsewhere.map((a) => `${a.caseId} (${a.elsewhere!.join(", ")})`).join("; ")}`);
  if (s.arm.skill) notes.add("the skill's SKILL.md text was placed in the prompt; other files of the skill were not provided");
  const failed = status === "failed" ? (errors[0]?.reason ?? "no reason given") : undefined;
  return {
    id: s.arm.id,
    adapter: s.arm.adapter,
    lab: s.adapter && s.adapter.labKnown !== false ? s.adapter.lab : null,
    model: s.arm.model ?? null,
    effort: s.arm.effort ?? null,
    skill: s.arm.skill ? { path: s.arm.skill.path, sha256: s.arm.skill.sha256 } : null,
    tokenWeight: s.arm.tokenWeight ?? null,
    status,
    reason: s.stopped ?? failed ?? null,
    provenLive: s.adapter?.provenLive ?? null,
    modelsReported: models,
    planned,
    completed: s.done.length,
    errors: errors.length,
    timeouts: errors.filter((a) => a.timedOut).length,
    unjudged: cases.reduce((n, c) => n + c.unjudged, 0),
    outside: s.done.filter((a) => a.outside?.length).length,
    notes: [...notes],
    ...all,
    kinds: Object.fromEntries(
      kinds.map((kind) => {
        const mine = cases.filter((c) => c.kind === kind);
        const { quality, ms, tokens } = summaries(usable ? mine : [], o.seed);
        const problems = problemsOf({
          arm: s.arm,
          planned: o.suite.cases.filter((c) => kindOf(c.id) === kind).length * o.repeat,
          attempts: s.done.filter((a) => kindOf(a.caseId) === kind),
          cases: mine,
          judge: judgeId(o),
          stopped: s.stopped,
          failed,
        });
        return [kind, { n: mine.length, quality, ms, tokens, problems, rerun: rerun.filter((a) => kindOf(a.caseId) === kind).length }];
      }),
    ),
    cases,
  };
}

export async function runBench(o: BenchOptions): Promise<Bench> {
  checkSuite(o.suite);
  const workspaces = new Map(o.suite.cases.map((c) => [c.id, workspaceOf(c, o)]));
  const ignored = [...new Set(workspaces.values())].flatMap((dir) => (dir ? ignoredFiles(dir) : [])).map((path) => relative(realpathSync(o.suiteDir), path));
  if (ignored.length > 0) {
    const more = ignored.length > 10 ? ` and ${ignored.length - 10} more` : "";
    o.progress?.(`warning: git ignores files these cases give the agent, so a clone would not have them: ${ignored.slice(0, 10).join(", ")}${more}`);
  }
  const store = openStore(join(o.outDir, "attempts"));
  const cases = new Map(o.suite.cases.map((c) => [c.id, c]));
  const caseHashes = new Map(
    o.suite.cases.map((c) => {
      const workspace = workspaces.get(c.id);
      return [c.id, sha256(JSON.stringify([c.id, c.input, c.assert, workspace ? [FOLDER_NOTE, folderHash(workspace)] : null]))];
    }),
  );
  const apps = new Map<AdapterId, string | null>();
  for (const id of new Set(o.arms.map((a) => a.adapter))) apps.set(id, await o.appIdentity(id).catch(() => null));
  // The judge is not part of the key: another judge is asked about the answers already there.
  const keyOf = (arm: Arm, t: Planned) =>
    sha256(JSON.stringify([arm.id, arm.adapter, apps.get(arm.adapter), arm.model, arm.effort, arm.skill?.sha256, caseHashes.get(t.caseId), t.repeat])).slice(0, 32);

  type Todo = Planned & { key: string };
  const states = new Map<string, State>(o.arms.map((arm) => [arm.id, { arm, adapter: undefined, done: [], rerun: new Set() }]));
  const plan = planAttempts(o.arms.map((a) => a.id), [...cases.keys()], o.repeat, o.seed);
  const pending: Todo[] = [];
  const stored = new Set<Attempt>();
  const nameOf = (a: { arm: string; caseId: string; repeat: number }) => JSON.stringify([a.arm, a.caseId, a.repeat]);
  const triedBefore = new Set(store.all().filter((a) => a.status !== "skipped").map(nameOf));
  let outdated = 0;
  for (const s of states.values()) {
    const mine = plan.filter((t) => t.armId === s.arm.id).map((t) => ({ ...t, key: keyOf(s.arm, t) }));
    // An app's default, or what an alias stands for, can change. Only attempts by the model seen last are one arm.
    const named = mine.flatMap((t) => store.versions(t.key)).filter((a) => a.status === "ok" && a.model !== undefined && !isPlaceholderModel(a.model));
    const latest = isFloating(s.arm.model) ? named.reduce<Attempt | undefined>((x, a) => (x === undefined || (a.at ?? "") >= (x.at ?? "") ? a : x), undefined)?.model : undefined;
    for (const t of mine) {
      const versions = store.versions(t.key).filter((a) => latest === undefined || a.status !== "ok" || a.model === latest);
      // The first run that decides is the one that counts. Its copies differ only in who judged the answer.
      const first = versions.findIndex((a) => decides(o, a));
      if (versions.slice(0, first < 0 ? undefined : first).some((a) => a.timedOut)) s.rerun.add(t.key);
      if (first >= 0) {
        const copies = versions.filter((a) => a.status !== "skipped" && a.at === versions[first]!.at);
        const found = underLimit(o, copies.findLast((a) => settled(o, a)) ?? copies.at(-1)!);
        stored.add(found);
        s.done.push(found);
      } else {
        if (triedBefore.has(nameOf({ ...t, arm: t.armId }))) outdated++;
        pending.push(t);
      }
    }
  }
  // Back in the order planned, so that arms still take turns.
  const place = new Map(plan.map((t, i) => [nameOf({ ...t, arm: t.armId }), i]));
  pending.sort((x, y) => place.get(nameOf({ ...x, arm: x.armId }))! - place.get(nameOf({ ...y, arm: y.armId }))!);
  if (outdated > 0) {
    o.progress?.(`${outdated} attempts run again: the stored ones are from another version of the app, model, setting or case, or timed out under a shorter limit. They are kept`);
  }

  for (const s of states.values()) {
    const wanted = pending.some((t) => t.armId === s.arm.id);
    try {
      s.adapter = o.getAdapter(s.arm.adapter);
      if (!wanted) continue;
      const signIn = await s.adapter.signIn();
      // "unknown" is tried: the first run says whether it works.
      if (signIn.state === "not_installed" || signIn.state === "not_signed_in") s.stopped = signIn.reason;
    } catch (err) {
      if (wanted) s.stopped = (err as Error).message;
    }
  }

  const unmarked = [...states.values()].flatMap((s) => s.done.map((a, i) => ({ s, a, i }))).filter(({ a }) => needsJudge(o, a));
  await mapLimit(unmarked, o.concurrency, async ({ s, a, i }) => {
    const again = await judgeAgain(o, cases.get(a.caseId)!, a);
    // A judge that failed again leaves nothing worth storing.
    if (settled(o, again)) store.add(again);
    stored.add(again);
    s.done[i] = again;
    o.progress?.(`${a.arm}  ${a.caseId}  #${a.repeat}  judged again`);
  });

  const runAll = (todo: Todo[]) =>
    mapLimit(todo, o.concurrency, async (t) => {
      const s = states.get(t.armId)!;
      if (s.stopped !== undefined || !s.adapter) return;
      const base = { key: t.key, arm: t.armId, caseId: t.caseId, repeat: t.repeat, app: apps.get(s.arm.adapter) ?? null, timeoutMs: o.timeoutMs };
      const attempt = await runOne((a) => store.add(a), o, s.arm, s.adapter, cases.get(t.caseId)!, base);
      if (attempt.status === "skipped") s.stopped = attempt.reason ?? "skipped";
      else {
        if (attempt.status === "error") store.add(attempt);
        s.done.push(attempt);
      }
      const score = attempt.status === "skipped" ? null : scoreOf(o, attempt).score;
      o.progress?.(`${t.armId}  ${t.caseId}  #${t.repeat}  ${attempt.status}${score === null ? "" : ` ${score.toFixed(2)}`}${attempt.outside?.length ? "  named a path in the original folder" : ""}`);
    });
  await runAll(pending);

  // When the default or the alias has changed since, the stored attempts are not the same arm.
  const moved: Todo[] = [];
  for (const s of states.values()) {
    if (!isFloating(s.arm.model)) continue;
    const now = s.done.filter((a) => !stored.has(a) && a.model !== undefined && !isPlaceholderModel(a.model)).at(-1)?.model;
    const old = s.done.filter((a) => now !== undefined && stored.has(a) && a.status === "ok" && a.model !== now);
    if (old.length === 0) continue;
    o.progress?.(`${s.arm.id}: ${s.arm.model ?? "the app's default"} is now ${now}, so ${old.length} attempts run again`);
    s.done = s.done.filter((a) => !old.includes(a));
    moved.push(...old.map((a) => ({ key: a.key, armId: s.arm.id, caseId: a.caseId, repeat: a.repeat })));
  }
  await runAll(moved);

  const kinds = [...new Set(o.suite.cases.map((c) => o.kinds.get(c.id) ?? "unspecified"))].sort();
  const arms = [...states.values()].map((s) => benchArm(o, s, kinds));
  return {
    schema: BENCH_SCHEMA,
    createdAt: (o.now?.() ?? new Date()).toISOString(),
    suite: o.suite.name,
    seed: o.seed,
    repeat: o.repeat,
    judge: o.judge?.id ?? null,
    cases: o.suite.cases.map((c) => ({ id: c.id, kind: o.kinds.get(c.id) ?? "unspecified" })),
    arms,
    comparisons: arms.filter(measured).length > 1 ? compareAll(arms, kinds, o.seed) : [],
  };
}
