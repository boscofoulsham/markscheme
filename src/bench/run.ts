// Runs every arm on every case in a fresh temporary folder, stores each attempt as it lands, and builds bench.json.

import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AdapterId, AgentAdapter, AgentResult, AgentUsage, ToolLevel } from "../agents/types.ts";
import { evaluateAssertion, type AssertionContext } from "../assertions.ts";
import type { CalibrationGate } from "../assertions/rubric.ts";
import { isTrajectoryType } from "../assertions/trajectory.ts";
import { outsideSuite } from "../config.ts";
import { UsageError } from "../errors.ts";
import { attemptScore } from "../runner.ts";
import { seededRng } from "../stats/index.ts";
import type { CheckResult, Judge, SuiteCase, SuiteConfig } from "../types.ts";
import { mapLimit } from "../util/concurrency.ts";
import { compareAll, measured, summariseCases } from "./analyse.ts";
import { promptFor, sha256, type Arm } from "./arms.ts";
import { BENCH_SCHEMA, type Bench, type BenchArm, type BenchCase } from "./schema.ts";

export interface BenchOptions {
  suite: SuiteConfig;
  suiteDir: string;
  arms: Arm[];
  kinds: Map<string, string>;
  outDir: string;
  repeat: number;
  seed: number;
  concurrency: number;
  timeoutMs: number;
  retryErrors: boolean;
  judge?: Judge;
  calibration?: CalibrationGate;
  getAdapter: (id: AdapterId) => AgentAdapter;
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

interface Attempt {
  key: string;
  arm: string;
  caseId: string;
  repeat: number;
  status: "ok" | "error" | "skipped";
  reason?: string;
  output?: string;
  model?: string;
  ms?: number;
  usage?: AgentUsage;
  checks?: CheckResult[];
  score?: number | null;
  passed?: boolean | null;
  notes?: string[];
}

/** Hash of every file in a workspace, so a changed workspace reruns its cases. Symbolic links are left out. */
function folderHash(dir: string): string {
  const walk = (d: string): string[] =>
    readdirSync(d)
      .sort()
      .flatMap((name) => {
        const path = join(d, name);
        const stat = lstatSync(path);
        if (stat.isDirectory()) return walk(path);
        return stat.isFile() ? [`${path.slice(dir.length)}:${sha256(readFileSync(path))}`] : [];
      });
  return sha256(walk(dir).join("\n"));
}

function workspaceOf(c: SuiteCase, suiteDir: string): string | undefined {
  const given = c.vars?.["workspace"];
  if (given === undefined) return undefined;
  const outside = outsideSuite(suiteDir, given);
  if (outside) throw new UsageError(`case "${c.id}": vars.workspace ${outside}`);
  const dir = resolve(suiteDir, given);
  try {
    if (statSync(dir).isDirectory()) return dir;
  } catch {
    // Reported below.
  }
  throw new UsageError(`case "${c.id}": vars.workspace ${given} is not a folder`);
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

function write(file: string, value: unknown): void {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 1)}\n`);
  renameSync(`${file}.tmp`, file);
}

function read(file: string): Attempt | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Attempt;
  } catch {
    return undefined; // Missing or half written: run it again.
  }
}

async function runOne(o: BenchOptions, arm: Arm, adapter: AgentAdapter, c: SuiteCase, key: string, repeat: number): Promise<Attempt> {
  const base = { key, arm: arm.id, caseId: c.id, repeat };
  const workspace = workspaceOf(c, o.suiteDir);
  const cwd = mkdtempSync(join(tmpdir(), "markscheme-bench-"));
  const started = performance.now();
  try {
    if (workspace) cpSync(workspace, cwd, { recursive: true, filter: (src) => !lstatSync(src).isSymbolicLink() });
    const tools: ToolLevel = workspace ? "write" : "none";
    let result: AgentResult;
    try {
      result = await adapter.run({
        prompt: promptFor(arm, c.input),
        cwd,
        tools,
        timeoutMs: o.timeoutMs,
        ...(arm.model === undefined ? {} : { model: arm.model }),
        ...(arm.effort === undefined ? {} : { effort: arm.effort }),
      });
    } catch (err) {
      result = { status: "error", reason: (err as Error).message, ms: Math.round(performance.now() - started) };
    }
    if (result.status === "skipped") return { ...base, status: "skipped", reason: result.reason };
    if (result.status === "error") return { ...base, status: "error", reason: result.reason, ms: result.ms, score: 0, passed: false };
    const checks: CheckResult[] = [];
    for (const [index, a] of c.assert.entries()) {
      const ctx: AssertionContext = { caseId: c.id, index, output: result.text, exitCode: 0, input: c.input, durationMs: result.ms };
      if (o.judge) ctx.judge = o.judge;
      if (o.calibration) ctx.calibration = o.calibration;
      checks.push(await evaluateAssertion(a, ctx));
    }
    const { score, passed } = attemptScore(checks);
    const attempt: Attempt = { ...base, status: "ok", output: result.text.slice(0, 100_000), model: result.model, ms: result.ms, checks, score, passed, notes: result.notes };
    if (result.usage) attempt.usage = result.usage;
    return attempt;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const present = (xs: ReadonlyArray<number | null | undefined>): number[] => xs.filter((x): x is number => typeof x === "number");
const meanOrNull = (xs: ReadonlyArray<number | null | undefined>): number | null => {
  const v = present(xs);
  return v.length === 0 ? null : v.reduce((a, b) => a + b, 0) / v.length;
};

function benchCase(caseId: string, kind: string, attempts: readonly Attempt[]): BenchCase {
  const ok = attempts.filter((a) => a.status === "ok");
  return {
    caseId,
    kind,
    attempts: attempts.length,
    errors: attempts.length - ok.length,
    quality: meanOrNull(attempts.map((a) => a.score)),
    passRate: meanOrNull(attempts.map((a) => (typeof a.passed === "boolean" ? Number(a.passed) : null))),
    ms: meanOrNull(ok.map((a) => a.ms)),
    inputTokens: meanOrNull(ok.map((a) => a.usage?.inputTokens)),
    outputTokens: meanOrNull(ok.map((a) => a.usage?.outputTokens)),
    // Zero when usage was reported without a cached figure.
    cachedInputTokens: meanOrNull(ok.map((a) => (a.usage ? (a.usage.cachedInputTokens ?? 0) : null))),
  };
}

function summaries(cases: readonly BenchCase[], seed: number) {
  const over = (pick: (c: BenchCase) => number | null) => summariseCases(present(cases.map(pick)), seed);
  const input = over((c) => c.inputTokens);
  const output = over((c) => c.outputTokens);
  const cachedInput = over((c) => c.cachedInputTokens);
  return {
    quality: over((c) => c.quality),
    passRate: over((c) => c.passRate),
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
}

function benchArm(o: BenchOptions, s: State, kinds: readonly string[], planned: number): BenchArm {
  const scored = s.done.length > 0 && s.done.some((a) => a.status === "ok");
  let status: BenchArm["status"];
  if (s.done.length === 0) status = "skipped";
  else if (!scored) status = "failed";
  else status = s.done.length < planned ? "incomplete" : "complete";
  const cases = o.suite.cases.flatMap((c) => {
    const mine = s.done.filter((a) => a.caseId === c.id);
    return mine.length === 0 ? [] : [benchCase(c.id, o.kinds.get(c.id) ?? "unspecified", mine)];
  });
  const usable = status === "complete" || status === "incomplete";
  const all = summaries(usable ? cases : [], o.seed);
  const errors = s.done.filter((a) => a.status === "error");
  const notes = new Set(s.done.flatMap((a) => a.notes ?? []));
  if (s.arm.skill) notes.add("the skill's SKILL.md text was placed in the prompt; other files of the skill were not provided");
  return {
    id: s.arm.id,
    adapter: s.arm.adapter,
    lab: s.adapter?.lab ?? null,
    model: s.arm.model ?? null,
    effort: s.arm.effort ?? null,
    skill: s.arm.skill ? { path: s.arm.skill.path, sha256: s.arm.skill.sha256 } : null,
    tokenWeight: s.arm.tokenWeight ?? null,
    status,
    reason: s.stopped ?? (status === "failed" ? (errors[0]?.reason ?? "every attempt failed") : null),
    provenLive: s.adapter?.provenLive ?? null,
    modelsReported: [...new Set(s.done.flatMap((a) => (a.model ? [a.model] : [])))].sort(),
    planned,
    completed: s.done.length,
    errors: errors.length,
    notes: [...notes],
    ...all,
    kinds: Object.fromEntries(
      (usable ? kinds : []).map((kind) => {
        const mine = cases.filter((c) => c.kind === kind);
        const { quality, ms, tokens } = summaries(mine, o.seed);
        return [kind, { n: mine.length, quality, ms, tokens }];
      }),
    ),
    cases,
  };
}

export async function runBench(o: BenchOptions): Promise<Bench> {
  checkSuite(o.suite);
  const attemptsDir = join(o.outDir, "attempts");
  mkdirSync(attemptsDir, { recursive: true });
  const cases = new Map(o.suite.cases.map((c) => [c.id, c]));
  const caseHashes = new Map(
    o.suite.cases.map((c) => {
      const workspace = workspaceOf(c, o.suiteDir);
      return [c.id, sha256(JSON.stringify([c.id, c.input, c.assert, workspace ? folderHash(workspace) : null]))];
    }),
  );
  const keyOf = (arm: Arm, t: Planned) =>
    sha256(JSON.stringify([arm.id, arm.adapter, arm.model, arm.effort, arm.skill?.sha256, caseHashes.get(t.caseId), t.repeat, o.judge?.id ?? null])).slice(0, 32);

  const states = new Map<string, State>(o.arms.map((arm) => [arm.id, { arm, adapter: undefined, done: [] }]));
  const plan = planAttempts(o.arms.map((a) => a.id), [...cases.keys()], o.repeat, o.seed);
  const pending: Array<Planned & { key: string }> = [];
  for (const t of plan) {
    const s = states.get(t.armId)!;
    const key = keyOf(s.arm, t);
    const stored = read(join(attemptsDir, `${key}.json`));
    if (stored?.status === "ok" || (stored?.status === "error" && !o.retryErrors)) s.done.push(stored);
    else pending.push({ ...t, key });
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

  await mapLimit(pending, o.concurrency, async (t) => {
    const s = states.get(t.armId)!;
    if (s.stopped !== undefined || !s.adapter) return;
    const attempt = await runOne(o, s.arm, s.adapter, cases.get(t.caseId)!, t.key, t.repeat);
    write(join(attemptsDir, `${t.key}.json`), attempt);
    if (attempt.status === "skipped") s.stopped = attempt.reason ?? "skipped";
    else s.done.push(attempt);
    o.progress?.(`${t.armId}  ${t.caseId}  #${t.repeat}  ${attempt.status}${attempt.score === null || attempt.score === undefined ? "" : ` ${attempt.score.toFixed(2)}`}`);
  });

  const kinds = [...new Set(o.suite.cases.map((c) => o.kinds.get(c.id) ?? "unspecified"))].sort();
  const arms = [...states.values()].map((s) => benchArm(o, s, kinds, cases.size * o.repeat));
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
