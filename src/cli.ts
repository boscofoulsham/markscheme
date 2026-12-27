#!/usr/bin/env node
// markscheme command line. Runs under Node >= 22.18 with native type stripping, so only erasable
// TypeScript syntax is used here. Other loops (judge, handbacks, copy) are imported lazily.

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse as parseYaml, stringify as toYaml } from "yaml";
import { MAX_RESULTS_BYTES } from "./compare/load.ts";
import { ConfigError, loadSuite } from "./config.ts";
import { toPromptfooConfig } from "./promptfoo.ts";
import { MAX_OUTPUT_BYTES, runSuite } from "./runner.ts";
import { badgeFor, formatPercent, formatScoreAndThreshold, mockJudgeText, passHatKFallback, passHatKGap, reliabilityLines } from "./score.ts";
import { UsageError } from "./errors.ts";
import { MAX_REPEAT } from "./config.ts";
import { isInside } from "./runner.ts";
import { hiddenVariableNames, redactRun, secretValues } from "./secrets.ts";
import { markdownCell } from "./util/markdown.ts";
import type { CliIo, CommandHandler, Judge, RunResult, SuiteReliability, WeeklyReport } from "./types.ts";
import { HARNESS_VERSION } from "./version.ts";

export type { CliIo } from "./types.ts";

/** Exit codes: 0 passed, 1 failed the threshold or a required judge, 2 usage or config error. */
export const EXIT_PASS = 0;
export const EXIT_FAIL = 1;
export const EXIT_CONFIG = 2;

const HELP = `markscheme ${HARNESS_VERSION}: small, honest eval loops for AI agents

Usage:
  markscheme run [--config markscheme.yml] [--out .markscheme] [--require-judge] [--judge <spec>] [--repeat <k>]
                 [--judge-cache <dir>] [--escalate-to <spec>] [--defer-judge]
  markscheme rejudge --results <results.json> [--config markscheme.yml] [--out .markscheme] [--judge <spec>]
                     [--require-judge] [--judge-cache <dir>] [--escalate-to <spec>] [--repeat <k>]
  markscheme badge --results <results.json> [--label markscheme]
  markscheme report --results <results.json> [--out report.html]
  markscheme compare <baseline-results.json> <candidate-results.json> [--fail-on-regression none|significant|any]
                     [--alpha 0.05] [--markdown <file>] [--json] [--iterations 5000] [--seed 1] [--allow-missing]
                     [--allow-skipped]
  markscheme calibrate --labels <labels.jsonl> --rubric <rubric.md> (--judge <spec> | --verdicts <verdicts.jsonl>) [--out calibration.json]
                       [--seed 1] [--split 0.2,0.4,0.4] [--iterations 2000] [--rubric-id <id>] [--json]
  markscheme review <results.json | traces file or dir | labels.jsonl> [--labels labels.jsonl] [--port 4317] [--no-open]
                   [--host <address> --allow-remote]
  markscheme taxonomy --labels <labels.jsonl> [--min-count 2] [--json] [--write] [--judge <spec>] [--max-modes 8]
  markscheme export-cases --labels <labels.jsonl> [--out regression-cases.yml] [--mode <failure mode>] [--force]
  markscheme synth --dimensions <dims.yml> [--count 30] [--seed 1] [--judge <spec>] [--dedupe 0.8]
                   [--out synth-review.yml] [--force] [--json]
  markscheme weekly [--dir <memory clone>] [--week YYYY-Www] [--write-lessons] [--judge <spec>]
  markscheme copy <files...> [--sources sources.yml] [--config copy.yml] [--out .markscheme/copy] [--judge <spec>] [--require-judge]
                  [--escalate-to <spec>]
  markscheme export-promptfoo [--config markscheme.yml]
  markscheme --version | --help

Agents that say "done" (v3; each prints its own help with --help):
  markscheme verify --handback <file.json | -> [--repo .] [--checker auto|claude|codex|gemini|antigravity|generic] [--json]
  markscheme setup <claude|codex|gemini|antigravity> [--write]    the MCP server and the stop hook for an app
  markscheme mcp                                      the MCP server (stdio)
  markscheme hook stop --app <claude|codex|gemini>    called by the app when an agent tries to finish
  markscheme runs [--json]                            live run state and verdicts
  markscheme loop record|diagnose|check|status|reset  stops a review loop that is not converging
  markscheme write-evals --target <repo | skill | file> [--goal "..."] --out <dir>
  markscheme improve --target <file> --suite <dir> [--failures <labels.jsonl | results.json>]
  markscheme improve --apply <report folder>
  markscheme bench --suite <markscheme.yml> --arms <arms.yml>
  markscheme choose --bench <bench.json> --kind <job kind>

Judge specs: anthropic:<model>, openai-compatible:<model>, claude-cli[:<model>], mock[:<fixture.json>], none.
MARKSCHEME_JUDGE in the environment overrides --judge and any judge in a config file.
--escalate-to <spec> (or judge.escalate_to in the suite) asks a second judge when the first cannot decide.
run caches judge answers only with --judge-cache <dir>. The agent must not be able to write to that folder:
a cached answer is trusted as it is.

Untrusted agents: the agent runs as the same user as markscheme and can read its environment, so keep the
judge key out of the job that runs the agent. Use "run --defer-judge" there: no judge is built, judged checks
are skipped, and the exit code is 0 once results are written. Then use "rejudge" in a separate job that holds
the key and runs no agent code: it judges the stored outputs and applies the threshold and --require-judge.
Give rejudge the same --repeat as the run, if any. The stored outputs have secrets replaced with "***", and the
judge sees them so. On an output that holds "***", a check the run failed stays failed, and a check the run passed
that fails on the stored copy becomes an error. Usage is worked out again from the trace files.

Exit codes: 0 passed (with run --defer-judge: the run finished), 1 below threshold or judge required but
skipped, 2 usage or config error.
`;


