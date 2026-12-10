// Runs a suite: produces each case's output (fixed, or from a shell command), evaluates its assertions
// and aggregates the scores.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { maskLeakedAttempt } from "./assertions/memory.ts";
import { evaluateAssertion, type AssertionContext } from "./assertions.ts";
import { summariseRetrieval } from "./assertions/retrieval.ts";
import { loadCalibrationGate, type CalibrationGate } from "./assertions/rubric.ts";
import { isTrajectoryType } from "./assertions/trajectory.ts";
import { addUsage, caseReliability, suiteReliability, usageFromTraces } from "./reliability/index.ts";
import { loadTraces, type TraceSource } from "./traces/index.ts";
import { formatScoreAndThreshold, noScoreReason, summarise } from "./score.ts";
import { agentEnvironment, redactText, secretValues } from "./secrets.ts";
import { mapLimit } from "./util/concurrency.ts";
import { stopProcessGroup } from "./util/process-group.ts";
import type { AttemptResult, CaseResult, CheckResult, Judge, RunResult, SuiteCase, SuiteConfig, Trace, Usage } from "./types.ts";
import { HARNESS_VERSION } from "./version.ts";

export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_CONCURRENCY = 4;
/**
 * Output beyond this many bytes (per stream) is dropped so a runaway command cannot exhaust memory. The cut is
 * recorded: checks that need the whole output then report an error instead of a verdict on part of it.
 */
export const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

export interface RunOptions {
  /** Directory commands run in (run.cwd is resolved against it). Usually the directory of markscheme.yml. */
  cwd: string;
  judge?: Judge;
  now?: () => Date;
  concurrency?: number;
  /**
   * Base environment for commands. Defaults to process.env. Secret-looking variables (API keys, tokens,
   * credentials, judge settings, ACTIONS_*, AWS_*, AZURE_*, URLs with a password) are removed before the agent
   * sees it, unless run.env_passthrough names them. With run.env: minimal only a short list is kept.
   */
  env?: NodeJS.ProcessEnv;
  /** v2: output directory; per-attempt trace directories go under <outDir>/traces. Defaults to the OS temp dir. */
  outDir?: string;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  /** True when the command printed more than the output cap to stdout, so `stdout` holds only the first part. */
  stdoutTruncated: boolean;
  /** The same for stderr. */
  stderrTruncated: boolean;
  /** Set when the process could not be started. */
  spawnError?: string;
  /**
   * True when the command exited but something it started in the background still held stdout or stderr open
   * EXIT_GRACE_MS later. The command's process group was then stopped, and the output is what came before that.
   */
  outputHeldOpen: boolean;
  /**
   * True when the command exited and something it started was still running in its process group, and the runner's
   * signal to that group reached it (see stopProcessGroup). A process that left the group (setsid) cannot be seen, so
   * it never makes this true. Always false on Windows, where the runner does not stop background processes.
   */
  backgroundStopped: boolean;
}

/**
 * How long, after the command exits, the runner waits for stdout and stderr to close. A process the command left in
 * the background can hold them open; after this the runner stops the process group and keeps the output so far.
 */
export const EXIT_GRACE_MS = 2000;

/**
 * The note on every check of an attempt whose command left a process holding its output open, when the runner then
 * stopped something in the command's process group. The holder itself may have left the group, so the note does not
 * say it was stopped.
 */
export const OUTPUT_HELD_OPEN_NOTE = `the command exited, but a process it left running kept its output open, so after ${EXIT_GRACE_MS / 1000} s markscheme stopped the command's process group and kept the output printed until then`;

/**
 * The note on every check of an attempt whose command left a process holding its output open, when nothing was left
 * in the command's process group to stop: the holder left the group (setsid), so the runner could not stop it.
 */
export const OUTPUT_LEFT_OPEN_NOTE = `the command exited, but a process it left running kept its output open, so after ${EXIT_GRACE_MS / 1000} s markscheme stopped reading and kept the output printed until then`;

/**
 * The note on every check of an attempt whose command left something running in its process group that did not hold
 * its output. Nothing is said when nothing was left in the group: a process that left it (setsid) cannot be seen.
 */
