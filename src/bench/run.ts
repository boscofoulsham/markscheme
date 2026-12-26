// Runs every arm on every case in a fresh temporary folder, stores each attempt as it lands, and builds bench.json.

import { cpSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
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
import { atLimit, problemsOf, WAIT } from "./problems.ts";
import { BENCH_SCHEMA, type Bench, type BenchArm, type BenchCase } from "./schema.ts";
import { redactDeep, redactText, secretValues } from "../secrets.ts";
import { onInterrupt } from "../util/interrupt.ts";
import { openComparison, openStore, type NamedFiles } from "./store.ts";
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
  /** The app's version, or a hash of the command; null when it is not known. */
  appIdentity: (id: AdapterId) => Promise<string | null>;
  /** The files the generic command names, as they are now. */
  filesNamed: () => NamedFiles;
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
  /** When it ended. */
  at?: string;
  /** It was cut off and started a second time, or its judge failed and was asked a second time. */
  again?: true;
  status: "ok" | "error" | "skipped";
  reason?: string;
  timedOut?: boolean;
  output?: string;
  model?: string;
  ms?: number;
  usage?: AgentUsage;
  checks?: CheckResult[];
  /** The judge that was asked, also when it gave no verdict. */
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

const withoutJudge = (o: BenchOptions): BenchOptions => {
  const rest = { ...o };
  delete rest.judge;
  return rest;
};
const noVerdict = (k: CheckResult): boolean => k.judged && k.status !== "pass" && k.status !== "fail";
const judgeId = (o: BenchOptions): string | null => o.judge?.id ?? null;

/** True when only the judge has to be asked again: it failed or was away, or another judge is wanted now. */
function needsJudge(o: BenchOptions, a: Attempt): boolean {
  if (a.status !== "ok" || !o.judge?.available() || !a.checks?.some((k) => k.judged)) return false;
  return a.judge !== judgeId(o) || a.checks.some(noVerdict);
}

/** True when every judged check has a verdict from the judge asked for now. */
const settled = (o: BenchOptions, a: Attempt): boolean => !a.checks?.some((k) => k.judged && (noVerdict(k) || a.judge !== judgeId(o)));

/**
 * Asks the judge about every check it has given no verdict on. `text` and `checks` are the answer and its checks as
 * they are to be judged. Each verdict is stored as it arrives, so that none is lost or asked for again.
 */
async function judgeOpen(save: (a: Attempt) => void, o: BenchOptions, c: SuiteCase, a: Attempt, text: string, checks: CheckResult[]): Promise<Attempt> {
  let now = a;
  for (const [index, k] of checks.entries()) {
    if (!noVerdict(k)) continue;
    checks[index] = await check(o, c, index, text, a.ms!);
    now = { ...a, ...masked(c, text, checks) };
    if (!noVerdict(checks[index])) save(now);
  }
  return now;
}

async function judgeAgain(save: (a: Attempt) => void, o: BenchOptions, c: SuiteCase, a: Attempt): Promise<Attempt> {
  if (a.judge === judgeId(o)) return judgeOpen(save, o, c, { ...a, again: true }, a.output!, [...a.checks!]);
  // Another judge starts afresh, and the file says that it was asked.
  const checks = await Promise.all(a.checks!.map((k, i) => (k.judged ? check(withoutJudge(o), c, i, a.output!, a.ms!) : k)));
  const asked: Attempt = { ...a, checks, judge: judgeId(o) };
  save(asked);
  return judgeOpen(save, o, c, asked, a.output!, checks);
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

/** One attempt. An answer is given to `save` before a judge sees it, and again with each verdict. */
async function runOne(save: (a: Attempt) => void, o: BenchOptions, arm: Arm, adapter: AgentAdapter, c: SuiteCase, base: Pick<Attempt, "key" | "arm" | "caseId" | "repeat" | "again">): Promise<Attempt> {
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
    for (const index of c.assert.keys()) checks.push(await check(withoutJudge(o), c, index, text, ms));
    const judge = o.judge?.available() && checks.some((k) => k.judged) ? judgeId(o) : null;
    const attempt: Attempt = { ...base, status: "ok", at: new Date().toISOString(), model: result.model, ms, ...masked(c, text, checks), judge, notes: result.notes.map(clean) };
    if (result.notApplied) attempt.notApplied = result.notApplied.map(clean);
    const { originals, elsewhere } = outsidePaths(attempt.output!, cwd, `${c.input}\n${workspace ? folderText(workspace) : ""}`, [...projectFolders(o.suiteDir), o.outDir]);
    Object.assign(attempt, { outside: originals, elsewhere });
    if (result.usage) attempt.usage = result.usage;
    save(attempt);
    return judge === null ? attempt : await judgeOpen(save, o, c, attempt, text, checks);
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
  /** Why no further attempt of this arm was or will be made. */
  stopped?: string;
  /** Cases of attempts that were started a second time and still have no outcome. */
  unmade: string[];
}

/** Errors by reason, most frequent first. Reasons that differ only in an id or a number of seconds count as one. */
function errorReasons(errors: readonly Attempt[]): BenchArm["errorReasons"] {
  const by = new Map<string, { reason: string; count: number }>();
  for (const { reason = "no reason given" } of errors) {
    const as = reason.replace(/\b(?=[\w-]*\d)[\w-]{5,}\b|\d+(?= s\b)/g, "#");
    const found = by.get(as) ?? { reason, count: 0 };
    found.count++;
    by.set(as, found);
  }
  return [...by.values()].sort((a, b) => b.count - a.count);
}

function benchArm(o: BenchOptions, s: State, kinds: readonly string[], changing: readonly string[], moved: string | undefined): BenchArm {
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
  const rerun = [...s.done.filter((a) => a.again).map((a) => a.caseId), ...s.unmade];
  if (rerun.length > 0) notes.add(`${rerun.length} ${rerun.length === 1 ? "attempt" : "attempts"} needed a second start, or a second try by the judge, after being cut off`);
  if (s.arm.adapter === "generic" && changing.length > 0) notes.add(`not checked for changes, because they changed while an attempt ran: ${changing.map((p) => basename(p)).join(", ")}`);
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
    errorReasons: errorReasons(errors),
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
          moved,
        });
        return [kind, { n: mine.length, quality, ms, tokens, problems, rerun: rerun.filter((id) => kindOf(id) === kind).length }];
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
  const cases = new Map(o.suite.cases.map((c) => [c.id, c]));
  const kindOf = (caseId: string) => o.kinds.get(caseId) ?? "unspecified";
  const hash = (value: unknown) => sha256(JSON.stringify(value)).slice(0, 16);
  // The judge is left out: another judge is asked about the answers already there.
  const settings: Record<string, string> = { "the suite's name": o.suite.name, "--repeat": `${o.repeat}`, "--timeout": `${o.timeoutMs / 1000}`, "--concurrency": `${o.concurrency}`, "--seed": `${o.seed}` };
  const appLabel = (id: AdapterId) => (id === "generic" ? "the generic command" : `the version of ${id}`);
  const adapters = [...new Set(o.arms.map((a) => a.adapter))];
  const versions = async () => new Map(await Promise.all(adapters.map(async (id) => [id, await o.appIdentity(id).catch(() => null)] as const)));
  for (const [id, version] of await versions()) settings[appLabel(id)] = version ?? "not known";
  for (const { id, adapter, model, effort, skill } of o.arms) settings[`arm "${id}"`] = JSON.stringify({ adapter, model, effort, skill: skill?.sha256 });
  for (const c of o.suite.cases) {
    const workspace = workspaces.get(c.id);
    settings[`case "${c.id}"`] = hash([c.input, c.assert, workspace ? [FOLDER_NOTE, folderHash(workspace)] : null]);
  }
  const store = openStore(join(o.outDir, "attempts"));
  const plan = planAttempts(o.arms.map((a) => a.id), [...cases.keys()], o.repeat, o.seed).map((t) => ({ ...t, key: sha256(JSON.stringify([t.armId, t.caseId, t.repeat])).slice(0, 32) }));
  const tried = new Set(plan.filter((t) => store.starts(t.key) > 0 || store.outcomes(t.key).length > 0).map((t) => t.armId));
  const unused = adapters.filter((id) => !o.arms.some((a) => a.adapter === id && tried.has(a.id)));
  // An app that has made no attempt yet may still appear or change, and so may the files its command names.
  const comparison = openComparison(o.outDir, settings, o.filesNamed(), { labels: unused.map(appLabel), files: unused.includes("generic") });

  const states = new Map<string, State>(o.arms.map((arm) => [arm.id, { arm, adapter: undefined, done: [], unmade: [] }]));
  const pending: typeof plan = [];
  for (const t of plan) {
    const { key } = t;
    // The first outcome is final. Its copies, with the same time, differ only in who judged the answer.
    const copies = store.outcomes(key).filter((a, _i, all) => a.at === all[0]!.at);
    const found = copies.findLast((a) => settled(o, a)) ?? copies.findLast((a) => a.judge === judgeId(o)) ?? copies[0];
    if (found) states.get(t.armId)!.done.push(found);
    else if (store.cutOffs(key) > 1) {
      const attempt: Attempt = { key, arm: t.armId, caseId: t.caseId, repeat: t.repeat, again: true, status: "error", reason: "cut off twice" };
      store.add(attempt);
      states.get(t.armId)!.done.push(attempt);
    } else pending.push(t);
  }
  const cutOff = pending.filter((t) => store.starts(t.key) > 0).length;
  if (cutOff > 0) o.progress?.(`${cutOff} ${cutOff === 1 ? "attempt was" : "attempts were"} cut off before and may start again`);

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
    s.done[i] = await judgeAgain((x) => store.add(x), o, cases.get(a.caseId)!, a);
    o.progress?.(`${a.arm}  ${a.caseId}  #${a.repeat}  judged again`);
  });

  const checkFiles = () => comparison.leaveOutChanged(o.filesNamed());
  const forget = onInterrupt(checkFiles);
  await mapLimit(pending, o.concurrency, async (t) => {
    const s = states.get(t.armId)!;
    if (s.stopped !== undefined || !s.adapter) return;
    const again = store.starts(t.key) > 0;
    store.start(t.key);
    const base = { key: t.key, arm: t.armId, caseId: t.caseId, repeat: t.repeat, ...(again ? { again } : {}) };
    const attempt = await runOne((a) => store.add(a), o, s.arm, s.adapter, cases.get(t.caseId)!, base);
    checkFiles();
    if (attempt.status === "skipped") {
      store.stoppedByApp(t.key);
      s.stopped ??= attempt.reason ?? "skipped";
      if (atLimit(s.stopped)) o.progress?.(`${t.armId}: ${s.stopped}. ${WAIT}`);
    } else {
      if (attempt.status === "error") store.add(attempt);
      s.done.push(attempt);
    }
    const score = attempt.status === "skipped" ? null : scoreOf(o, attempt).score;
    o.progress?.(`${t.armId}  ${t.caseId}  #${t.repeat}  ${attempt.status}${score === null ? "" : ` ${score.toFixed(2)}`}${attempt.outside?.length ? "  named a path in the original folder" : ""}`);
  }).finally(forget);

  if (pending.some((t) => store.starts(t.key) > 0)) {
    for (const [id, now] of await versions()) if (now !== null) comparison.noteApp(appLabel(id), now);
  }
  for (const t of pending) if (store.starts(t.key) > 1 && store.outcomes(t.key).length === 0) states.get(t.armId)!.unmade.push(t.caseId);

  const kinds = [...new Set(o.suite.cases.map((c) => kindOf(c.id)))].sort();
  const arms = [...states.values()].map((s) => benchArm(o, s, kinds, comparison.changing, comparison.moved(appLabel(s.arm.adapter))));
  return {
    schema: BENCH_SCHEMA,
    createdAt: (o.now?.() ?? new Date()).toISOString(),
    suite: o.suite.name,
    seed: o.seed,
    repeat: o.repeat,
    judge: o.judge?.id ?? null,
    cases: o.suite.cases.map((c) => ({ id: c.id, kind: kindOf(c.id) })),
    arms,
    comparisons: arms.filter(measured).length > 1 ? compareAll(arms, kinds, o.seed) : [],
  };
}