const defaultIo = (): CliIo => ({
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
  env: process.env,
  cwd: process.cwd(),
});

/**
 * Builds the judge. With no cacheDir, answers are not cached on disk. With escalateTo, a second judge is asked
 * once whenever the first cannot decide (see withEscalation in src/judge/index.ts).
 */
async function makeJudge(spec: string | undefined, io: CliIo, cacheDir: string | undefined, escalateTo?: string): Promise<Judge> {
  const mod = (await import("./judge/index.ts")) as {
    createJudge: (spec: string | undefined, env: Record<string, string | undefined>, opts: { cacheDir?: string; escalateTo?: string }) => Judge;
  };
  const judge = mod.createJudge(spec, io.env, { ...(cacheDir === undefined ? {} : { cacheDir }), ...(escalateTo === undefined ? {} : { escalateTo }) });
  // A judge that was asked for but cannot run (a key not set, say) would otherwise show only as "(no judge)".
  if (judge.id !== "none" && !judge.available() && judge.unavailableReason !== undefined) {
    io.stderr(`markscheme: judge ${judge.id} is not available (${judge.unavailableReason}), so judged checks are skipped\n`);
  }
  return judge;
}

/**
 * Says on stderr why a judge that was asked for skipped judged checks, once per reason (at most 3), when it seemed
 * available at the start (a claude-cli judge that is not signed in, say). Otherwise the reason is only in summary.md.
 */
export function noteJudgeSkips(run: RunResult, io: Pick<CliIo, "stderr">): void {
  if (run.judge.id === null || run.judge.id === "none" || !run.judge.available) return;
  const reasons = new Set<string>();
  for (const check of run.cases.flatMap((c) => c.checks)) {
    if (check.status === "skipped" && check.message.startsWith("judge skipped: ")) reasons.add(check.message.slice("judge skipped: ".length));
  }
  for (const reason of [...reasons].slice(0, 3)) io.stderr(`markscheme: judge ${run.judge.id} skipped judged checks: ${truncateForLine(reason)}\n`);
}

const truncateForLine = (text: string): string => (text.length > 200 ? `${text.slice(0, 197)}...` : text).replace(/\s+/g, " ");

/** Variables that hold a judge key or judge setting. Their presence where the agent runs defeats --defer-judge. */
const JUDGE_KEY_VARS: readonly string[] = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "MARKSCHEME_JUDGE"];

/** The judge key variables set in `env`, for the --defer-judge warning. */
function judgeKeysPresent(env: Record<string, string | undefined>): string[] {
  return JUDGE_KEY_VARS.filter((name) => (env[name] ?? "").trim() !== "");
}

/** The judge cache folder named with --judge-cache, if any, resolved against the working directory. */
function judgeCacheDir(value: string | undefined, io: CliIo): string | undefined {
  return value === undefined ? undefined : resolve(io.cwd, value);
}

/** Judged checks whose answer came from the disk cache rather than a fresh judge call. */
export function cachedJudgedCount(run: RunResult): number {
  return run.cases.reduce((n, c) => n + c.checks.filter((k) => k.judged && k.details?.cached === true).length, 0);
}

function cachedLine(run: RunResult): string | undefined {
  const n = cachedJudgedCount(run);
  return n === 0 ? undefined : `${n} judged answer${n === 1 ? "" : "s"} came from the cache`;
}

/** A check's name in the summary: its id without the exact "case:<caseId>/" prefix, so case ids with "/" work. */
export function checkName(checkId: string, caseId: string): string {
  const prefix = `case:${caseId}/`;
  return checkId.startsWith(prefix) ? checkId.slice(prefix.length) : checkId;
}

/** What follows the score in a headline: "(no judge)" when a judged check was skipped, "(mock judge)" when a mock judge gave a verdict. */
function scoreMarks(run: RunResult): string {
  return `${run.summary.judgeSkipped > 0 ? " (no judge)" : ""}${mockJudgeText(run) === null ? "" : " (mock judge)"}`;
}