export const BACKGROUND_STOPPED_NOTE = "the command exited and left a process running in its process group, so markscheme stopped that process group";

/** The notes the runner adds to a check's details. Rejudge carries them over: they say what happened, and change no score. */
export const RUNNER_NOTES: readonly string[] = [OUTPUT_HELD_OPEN_NOTE, OUTPUT_LEFT_OPEN_NOTE, BACKGROUND_STOPPED_NOTE];

/** The runner's note for a command's result, if any (see RUNNER_NOTES). */
export function runnerNote(r: Pick<CommandResult, "outputHeldOpen" | "backgroundStopped">): string | undefined {
  if (r.outputHeldOpen) return r.backgroundStopped ? OUTPUT_HELD_OPEN_NOTE : OUTPUT_LEFT_OPEN_NOTE;
  return r.backgroundStopped ? BACKGROUND_STOPPED_NOTE : undefined;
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

/** Keeps the first `maxBytes` bytes of a stream and notes whether more came. */
interface CappedOutput {
  add(chunk: Buffer): void;
  text(): string;
  truncated(): boolean;
}

/** The length of the longest prefix of buf that does not end inside a UTF-8 character. */
export function completeUtf8Length(buf: Buffer): number {
  let start = buf.length - 1;
  // Step back over continuation bytes (10xxxxxx), at most three, to the lead byte of the last character.
  while (start >= 0 && buf.length - start <= 4 && (buf[start]! & 0xc0) === 0x80) start--;
  if (start < 0) return buf.length;
  const lead = buf[start]!;
  const needed = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return buf.length - start < needed ? start : buf.length;
}

function cappedOutput(maxBytes: number): CappedOutput {
  const chunks: Buffer[] = [];
  let kept = 0;
  let truncated = false;
  return {
    add(chunk) {
      const room = maxBytes - kept;
      if (chunk.length > room) truncated = true;
      if (room <= 0) return;
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      chunks.push(part);
      kept += part.length;
    },
    // A cut can fall inside a multi-byte character: drop that partial character rather than decode it as U+FFFD.
    text: () => {
      const all = Buffer.concat(chunks);
      return (truncated ? all.subarray(0, completeUtf8Length(all)) : all).toString("utf8");
    },
    truncated: () => truncated,
  };
}

/**
 * Runs one shell command with the case input on stdin. Never rejects. Each stream keeps at most `maxOutputBytes`
 * bytes (default MAX_OUTPUT_BYTES); stdoutTruncated and stderrTruncated say whether more was printed. On POSIX the
 * command runs in a process group of its own, and once it exits, whatever it left running there is stopped
 * (stopProcessGroup) before the promise resolves, so nothing it started outlives the attempt.
 */
export function runCommand(
  command: string,
  opts: { cwd: string; input: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxOutputBytes?: number },
): Promise<CommandResult> {
  const started = performance.now();
  return new Promise((done) => {
    const out = cappedOutput(opts.maxOutputBytes ?? MAX_OUTPUT_BYTES);
    const err = cappedOutput(opts.maxOutputBytes ?? MAX_OUTPUT_BYTES);
    let timedOut = false;
    let outputHeldOpen = false;
    let collecting = true;
    let stopping = false;
    let exitedAt: number | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    const finish = (exitCode: number | null, extra: { spawnError?: string; backgroundStopped?: boolean } = {}) => {
      const result: CommandResult = {
        stdout: out.text(),
        stderr: err.text(),
        exitCode: timedOut ? null : exitCode,
        // The command's own run time: what came after it exited (the grace period, stopping the group) is not counted.
        durationMs: Math.round((exitedAt ?? performance.now()) - started),
        timedOut,
        stdoutTruncated: out.truncated(),
        stderrTruncated: err.truncated(),
        outputHeldOpen,
        backgroundStopped: extra.backgroundStopped === true && !timedOut,
      };
      if (extra.spawnError !== undefined) result.spawnError = extra.spawnError;
      done(result);
    };

    // The output is kept as it was at this point; anything printed while the group is stopped is not.
    const stopThenFinish = (exitCode: number | null) => {
      if (stopping) return;
      stopping = true;
      collecting = false;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      void stopProcessGroup(child.pid).then((backgroundStopped) => finish(exitCode, { backgroundStopped }));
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
      graceTimer = setTimeout(() => stopThenFinish(null), 2000);
    }, opts.timeoutMs);

    child.stdout.on("data", (b: Buffer) => {
      if (collecting) out.add(b);
    });
    child.stderr.on("data", (b: Buffer) => {
      if (collecting) err.add(b);
    });
    child.on("error", (e) => {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      finish(null, { spawnError: e.message });
    });
    // "close" waits for every holder of stdout and stderr, which includes processes the command left in the
    // background. So once the command itself exits, the timeout no longer applies: wait EXIT_GRACE_MS for the pipes
    // to close, then stop the process group and finish with the command's own exit code. When the pipes do close,
    // the group is stopped too, since a background process that redirected its output does not hold them.
    child.on("exit", (code) => {
      exitedAt = performance.now();
      if (timedOut) return;
      clearTimeout(timer);
      graceTimer = setTimeout(() => {
        outputHeldOpen = true;
        stopThenFinish(code);
      }, EXIT_GRACE_MS);
    });
    child.on("close", (code) => stopThenFinish(code));

    // A command that never reads stdin may close it early; that is not an error.
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input);
  });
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

