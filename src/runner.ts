// Runs a suite: produces each case's output (fixed, or from a shell command), evaluates its assertions
// and aggregates the scores.

import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { evaluateAssertion } from "./assertions.ts";
import { summariseRetrieval } from "./assertions/retrieval.ts";
import { formatPercent, summarise } from "./score.ts";
import type { CaseResult, CheckResult, Judge, RunResult, SuiteCase, SuiteConfig } from "./types.ts";
import { HARNESS_VERSION } from "./version.ts";

export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_CONCURRENCY = 4;
/** Output beyond this many bytes is dropped so a runaway command cannot exhaust memory. */
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

export interface RunOptions {
  /** Directory commands run in (run.cwd is resolved against it). Usually the directory of markscheme.yml. */
  cwd: string;
  judge?: Judge;
  now?: () => Date;
  concurrency?: number;
  /** Base environment for commands. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  /** Set when the process could not be started. */
  spawnError?: string;
}

/** Turns a var name into the suffix of MARKSCHEME_VAR_<NAME>: upper case, other characters become "_". */
export function envVarName(name: string): string {
  return `MARKSCHEME_VAR_${name.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`;
}

function killTree(pid: number | undefined, fallback: () => void): void {
  if (pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // The group may already be gone; fall through to killing the direct child.
    }
  }
  fallback();
}

/** Runs one shell command with the case input on stdin. Never rejects. */
export function runCommand(
  command: string,
  opts: { cwd: string; input: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<CommandResult> {
  const started = performance.now();
  return new Promise((done) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;

    const finish = (exitCode: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      const result: CommandResult = {
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        exitCode: timedOut ? null : exitCode,
        durationMs: Math.round(performance.now() - started),
        timedOut,
      };
      if (spawnError !== undefined) result.spawnError = spawnError;
      done(result);
    };

    // detached puts the shell in its own process group, so a timeout can kill everything it started.
    const child = spawn(command, {
      cwd: opts.cwd,
      env: opts.env,
      shell: true,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid, () => child.kill("SIGKILL"));
      // If a stray process still holds the pipes open, do not wait for it forever.
      graceTimer = setTimeout(() => finish(null), 2000);
    }, opts.timeoutMs);

    child.stdout.on("data", (b: Buffer) => {
      if (outBytes < MAX_OUTPUT_BYTES) out.push(b);
      outBytes += b.length;
    });
    child.stderr.on("data", (b: Buffer) => {
      if (errBytes < MAX_OUTPUT_BYTES) err.push(b);
      errBytes += b.length;
    });
    child.on("error", (e) => finish(null, e.message));
    child.on("close", (code) => finish(code));

    // A command that never reads stdin may close it early; that is not an error.
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input);
  });
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T, i);
    }
  });
  await Promise.all(workers);
  return results;
}

function failedChecks(c: SuiteCase, message: string): CheckResult[] {
  return c.assert.map((a, index) => ({
    id: `case:${c.id}/${a.type}#${index}`,
    kind: a.type,
    status: "error",
    score: 0,
    weight: a.weight ?? 1,
    judged: a.type === "llm-rubric",
    message,
  }));
}

async function runCase(c: SuiteCase, config: SuiteConfig, opts: RunOptions): Promise<CaseResult> {
  let output: string;
  let exitCode: number | null;
  let durationMs = 0;

  if (c.output !== undefined) {
    output = c.output;
    exitCode = null;
  } else if (config.run) {
    const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env), MARKSCHEME_INPUT: c.input, MARKSCHEME_CASE_ID: c.id };
    for (const [k, v] of Object.entries(c.vars ?? {})) env[envVarName(k)] = v;
    const timeoutMs = config.run.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const r = await runCommand(config.run.command, {
      cwd: resolve(opts.cwd, config.run.cwd ?? "."),
      input: c.input,
      env,
      timeoutMs,
    });
    output = r.stdout;
    exitCode = r.exitCode;
    durationMs = r.durationMs;
    if (r.timedOut || r.spawnError !== undefined) {
      const message = r.timedOut ? `command timed out after ${timeoutMs} ms and was stopped` : `command could not start: ${r.spawnError}`;
      return { caseId: c.id, output, exitCode, durationMs, checks: failedChecks(c, message) };
    }
  } else {
    return { caseId: c.id, output: "", exitCode: null, durationMs: 0, checks: failedChecks(c, "case has no output and the suite has no run.command") };
  }

  const checks: CheckResult[] = [];
  for (const [index, a] of c.assert.entries()) {
    checks.push(await evaluateAssertion(a, { caseId: c.id, index, output, exitCode, judge: opts.judge, input: c.input }));
  }
  return { caseId: c.id, output, exitCode, durationMs, checks };
}

/** Runs every case (bounded concurrency, results in case order) and scores the run. */
export async function runSuite(config: SuiteConfig, opts: RunOptions): Promise<RunResult> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const cases = await mapLimit(config.cases, opts.concurrency ?? DEFAULT_CONCURRENCY, (c) => runCase(c, config, opts));
  const summary = summarise(cases.flatMap((c) => c.checks));

  const failureReasons: string[] = [];
  if (summary.overall === null) failureReasons.push("no checks ran, so there is no score");
  else if (summary.overall < config.threshold) {
    failureReasons.push(`score ${formatPercent(summary.overall)} is below the threshold of ${formatPercent(config.threshold)}`);
  }
  if (config.requireJudge && summary.judgeSkipped > 0) {
    const who = opts.judge ? `judge ${opts.judge.id} unavailable` : "no judge configured";
    failureReasons.push(`judge required but ${summary.judgeSkipped} judged check${summary.judgeSkipped === 1 ? " was" : "s were"} skipped (${who})`);
  }

  const result: RunResult = {
    schema: "markscheme.run/v1",
    suite: config.name,
    startedAt,
    finishedAt: now().toISOString(),
    harnessVersion: HARNESS_VERSION,
    judge: { id: opts.judge?.id ?? null, available: opts.judge?.available() ?? false },
    threshold: config.threshold,
    passed: failureReasons.length === 0,
    failureReasons,
    summary,
    cases,
  };
  const retrieval = summariseRetrieval(cases.flatMap((c) => c.checks));
  if (retrieval) result.retrieval = retrieval;
  return result;
}