/** Markdown report: headline, scores, failure reasons, then one row per check. */
export function renderSummary(run: RunResult): string {
  const s = run.summary;
  const lines: string[] = [];
  lines.push(`## markscheme: ${markdownCell(run.suite)}`, "");
  const verdict = run.passed ? "passed" : "failed";
  const mock = mockJudgeText(run);
  lines.push(
    `**${formatPercent(s.overall)}${scoreMarks(run)}** against a threshold of ${formatPercent(run.threshold)}: **${verdict}**`,
    "",
  );
  if (mock !== null) lines.push(`**Mock judge:** ${markdownCell(mock)}.`, "");
  lines.push("| Overall | Deterministic | Judged | Pass | Fail | Error | Skipped |", "|---|---|---|---|---|---|---|");
  lines.push(
    `| ${formatPercent(s.overall)} | ${formatPercent(s.deterministic)} | ${formatPercent(s.judged)} | ${s.counts.pass} | ${s.counts.fail} | ${s.counts.error} | ${s.counts.skipped} |`,
    "",
  );
  const judge = run.judge.id ? `${run.judge.id} (${run.judge.available ? "available" : "not available"})` : "none";
  lines.push(`Judge: ${markdownCell(judge)}. Harness ${run.harnessVersion}.`, "");
  const fromCache = cachedLine(run);
  if (fromCache) lines.push(`${fromCache.charAt(0).toUpperCase()}${fromCache.slice(1)}.`, "");
  const badgeNote = passHatKFallback(run);
  if (badgeNote !== null) lines.push(`${markdownCell(badgeNote.charAt(0).toUpperCase() + badgeNote.slice(1))}.`, "");
  if (run.retrieval) lines.push(`Retrieval: ${retrievalLine(run)}.`, "");
  for (const line of reliabilityLines(run)) lines.push(`${markdownCell(line.charAt(0).toUpperCase() + line.slice(1))}.`, "");
  if (run.failureReasons.length > 0) {
    lines.push("Why it failed:", "");
    for (const r of run.failureReasons) lines.push(`- ${markdownCell(r)}`);
    lines.push("");
  }
  lines.push("| Case | Check | Status | Score | Message |", "|---|---|---|---|---|");
  for (const c of run.cases) {
    if (c.checks.length === 0) lines.push(`| ${markdownCell(c.caseId)} | (none) | | | |`);
    for (const k of c.checks) {
      const score = k.status === "pass" || k.status === "fail" ? formatPercent(k.score) : "";
      const name = k.location ? `${k.kind} (${k.location.file}:${k.location.line})` : checkName(k.id, c.caseId);
      lines.push(`| ${markdownCell(c.caseId)} | ${markdownCell(name)} | ${k.status} | ${score} | ${markdownCell(k.message)} |`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** "recall@5 0.833, MRR 0.750, nDCG@5 0.792 over 4 checks" (three decimals; n/a when absent). */
export function retrievalLine(run: RunResult): string {
  const r = run.retrieval;
  if (!r) return "none";
  const k = r.k === null ? "k" : String(r.k);
  const f = (x: number) => x.toFixed(3);
  const errored = r.errored > 0 ? ` (${r.errored} errored, counted as 0)` : "";
  return `recall@${k} ${f(r.recall_at_k)}, MRR ${f(r.mrr)}, nDCG@${k} ${f(r.ndcg_at_k)} over ${r.checks} check${r.checks === 1 ? "" : "s"}${errored}`;
}

/** Output path for messages: relative to the working directory when inside it, so logs never show a home folder. */
export function displayPath(path: string, cwd: string): string {
  const rel = relative(cwd, path);
  return rel === "" ? "." : rel.startsWith("..") || isAbsolute(rel) ? path : rel;
}

/**
 * A run with --defer-judge is not finished while judged checks wait for markscheme rejudge, so it never counts as
 * passed: its score leaves those checks out.
 */
function markDeferred(run: RunResult): void {
  const n = run.summary.judgeSkipped;
  if (n === 0) return;
  run.failureReasons.push(`judging deferred: ${n} judged check${n === 1 ? " is" : "s are"} not judged yet, so markscheme rejudge decides the verdict`);
  run.passed = false;
}

const DEFERRED_NOTE =
  "  judging deferred: exit code 0 means the run finished. Run markscheme rejudge on these results, in a job that runs no agent code, to judge them and apply the threshold.\n";

/** Printed by run --defer-judge when no judged check was left to judge: the run is then decided as a normal run. */
const NOTHING_DEFERRED_NOTE = "  nothing deferred: no judged check was left for markscheme rejudge, so the threshold applies now and the exit code gives the verdict.\n";

/** The first check that ended in error, for the console summary: a key or setup problem shows here, not only in summary.md. */
function firstError(run: RunResult): string | null {
  for (const c of run.cases) {
    for (const ch of c.checks) if (ch.status === "error") return `${c.caseId}: ${ch.message ?? "error"}`;
  }
  return null;
}

function shortSummary(run: RunResult, outDir: string, opts: { deferred?: boolean } = {}): string {
  const s = run.summary;
  // A deferred run is not over until rejudge decides it, so its headline says so rather than FAILED.
  const verdict = opts.deferred && s.judgeSkipped > 0 ? "DEFERRED (not judged yet)" : run.passed ? "PASSED" : "FAILED";
  const [score, threshold] = formatScoreAndThreshold(s.overall, run.threshold);
  const parts = [
    `markscheme: ${run.suite}: ${score}${scoreMarks(run)} (threshold ${threshold}) ${verdict}`,
    `  deterministic ${formatPercent(s.deterministic)}, judged ${formatPercent(s.judged)}; ${s.counts.pass} pass, ${s.counts.fail} fail, ${s.counts.error} error, ${s.counts.skipped} skipped`,
  ];
  const mock = mockJudgeText(run);
  if (mock !== null) parts.push(`  mock judge: ${mock}`);
  const err = firstError(run);
  if (err !== null) {
    const more = s.counts.error > 1 ? ` (and ${s.counts.error - 1} more: see summary.md)` : "";
    parts.push(`  first error: ${err.length > 300 ? `${err.slice(0, 297)}...` : err}${more}`);
  }
  const fromCache = cachedLine(run);
  if (fromCache) parts.push(`  ${fromCache}`);
  if (run.retrieval) parts.push(`  retrieval: ${retrievalLine(run)}`);
  for (const line of reliabilityLines(run)) parts.push(`  ${line}`);
  for (const r of run.failureReasons) parts.push(`  - ${r}`);
  parts.push(`  results written to ${outDir}`);
  return `${parts.join("\n")}\n`;
}

const MB = 1024 * 1024;

/** Warns when a results file is over MAX_RESULTS_BYTES, the most markscheme rejudge and markscheme compare read. */
export function warnIfTooLargeToRead(bytes: number, path: string, io: CliIo): void {
  if (bytes <= MAX_RESULTS_BYTES) return;
  io.stderr(
    `markscheme: warning: ${displayPath(path, io.cwd)} is ${(bytes / MB).toFixed(1)} MB, over the ${MAX_RESULTS_BYTES / MB} MB that markscheme rejudge and markscheme compare read, so they will refuse it. ` +
      `Very long agent outputs are the likely cause (up to ${MAX_OUTPUT_BYTES / MB} MB of each attempt's output is kept): cap what the agent prints, or run fewer cases or attempts per suite.\n`,
  );
}

/**
 * Writes results.json, score.json, summary.md and report.html, plus GitHub step summary and outputs when available.
 * Secrets are replaced with "***" in the run first: the values of secret-looking environment variables and the
 * secrets the value rules find (see src/secrets.ts). The names the suite file and the runner give (suite name, case
 * ids, check ids and kinds, the trace paths the suite gives and the runner's trace folders) are kept, so rejudge can
 * match them to the suite file; trace file names the agent chose are redacted (redactRun). Returns the redacted run,
 * which callers print.
 */
export async function writeResults(raw: RunResult, outDir: string, io: CliIo): Promise<RunResult> {
  const run = redactRun(raw, secretValues({ ...process.env, ...io.env }));
  mkdirSync(outDir, { recursive: true });
  const resultsJson = `${JSON.stringify(run, null, 2)}\n`;
  writeFileSync(join(outDir, "results.json"), resultsJson);
  warnIfTooLargeToRead(Buffer.byteLength(resultsJson), join(outDir, "results.json"), io);
  writeFileSync(join(outDir, "score.json"), `${JSON.stringify(badgeFor(run), null, 2)}\n`);
  const badgeNote = passHatKFallback(run);
  if (badgeNote !== null) io.stderr(`markscheme: warning: ${badgeNote}\n`);
  const md = renderSummary(run);
  writeFileSync(join(outDir, "summary.md"), md);
  const { renderHtmlReport } = (await import("./report/index.ts")) as { renderHtmlReport: (r: RunResult) => string };
  const html = renderHtmlReport(run);
  if (html !== "") writeFileSync(join(outDir, "report.html"), html);
  const stepSummary = io.env.GITHUB_STEP_SUMMARY;
  if (stepSummary) appendFileSync(stepSummary, `${md}\n`);
  const ghOutput = io.env.GITHUB_OUTPUT;
  if (ghOutput) {
    const score = run.summary.overall === null ? "" : String(Math.round(run.summary.overall * 10000) / 10000);
    appendFileSync(ghOutput, `score=${score}\npassed=${run.passed}\njudge-skipped=${run.summary.judgeSkipped}\n`);
    // v2 outputs only appear for v2 runs, so v1 workflows see exactly the outputs they did before.
    if (run.reliability) appendFileSync(ghOutput, `pass-hat-k=${passHatKOutput(run, io)}\nrepeat=${run.reliability.k}\n`);
  }
  return run;
}

/**
 * The pass-hat-k action output: pass^k to 4 decimal places when it covers every case, otherwise empty with a warning.
 * A case that ran once is not in pass^k, so a workflow that gates on pass-hat-k would pass a suite whose single-run
 * case always fails.
 */
function passHatKOutput(run: RunResult, io: CliIo): string {
  const gap = passHatKGap(run);
  if (gap !== null) {
    io.stderr(`markscheme: warning: the pass-hat-k output is empty: ${gap}. Set repeat on the suite, not on single cases, to set it\n`);
    return "";
  }
  return String(Math.round((run.reliability as SuiteReliability).passHatK * 10000) / 10000);
}

/** Guard in case the copy loop did not already fail a run whose required judge was skipped. */
function applyRequireJudge(run: RunResult): void {
  if (run.summary.judgeSkipped > 0 && run.passed) {
    run.failureReasons.push(`judge required but ${run.summary.judgeSkipped} judged check(s) were skipped`);
    run.passed = false;
  }
}

/** --defer-judge builds no judge, so the judge flags have nothing to act on: refuse them rather than ignore them. */
function checkDeferJudge(values: { judge?: string; "require-judge": boolean; "judge-cache"?: string; "escalate-to"?: string }): void {
  const clashes = [
    values.judge !== undefined ? "--judge" : "",
    values["require-judge"] ? "--require-judge" : "",
    values["judge-cache"] !== undefined ? "--judge-cache" : "",
    values["escalate-to"] !== undefined ? "--escalate-to" : "",
  ].filter((flag) => flag !== "");
  if (clashes.length > 0) throw new UsageError(`--defer-judge builds no judge, so it cannot be used with ${clashes.join(", ")}. Give those to markscheme rejudge.`);
}

/**
 * Says once per run which variables the agent does not get because they look like secrets, by name only, so a user
 * whose agent needs one knows to list it in run.env_passthrough.
 */
function noteHiddenVariables(env: Record<string, string | undefined>, passthrough: readonly string[] | undefined, io: CliIo): void {
  const hidden = hiddenVariableNames(env, passthrough);
  if (hidden.length > 0) io.stderr(`markscheme: hidden from the agent because they look like secrets or secret settings: ${summariseNames(hidden)}. This is expected; to pass one on, list it in run.env_passthrough (see the Security notes in the README).\n`);
}

/** Prefixes whose settings are hidden as a family; two or more of one family are shown as `AWS_* (3)`. */
const HIDDEN_FAMILIES: readonly string[] = ["ACTIONS_", "AWS_", "AZURE_", "GIT_CONFIG_"];
/** At most this many entries are shown; the rest are counted. */
const MAX_HIDDEN_SHOWN = 10;

/** Sorted names, with families of settings folded and the list capped, so the line stays short in CI shells. */
export function summariseNames(names: readonly string[]): string {
  const entries: string[] = [];
  const folded = new Set<string>();
  for (const family of HIDDEN_FAMILIES) {
    const members = names.filter((n) => n.startsWith(family));
    if (members.length >= 2) {
      entries.push(`${family}* (${members.length})`);
      for (const m of members) folded.add(m);
    }
  }
  for (const n of names) if (!folded.has(n)) entries.push(n);
  entries.sort();
  if (entries.length <= MAX_HIDDEN_SHOWN) return entries.join(", ");
  return `${entries.slice(0, MAX_HIDDEN_SHOWN).join(", ")} and ${entries.length - MAX_HIDDEN_SHOWN} more`;
}

async function cmdRun(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: "string", short: "c", default: "markscheme.yml" },
      out: { type: "string", short: "o", default: ".markscheme" },
      "require-judge": { type: "boolean", default: false },
      judge: { type: "string" },
      repeat: { type: "string" },
      "judge-cache": { type: "string" },
      "escalate-to": { type: "string" },
      "defer-judge": { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  const deferJudge = values["defer-judge"];
  if (deferJudge) checkDeferJudge(values);
  const configPath = resolve(io.cwd, values.config);
  const outDir = resolve(io.cwd, values.out);
  const config = await loadSuite(configPath);
  if (values["require-judge"]) config.requireJudge = true;
  // With the judge deferred, rejudge applies require_judge; here every judged check is skipped on purpose.
  if (deferJudge) config.requireJudge = false;
  if (values.repeat !== undefined) {
    const k = Number(values.repeat);
    if (!Number.isInteger(k) || k < 1 || k > MAX_REPEAT) throw new UsageError(`--repeat must be a whole number from 1 to ${MAX_REPEAT}, got "${values.repeat}"`);
    config.repeat = k;
    // A case's own repeat wins over the suite's in the config, but the command line wins over both.
    for (const c of config.cases) if (c.output === undefined) delete c.repeat;
  }
  // The agent can write to its own tree, so run never reads a judge cache unless one is named on purpose.
  const cacheDir = judgeCacheDir(values["judge-cache"], io);
  const agentDir = resolve(dirname(configPath), config.run?.cwd ?? ".");
  if (cacheDir !== undefined && config.run && (isInside(agentDir, cacheDir) || isInside(dirname(configPath), cacheDir))) {
    io.stderr(
      `markscheme: warning: the judge cache ${displayPath(cacheDir, io.cwd)} is inside the folder the agent runs in. An agent that writes there can forge judge answers.\n`,
    );
  }
  const env = { ...process.env, ...io.env };
  if (deferJudge && config.run) {
    for (const name of judgeKeysPresent(env)) {
      io.stderr(
        `markscheme: warning: ${name} is set. The agent does not get it in its environment, but a process running as the same user can read markscheme's environment. Leave it out of the job that runs the agent.\n`,
      );
    }
  }
  if (config.run && config.cases.some((c) => c.output === undefined)) noteHiddenVariables(env, config.run.envPassthrough, io);
  // --defer-judge builds no judge at all, so no judge key or setting is read in this process.
  const judge = deferJudge ? undefined : await makeJudge(values.judge ?? config.judge, io, cacheDir, values["escalate-to"] ?? config.judgeEscalateTo);
  const raw = await runSuite(config, { cwd: dirname(configPath), judge, env, outDir });
  if (values.repeat !== undefined) raw.repeatOverride = config.repeat as number;
  if (deferJudge) markDeferred(raw);
  const run = await writeResults(raw, outDir, io);
  if (!deferJudge) noteJudgeSkips(run, io);
  io.stdout(shortSummary(run, displayPath(outDir, io.cwd), { deferred: deferJudge }));
  if (deferJudge && run.summary.judgeSkipped > 0) {
    io.stdout(DEFERRED_NOTE);
    return EXIT_PASS;
  }
  if (deferJudge) io.stdout(NOTHING_DEFERRED_NOTE);
  return run.passed ? EXIT_PASS : EXIT_FAIL;
}

/** Files writeResults derives from results.json. */
const DERIVED_FILES = ["score.json", "summary.md", "report.html"] as const;

/** Removes the files writeResults derives from results.json from `outDir`. An out folder that is a file holds none. */
function removeDerivedFiles(outDir: string): void {
  for (const name of DERIVED_FILES) {
    try {
      rmSync(join(outDir, name), { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOTDIR") throw err;
    }
  }
}

const REJUDGE_OPTIONS = {
  results: { type: "string", short: "r" },
  config: { type: "string", short: "c", default: "markscheme.yml" },
  out: { type: "string", short: "o", default: ".markscheme" },
  "require-judge": { type: "boolean", default: false },
  judge: { type: "string" },
  "judge-cache": { type: "string" },
  "escalate-to": { type: "string" },
  repeat: { type: "string" },
} as const;

/**
 * The --out folder of a rejudge, read without checking the other arguments, so its derived files can be removed
 * before anything else can stop rejudge. A missing or bad value gives the default, as the full check would.
 */
function rejudgeOutFolder(args: string[]): string {
  const { values } = parseArgs({ args, options: REJUDGE_OPTIONS, strict: false, allowPositionals: true });
  return typeof values.out === "string" ? values.out : ".markscheme";
}

/** The value of rejudge's --repeat, checked as run checks its own. */
function parseRepeat(value: string): number {
  const k = Number(value);
  if (!Number.isInteger(k) || k < 1 || k > MAX_REPEAT) throw new UsageError(`--repeat must be a whole number from 1 to ${MAX_REPEAT}, got "${value}"`);
  return k;
}

async function cmdRejudge(args: string[], io: CliIo): Promise<number> {
  // First of all, remove the score, summary and report in --out. In CI the agent's job wrote them, so if rejudge
  // stops for any reason before it writes its own, nothing is left there that could be published as judged. A
  // mistyped rejudge costs only these files, which a rejudge that runs writes again.
  removeDerivedFiles(resolve(io.cwd, rejudgeOutFolder(args)));
  const { values } = parseArgs({ args, options: REJUDGE_OPTIONS, strict: true, allowPositionals: false });
  if (!values.results) throw new UsageError("rejudge needs --results <results.json>");
  const repeat = values.repeat === undefined ? undefined : parseRepeat(values.repeat);
  const outDir = resolve(io.cwd, values.out);
  const resultsPath = resolve(io.cwd, values.results);
  const { loadResults, otherChecksLine, planRun, rejudgeRun } = await import("./rejudge/index.ts");
  const { loadCalibrationGate } = await import("./assertions/rubric.ts");
  const run = loadResults(resultsPath, values.results);
  const configPath = resolve(io.cwd, values.config);
  if (!existsSync(configPath)) {
    throw new UsageError(`rejudge needs the suite file the results came from, and ${displayPath(configPath, io.cwd)} does not exist: pass --config <suite file>`);
  }
  const config = await loadSuite(configPath);
  const judge = await makeJudge(values.judge ?? config.judge, io, judgeCacheDir(values["judge-cache"], io), values["escalate-to"] ?? config.judgeEscalateTo);
  const gate = config.calibration ? loadCalibrationGate(config.calibration, dirname(configPath)) : undefined;
  const requireJudge = values["require-judge"] || config.requireJudge === true;
  planRun(run, config, repeat);
  // Trace files are read again from the suite folder and the folder that holds results.json, so trajectory checks
  // are re-evaluated too (the lower of the stored and recomputed result counts). The case's own `traces:` paths are
  // read from the suite file wherever they point. A stored trace file it cannot find, or a privacy-leak check on a
  // masked output, cannot be checked again and becomes an error unless it already failed.
  const traceDirs = { suite: dirname(configPath), results: dirname(resultsPath) };
  const outcome = await rejudgeRun(run, config, {
    judge,
    requireJudge,
    traceDirs,
    ...(gate === undefined ? {} : { gate }),
    ...(repeat === undefined ? {} : { repeat }),
  });
  const written = await writeResults(outcome.run, outDir, io);
  noteJudgeSkips(written, io);
  const kept = outcome.kept === 0 ? "" : `; kept ${outcome.kept} that never reached the judge because the agent's attempt failed`;
  const rubricChecks = `${outcome.rejudged} rubric check${outcome.rejudged === 1 ? "" : "s"}`;
  const onHidden = outcome.judgedOnHidden === 0 || judge.id === "none" ? "" : `; ${outcome.judgedOnHidden} of them on outputs that hide text as ***`;
  if (outcome.rejudged === 0 && outcome.kept === 0) io.stdout("markscheme: no rubric checks to judge\n");
  else {
    const skipped = written.summary.judgeSkipped;
    const skippedNote = skipped === 0 ? "" : `; the judge skipped ${skipped} of them (see stderr)`;
    io.stdout(judge.id === "none" ? `markscheme: skipped ${rubricChecks}: no judge${kept}\n` : `markscheme: judged ${rubricChecks} again with ${judge.id}${onHidden}${skippedNote}${kept}\n`);
  }
  io.stdout(otherChecksLine(outcome));
  if (outcome.unconfirmed > 0) {
    const n = outcome.unconfirmed;
    io.stdout(
      `markscheme: ${n} check${n === 1 ? "" : "s"} that passed in the run fail${n === 1 ? "s" : ""} on stored outputs that hide text as *** (redacted secrets or masked leaks), so rejudge cannot confirm ${n === 1 ? "it and it counts as an error" : "them and they count as errors"}\n`,
    );
  }
  if (outcome.usageLeftOut > 0) {
    const n = outcome.usageLeftOut;
    io.stdout(`markscheme: left out the usage of ${n} attempt${n === 1 ? "" : "s"}: ${n === 1 ? "its" : "their"} trace files could not be read again\n`);
  }
  io.stdout(shortSummary(written, displayPath(outDir, io.cwd)));
  return written.passed ? EXIT_PASS : EXIT_FAIL;
}

function cmdBadge(args: string[], io: CliIo): number {
  const { values } = parseArgs({
    args,
    options: { results: { type: "string", short: "r" }, label: { type: "string", default: "markscheme" } },
    strict: true,
    allowPositionals: false,
  });
  if (!values.results) throw new UsageError("badge needs --results <results.json>");
  const file = resolve(io.cwd, values.results);
  let run: RunResult;
  try {
    run = JSON.parse(readFileSync(file, "utf8")) as RunResult;
  } catch (err) {
    throw new UsageError(`cannot read results from ${values.results}: ${(err as Error).message}`);
  }
  if (run?.schema !== "markscheme.run/v1" || !run.summary) throw new UsageError(`${values.results} is not a markscheme results file`);
  io.stdout(`${JSON.stringify(badgeFor(run, values.label))}\n`);
  return EXIT_PASS;
}

async function cmdWeekly(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      dir: { type: "string", short: "d", default: "." },
      week: { type: "string", short: "w" },
      "write-lessons": { type: "boolean", default: false },
      judge: { type: "string" },
      out: { type: "string", short: "o", default: ".markscheme" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.week !== undefined && !/^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/.test(values.week)) {
    throw new UsageError(`--week must look like 2026-W49, got "${values.week}"`);
  }
  const dir = resolve(io.cwd, values.dir);
  if (!existsSync(dir)) throw new UsageError(`--dir ${values.dir} does not exist: point it at your memory clone, the folder that holds evals/handbacks`);
  if (!existsSync(join(dir, "evals", "handbacks"))) {
    io.stderr(`markscheme: ${values.dir} has no evals/handbacks folder, so no handbacks were found there\n`);
  }
  const judge = await makeJudge(values.judge, io, join(resolve(io.cwd, values.out), "cache"));
  const mod = (await import("./handbacks/index.ts")) as {
    runWeekly: (opts: { dir: string; week?: string; judge?: Judge; writeLessons?: boolean }) => Promise<WeeklyReport>;
  };
  const report = await mod.runWeekly({ dir, week: values.week, judge, writeLessons: values["write-lessons"] });
  io.stdout(report.markdown.endsWith("\n") ? report.markdown : `${report.markdown}\n`);
  return EXIT_PASS;
}

/** claims.judge from copy.yml, used when --judge is not given. Errors are ignored here: the copy check reports them. */
function copyConfigJudge(path: string | undefined, cwd: string): string | undefined {
  if (!path) return undefined;
  try {
    const raw = parseYaml(readFileSync(resolve(cwd, path), "utf8")) as { claims?: { judge?: unknown } } | null;
    const spec = raw?.claims?.judge;
    return typeof spec === "string" && spec.trim() !== "" ? spec : undefined;
  } catch {
    return undefined;
  }
}

async function cmdCopy(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      sources: { type: "string", short: "s" },
      config: { type: "string", short: "c" },
      out: { type: "string", short: "o", default: join(".markscheme", "copy") },
      judge: { type: "string" },
      "require-judge": { type: "boolean", default: false },
      "escalate-to": { type: "string" },
    },
    strict: true,
    allowPositionals: true,
  });
  if (positionals.length === 0) throw new UsageError("copy needs at least one file");
  const outDir = resolve(io.cwd, values.out);
  // No agent runs in the copy check, so its judge answers are cached under the output folder.
  const judge = await makeJudge(values.judge ?? copyConfigJudge(values.config, io.cwd), io, join(outDir, "cache"), values["escalate-to"]);
  const mod = (await import("./copy/index.ts")) as {
    runCopyCheck: (opts: {
      files: string[];
      sourcesFile?: string;
      configFile?: string;
      judge?: Judge;
      cwd: string;
      requireJudge?: boolean;
    }) => Promise<RunResult>;
  };
  const requireJudge = values["require-judge"];
  const run = await mod.runCopyCheck({ files: positionals, sourcesFile: values.sources, configFile: values.config, judge, cwd: io.cwd, requireJudge });
  if (values["require-judge"]) applyRequireJudge(run);
  const written = await writeResults(run, outDir, io);
  io.stdout(shortSummary(written, displayPath(outDir, io.cwd)));
  return written.passed ? EXIT_PASS : EXIT_FAIL;
}

async function cmdExportPromptfoo(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { config: { type: "string", short: "c", default: "markscheme.yml" } },
    strict: true,
    allowPositionals: false,
  });
  const exported = toPromptfooConfig(await loadSuite(resolve(io.cwd, values.config)));
  const { comment, ...body } = exported;
  const header = comment ? `${comment.split("\n").map((l) => `# ${l}`).join("\n")}\n` : "";
  io.stdout(header + toYaml(body));
  return EXIT_PASS;
}

/** v2 commands live in their own modules and are loaded only when used. */
const V2_COMMANDS: Record<string, () => Promise<CommandHandler>> = {
  report: async () => (await import("./report/cli.ts")).cmdReport,
  compare: async () => (await import("./compare/index.ts")).cmdCompare,
  calibrate: async () => (await import("./calibrate/index.ts")).cmdCalibrate,
  review: async () => (await import("./review/index.ts")).cmdReview,
  taxonomy: async () => (await import("./review/index.ts")).cmdTaxonomy,
  "export-cases": async () => (await import("./review/index.ts")).cmdExportCases,
  synth: async () => (await import("./synth/index.ts")).cmdSynth,
};

/** v3 commands. Each prints its own help for --help. See docs/V3.md. */
const V3_COMMANDS: Record<string, () => Promise<CommandHandler>> = {
  verify: async () => (await import("./verify/index.ts")).cmdVerify,
  mcp: async () => (await import("./mcp/index.ts")).cmdMcp,
  hook: async () => (await import("./hook/index.ts")).cmdHook,
  setup: async () => (await import("./setup/index.ts")).cmdSetup,
  runs: async () => (await import("./runstate/index.ts")).cmdRuns,
  loop: async () => (await import("./loop/index.ts")).cmdLoop,
  "write-evals": async () => (await import("./write-evals/index.ts")).cmdWriteEvals,
  improve: async () => (await import("./improve/index.ts")).cmdImprove,
  bench: async () => (await import("./bench/index.ts")).cmdBench,
  choose: async () => (await import("./bench/index.ts")).cmdChoose,
};

const BUILT_IN_COMMANDS = new Set(["run", "rejudge", "badge", "weekly", "copy", "export-promptfoo", "compare", "report"]);

/** Runs the CLI. Returns the exit code instead of exiting, so tests can call it directly. */
export async function main(argv: string[], ioOverrides: Partial<CliIo> = {}): Promise<number> {
  const io: CliIo = { ...defaultIo(), ...ioOverrides };
  const [command, ...rest] = argv;
  // The built-in commands share the main help; v2 command modules print their own.
  if (command !== undefined && BUILT_IN_COMMANDS.has(command) && (rest.includes("--help") || rest.includes("-h"))) {
    io.stdout(HELP);
    return EXIT_PASS;
  }
  try {
    switch (command) {
      case "run":
        return await cmdRun(rest, io);
      case "rejudge":
        return await cmdRejudge(rest, io);
      case "badge":
        return cmdBadge(rest, io);
      case "weekly":
        return await cmdWeekly(rest, io);
      case "copy":
        return await cmdCopy(rest, io);
      case "export-promptfoo":
        return await cmdExportPromptfoo(rest, io);
      case "report":
      case "compare":
      case "calibrate":
      case "review":
      case "taxonomy":
      case "export-cases":
      case "synth":
        return await (await (V2_COMMANDS[command] as () => Promise<CommandHandler>)())(rest, io);
      case "--version":
      case "-v":
      case "version":
        io.stdout(`${HARNESS_VERSION}\n`);
        return EXIT_PASS;
      case undefined:
      case "--help":
      case "-h":
      case "help":
        io.stdout(HELP);
        return command === undefined ? EXIT_CONFIG : EXIT_PASS;
      default:
        if (Object.hasOwn(V3_COMMANDS, command)) return await (await (V3_COMMANDS[command] as () => Promise<CommandHandler>)())(rest, io);
        io.stderr(`markscheme: unknown command "${command}"\n\n${HELP}`);
        return EXIT_CONFIG;
    }
  } catch (err) {
    if (err instanceof ConfigError) {
      io.stderr(`${err.message}\n`);
      return EXIT_CONFIG;
    }
    const e = err as Error & { code?: string };
    if (err instanceof UsageError || (typeof e.code === "string" && e.code.startsWith("ERR_PARSE_ARGS"))) {
      io.stderr(`markscheme: ${e.message}\nRun "markscheme --help" (or "node src/cli.ts --help" from a clone) for usage.\n`);
      return EXIT_CONFIG;
    }
    io.stderr(`markscheme: ${e.message ?? String(err)}\n`);
    return EXIT_CONFIG;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  // Output piped into a reader that stops early (such as head) is not an error of the command.
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(process.exitCode ?? 0);
    throw err;
  });
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`markscheme: ${(err as Error).message ?? String(err)}\n`);
      process.exitCode = EXIT_CONFIG;
    },
  );
}