function markAttempt(check: CheckResult, attempt: number): void {
  check.id = `${check.id}@${attempt}`;
  check.details = { ...(check.details ?? {}), attempt };
}

/** Everything one attempt produced, before it is folded into a CaseResult. */
interface AttemptRun {
  output: string;
  /** True when the command's stdout went over the output cap and `output` is its first part. */
  outputTruncated: boolean;
  exitCode: number | null;
  durationMs: number;
  checks: CheckResult[];
  traces: Trace[];
  traceFiles: string[];
}

/**
 * The agent's per-attempt trace directory as a trace source, read with every subfolder (see loadTraces), or nothing
 * when the agent removed the directory.
 */
function traceFilesIn(dir: string): TraceSource[] {
  return existsSync(dir) ? [{ path: dir, allSubfolders: true }] : [];
}

/** Marks a trace path that lies outside both folders and came from no `traces:` entry, so only its file name is stored. */
export const OUTSIDE_FOLDERS_NOTE = "(outside the suite and results folders, so only the file name is kept)";

/**
 * A `traces:` path with a leading `~` (alone, or followed by a slash) replaced by the home folder (os.homedir(), which
 * reads HOME where it is set). Other paths are returned as they are. Run and rejudge both read a case's `traces:`
 * through this, so they find the same files.
 */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/") || (sep === "\\" && path.startsWith("~\\"))) return join(home, path.slice(2));
  return path;
}

/** A case's `traces:` paths as the runner and rejudge read them: with `~` expanded (see expandHome). */
export function suiteTracePaths(c: SuiteCase): string[] {
  return (c.traces ?? []).map((path) => expandHome(path));
}

/** The start of the stored path of a file that `traces:` entry `entry` (1-based) gave, outside both folders. */
export function suiteTracesMarker(entry: number): string {
  return `[suite traces: entry ${entry}]`;
}

/** Reads the entry number from a stored path that starts with suiteTracesMarker, or returns undefined. */
export function suiteTracesEntry(stored: string): number | undefined {
  const match = /^\[suite traces: entry ([1-9]\d{0,5})\] /.exec(stored);
  return match === null ? undefined : Number(match[1]);
}

/**
 * The `traces:` entry (1-based) that gives `absolute`, with the file's path relative to the folder that holds the
 * entry: the entry itself, a file inside it when it is a folder, or the `<entry>.jsonl` beside it (see loadTraces).
 */
function fromSuiteTraces(absolute: string, suiteDir: string, suiteTraces: readonly string[]): { entry: number; path: string } | undefined {
  const file = resolve(absolute);
  for (const [index, configured] of suiteTraces.entries()) {
    const entry = resolve(suiteDir, expandHome(configured));
    if (file === entry || file === `${entry}.jsonl` || isInside(entry, file)) return { entry: index + 1, path: relative(dirname(entry), file) || basename(file) };
  }
  return undefined;
}

/**
 * How a trace path is stored in results.json, which can be published: relative to the suite folder when inside it,
 * otherwise relative to the results folder (outDir) when inside that. A file outside both that a `traces:` entry of
 * the case gave (`suiteTraces`, as the suite file has them) is stored as suiteTracesMarker(entry) and its path
 * relative to the folder that holds the entry, and rejudge reads that entry again from the suite file. Any other
 * file is stored as its file name with OUTSIDE_FOLDERS_NOTE. Never an absolute path, so a home folder or user name
 * does not leak.
 */
export function storedTracePath(absolute: string, suiteDir: string, outDir: string | undefined, suiteTraces: readonly string[] = []): string {
  if (isInside(suiteDir, absolute)) return relative(resolve(suiteDir), resolve(absolute)) || ".";
  if (outDir !== undefined && isInside(outDir, absolute)) return relative(resolve(outDir), resolve(absolute)) || ".";
  const given = fromSuiteTraces(absolute, suiteDir, suiteTraces);
  if (given !== undefined) return `${suiteTracesMarker(given.entry)} ${given.path}`;
  return `${basename(absolute)} ${OUTSIDE_FOLDERS_NOTE}`;
}

/** True when `path` is `root` or lies under it, compared as resolved paths. */
export function isInside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

/**
 * Directory name for a case's traces: a readable slug plus 12 hex characters of the id's SHA-256, so two ids
 * never share a directory and no id (not even "." or "..") can name a path outside the traces folder.
 */
export function traceDirName(caseId: string): string {
  const slug = caseId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60);
  return `${slug === "" ? "case" : slug}-${createHash("sha256").update(caseId).digest("hex").slice(0, 12)}`;
}

/**
 * Empties and creates one attempt's trace directory. Refuses when the directory would fall outside `root`, or
 * when the traces folder, the case folder or the attempt folder is a symbolic link (the agent can write there,
 * and a link would make the clean-up delete files elsewhere).
 */
export function prepareTraceDir(root: string, caseId: string, attempt: number): string {
  const caseDir = join(root, traceDirName(caseId));
  const dir = join(caseDir, String(attempt));
  if (!isInside(root, dir) || resolve(dir) === resolve(root)) throw new Error(`trace directory ${dir} is outside ${root}`);
  for (const path of [root, caseDir, dir]) {
    let link = false;
    try {
      link = lstatSync(path).isSymbolicLink();
    } catch {
      // Not there yet: nothing to check.
    }
    if (link) throw new Error(`trace directory ${path} is a symbolic link, so it was not cleaned`);
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** What every case of one run shares: the calibration gate (when the suite asks for one) and the secrets to redact. */
interface SuiteContext {
  gate: CalibrationGate | undefined;
  /** secretValues of the run's environment, the same values writeResults redacts from what it stores. */
  secrets: readonly string[];
}

/**
 * The copy of an attempt's output that the judge gets. An output the command printed is redacted as writeResults
 * redacts results.json (redactText with the same secret values), so the judge never receives a secret that redaction
 * finds, and run and rejudge judge the same text. A fixed output comes from the suite file, and rejudge judges the
 * suite's own copy of it, so it is sent as it is.
 */
export function judgeOutput(output: string, fixed: boolean, secrets: readonly string[]): string {
  return fixed ? output : redactText(output, secrets);
}

async function runAttempt(c: SuiteCase, attempt: number, repeat: number, config: SuiteConfig, opts: RunOptions, suite: SuiteContext): Promise<AttemptRun> {
  let output: string;
  let outputTruncated = false;
  let exitCode: number | null;
  let durationMs = 0;
  let note: string | undefined;
  const tracePaths: TraceSource[] = suiteTracePaths(c);

  if (c.output !== undefined) {
    output = c.output;
    exitCode = null;
  } else if (config.run) {
    const env: NodeJS.ProcessEnv = { ...agentEnvironment(opts.env ?? process.env, config.run.envPassthrough, config.run.env), MARKSCHEME_INPUT: c.input, MARKSCHEME_CASE_ID: c.id };
    for (const [k, v] of Object.entries(c.vars ?? {})) env[envVarName(k)] = v;
    let traceDir: string | undefined;
    if (needsTraces(c) || repeat > 1) {
      // v2: each attempt gets its own trace directory; agents write OTel GenAI JSONL there.
      env.MARKSCHEME_ATTEMPT = String(attempt);
      try {
        traceDir = prepareTraceDir(join(opts.outDir ?? join(tmpdir(), "markscheme"), "traces"), c.id, attempt);
      } catch (err) {
        return { output: "", outputTruncated: false, exitCode: null, durationMs: 0, checks: failedChecks(c, (err as Error).message), traces: [], traceFiles: [] };
      }
      env.MARKSCHEME_TRACES_DIR = traceDir;
    }
    const timeoutMs = config.run.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const r = await runCommand(config.run.command, {
      cwd: resolve(opts.cwd, config.run.cwd ?? "."),
      input: c.input,
      env,
      timeoutMs,
    });
    output = r.stdout;
    outputTruncated = r.stdoutTruncated;
    exitCode = r.exitCode;
    durationMs = r.durationMs;
    note = runnerNote(r);
    if (r.timedOut || r.spawnError !== undefined) {
      const message = r.timedOut ? `command timed out after ${timeoutMs} ms and was stopped` : `command could not start: ${r.spawnError}`;
      return { output, outputTruncated, exitCode, durationMs, checks: failedChecks(c, message), traces: [], traceFiles: [] };
    }
    if (traceDir !== undefined) for (const f of traceFilesIn(traceDir)) tracePaths.push(f);
  } else {
    return { output: "", outputTruncated: false, exitCode: null, durationMs: 0, checks: failedChecks(c, "case has no output and the suite has no run.command"), traces: [], traceFiles: [] };
  }

  let traces: Trace[] | undefined;
  let traceErrors: string[] | undefined;
  let traceNotes: string[] | undefined;
  let traceFiles: string[] = [];
  if (tracePaths.length > 0) {
    try {
      const loaded = await loadTraces(tracePaths, opts.cwd, (absolute) => storedTracePath(absolute, opts.cwd, opts.outDir, c.traces));
      traces = loaded.traces;
      traceFiles = loaded.files;
      if (loaded.errors.length > 0) traceErrors = loaded.errors;
      if (loaded.notes.length > 0) traceNotes = loaded.notes;
    } catch (err) {
      // A trace problem must never sink the run: trajectory checks report it as an error instead.
      traces = [];
      traceErrors = [`could not read traces: ${(err as Error).message}`];
    }
  }

  const checks: CheckResult[] = [];
  const judged = judgeOutput(output, c.output !== undefined, suite.secrets);
  for (const [index, a] of c.assert.entries()) {
    // Only llm-rubric sends the output to the judge; every other check reads the output as the command printed it.
    const ctx: AssertionContext = { caseId: c.id, index, output: a.type === "llm-rubric" ? judged : output, exitCode, judge: opts.judge, input: c.input };
    if (traces !== undefined) ctx.traces = traces;
    if (traceErrors !== undefined) ctx.traceErrors = traceErrors;
    if (traceNotes !== undefined) ctx.traceNotes = traceNotes;
    if (needsTraces(c) || repeat > 1) ctx.durationMs = durationMs;
    if (suite.gate !== undefined) ctx.calibration = suite.gate;
    if (outputTruncated) ctx.outputCutAtBytes = MAX_OUTPUT_BYTES;
    const check = await evaluateAssertion(a, ctx);
    if (note !== undefined) check.details = { ...check.details, note };
    checks.push(check);
  }
  return { output, outputTruncated, exitCode, durationMs, checks, traces: traces ?? [], traceFiles };
}

function needsTraces(c: SuiteCase): boolean {
  return c.traces !== undefined || c.assert.some((a) => isTrajectoryType(a.type));
}

/**
 * Mean score over non-skipped checks (errors count 0), weighted by check weight as in summarise. passed is
 * null when no check ran (every check was skipped), so a skipped attempt counts as neither a pass nor a fail.
 */
export function attemptScore(checks: readonly CheckResult[]): { score: number | null; passed: boolean | null } {
  const s = summarise([...checks]);
  const ran = checks.filter((k) => k.status !== "skipped");
  return { score: s.overall, passed: ran.length === 0 ? null : ran.every((k) => k.status === "pass") };
}

/**
 * When a privacy-leak check on the attempt did not pass, masks what it would find (with every privacy-leak value
 * on the case), and any piece of it, in the output and in the message and details of every other check, before
 * results.json, summary.md and the report store them. See maskLeakedAttempt. This also covers attempts that
 * stopped early, such as a timeout.
 */
function maskLeaks(c: SuiteCase, run: AttemptRun): AttemptRun {
  const privacyValues = c.assert.filter((a) => a.type === "privacy-leak").map((a) => a.value);
  return { ...run, ...maskLeakedAttempt(privacyValues, run.output, run.checks) };
}

async function runCase(c: SuiteCase, config: SuiteConfig, opts: RunOptions, suite: SuiteContext): Promise<CaseResult> {
  const repeat = c.repeat ?? config.repeat ?? 1;
  const runs: AttemptRun[] = [];
  // Attempts of one case run one after another, so a flaky agent's attempts do not compete for resources.
  for (let attempt = 1; attempt <= repeat; attempt++) {
    const run = maskLeaks(c, await runAttempt(c, attempt, repeat, config, opts, suite));
    // Every check of a repeated case, including those of an attempt that failed before its checks ran, carries
    // its attempt: an "@<attempt>" id suffix and details.attempt, so ids stay unique across attempts.
    if (repeat > 1) for (const check of run.checks) markAttempt(check, attempt);
    runs.push(run);
  }
  const first = runs[0] as AttemptRun;
  const result: CaseResult = { caseId: c.id, output: first.output, exitCode: first.exitCode, durationMs: first.durationMs, checks: runs.flatMap((r) => r.checks), input: c.input };
  if (first.outputTruncated) result.outputTruncated = true;

  const traced = needsTraces(c);
  if (repeat > 1 || traced) {
    const attempts: AttemptResult[] = runs.map((r, i) => {
      const { score, passed } = attemptScore(r.checks);
      const a: AttemptResult = { attempt: i + 1, output: r.output, exitCode: r.exitCode, durationMs: r.durationMs, score, passed };
      a.usage = usageFromTraces(r.traces, r.durationMs);
      if (r.traceFiles.length > 0) a.traceFiles = r.traceFiles;
      if (r.outputTruncated) a.outputTruncated = true;
      return a;
    });
    result.usage = addUsage(attempts.map((a) => a.usage as Usage));
    const files = attempts.flatMap((a) => a.traceFiles ?? []);
    if (files.length > 0) result.traceFiles = files;
    if (repeat > 1) {
      result.attempts = attempts;
      result.reliability = caseReliability(attempts);
    }
  }
  return result;
}

/** Runs every case (bounded concurrency, results in case order) and scores the run. */
export async function runSuite(config: SuiteConfig, opts: RunOptions): Promise<RunResult> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const suite: SuiteContext = {
    gate: config.calibration ? loadCalibrationGate(config.calibration, opts.cwd) : undefined,
    secrets: secretValues(opts.env ?? process.env),
  };
  const cases = await mapLimit(config.cases, opts.concurrency ?? DEFAULT_CONCURRENCY, (c) => runCase(c, config, opts, suite));
  const summary = summarise(cases.flatMap((c) => c.checks));

  const failureReasons: string[] = [];
  if (summary.overall === null) failureReasons.push(noScoreReason(summary));
  else if (summary.overall < config.threshold) {
    const [score, threshold] = formatScoreAndThreshold(summary.overall, config.threshold);
    failureReasons.push(`score ${score} is below the threshold of ${threshold}`);
  }
  if (config.requireJudge && summary.judgeSkipped > 0) {
    const who = !opts.judge || opts.judge.id === "none" ? "no judge configured" : `judge ${opts.judge.id} unavailable`;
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
  const reliability = suiteReliability(cases);
  if (reliability) result.reliability = reliability;
  if (config.badge !== undefined) result.badgeMetric = config.badge;
  return result;
}
