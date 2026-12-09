#!/usr/bin/env node
// markscheme command line. Runs under Node >= 22.18 with native type stripping, so only erasable
// TypeScript syntax is used here. Other loops (judge, handbacks, copy) are imported lazily.

import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse as parseYaml, stringify as toYaml } from "yaml";
import { ConfigError, loadSuite } from "./config.ts";
import { toPromptfooConfig } from "./promptfoo.ts";
import { runSuite } from "./runner.ts";
import { badgeFor, formatPercent, reliabilityLines } from "./score.ts";
import { UsageError } from "./errors.ts";
import { MAX_REPEAT } from "./config.ts";
import { isInside } from "./runner.ts";
import { redactDeep, secretValues } from "./secrets.ts";
import { markdownCell } from "./util/markdown.ts";
import type { CliIo, CommandHandler, Judge, RunResult, WeeklyReport } from "./types.ts";
import { HARNESS_VERSION } from "./version.ts";

export type { CliIo } from "./types.ts";

/** Exit codes: 0 passed, 1 failed the threshold or a required judge, 2 usage or config error. */
export const EXIT_PASS = 0;
export const EXIT_FAIL = 1;
export const EXIT_CONFIG = 2;

const HELP = `markscheme ${HARNESS_VERSION}: small, honest eval loops for AI agents

Usage:
  markscheme run [--config markscheme.yml] [--out .markscheme] [--require-judge] [--judge <spec>] [--repeat <k>]
                 [--judge-cache <dir>]
  markscheme badge --results <results.json> [--label markscheme]
  markscheme report --results <results.json> [--out report.html]
  markscheme compare <baseline-results.json> <candidate-results.json> [--fail-on-regression none|significant|any]
                     [--alpha 0.05] [--markdown <file>] [--json] [--iterations 5000] [--seed 1]
  markscheme calibrate --labels <labels.jsonl> --rubric <rubric.md> (--judge <spec> | --verdicts <verdicts.jsonl>) [--out calibration.json]
                       [--seed 1] [--split 0.2,0.4,0.4] [--iterations 2000] [--rubric-id <id>] [--json]
  markscheme review <results.json | traces file or dir | labels.jsonl> [--labels labels.jsonl] [--port 4317]
                   [--host <address> --allow-remote]
  markscheme taxonomy --labels <labels.jsonl> [--min-count 2]
  markscheme export-cases --labels <labels.jsonl> [--out regression-cases.yml]
  markscheme weekly [--dir <memory clone>] [--week YYYY-Www] [--write-lessons] [--judge <spec>]
  markscheme copy <files...> [--sources sources.yml] [--config copy.yml] [--out .markscheme] [--judge <spec>] [--require-judge]
  markscheme export-promptfoo [--config markscheme.yml]
  markscheme --version | --help

Judge specs: anthropic:<model>, openai-compatible:<model>, claude-cli[:<model>], mock[:<fixture.json>], none.
MARKSCHEME_JUDGE in the environment overrides --judge and any judge in a config file.
run caches judge answers only with --judge-cache <dir>. The agent must not be able to write to that folder:
a cached answer is trusted as it is.

Exit codes: 0 passed, 1 below threshold or judge required but skipped, 2 usage or config error.
`;


const defaultIo = (): CliIo => ({
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
  env: process.env,
  cwd: process.cwd(),
});

/** Builds the judge. With no cacheDir, answers are not cached on disk. */
async function makeJudge(spec: string | undefined, io: CliIo, cacheDir: string | undefined): Promise<Judge> {
  const mod = (await import("./judge/index.ts")) as {
    createJudge: (spec: string | undefined, env: Record<string, string | undefined>, opts: { cacheDir?: string }) => Judge;
  };
  return mod.createJudge(spec, io.env, cacheDir === undefined ? {} : { cacheDir });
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

/** Markdown report: headline, scores, failure reasons, then one row per check. */
export function renderSummary(run: RunResult): string {
  const s = run.summary;
  const lines: string[] = [];
  lines.push(`## markscheme: ${markdownCell(run.suite)}`, "");
  const verdict = run.passed ? "passed" : "failed";
  lines.push(
    `**${formatPercent(s.overall)}${s.judgeSkipped > 0 ? " (no judge)" : ""}** against a threshold of ${formatPercent(run.threshold)}: **${verdict}**`,
    "",
  );
  lines.push("| Overall | Deterministic | Judged | Pass | Fail | Error | Skipped |", "|---|---|---|---|---|---|---|");
  lines.push(
    `| ${formatPercent(s.overall)} | ${formatPercent(s.deterministic)} | ${formatPercent(s.judged)} | ${s.counts.pass} | ${s.counts.fail} | ${s.counts.error} | ${s.counts.skipped} |`,
    "",
  );
  const judge = run.judge.id ? `${run.judge.id} (${run.judge.available ? "available" : "not available"})` : "none";
  lines.push(`Judge: ${markdownCell(judge)}. Harness ${run.harnessVersion}.`, "");
  const fromCache = cachedLine(run);
  if (fromCache) lines.push(`${fromCache.charAt(0).toUpperCase()}${fromCache.slice(1)}.`, "");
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

function shortSummary(run: RunResult, outDir: string): string {
  const s = run.summary;
  const parts = [
    `markscheme: ${run.suite}: ${formatPercent(s.overall)}${s.judgeSkipped > 0 ? " (no judge)" : ""} (threshold ${formatPercent(run.threshold)}) ${run.passed ? "PASSED" : "FAILED"}`,
    `  deterministic ${formatPercent(s.deterministic)}, judged ${formatPercent(s.judged)}; ${s.counts.pass} pass, ${s.counts.fail} fail, ${s.counts.error} error, ${s.counts.skipped} skipped`,
  ];
  const fromCache = cachedLine(run);
  if (fromCache) parts.push(`  ${fromCache}`);
  if (run.retrieval) parts.push(`  retrieval: ${retrievalLine(run)}`);
  for (const line of reliabilityLines(run)) parts.push(`  ${line}`);
  for (const r of run.failureReasons) parts.push(`  - ${r}`);
  parts.push(`  results written to ${outDir}`);
  return `${parts.join("\n")}\n`;
}

/**
 * Writes results.json, score.json, summary.md and report.html, plus GitHub step summary and outputs when available.
 * Secrets are replaced with "***" everywhere in the run first: the values of secret-looking environment variables
 * and the password of any URL with a password (see src/secrets.ts). Returns the redacted run, which callers print.
 */
export async function writeResults(raw: RunResult, outDir: string, io: CliIo): Promise<RunResult> {
  const run = redactDeep(raw, secretValues({ ...process.env, ...io.env }));
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "results.json"), `${JSON.stringify(run, null, 2)}\n`);
  writeFileSync(join(outDir, "score.json"), `${JSON.stringify(badgeFor(run), null, 2)}\n`);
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
    if (run.reliability) appendFileSync(ghOutput, `pass-hat-k=${Math.round(run.reliability.passHatK * 10000) / 10000}\nrepeat=${run.reliability.k}\n`);
  }
  return run;
}

/** Guard in case the copy loop did not already fail a run whose required judge was skipped. */
function applyRequireJudge(run: RunResult): void {
  if (run.summary.judgeSkipped > 0 && run.passed) {
    run.failureReasons.push(`judge required but ${run.summary.judgeSkipped} judged check(s) were skipped`);
    run.passed = false;
  }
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
    },
    strict: true,
    allowPositionals: false,
  });
  const configPath = resolve(io.cwd, values.config);
  const outDir = resolve(io.cwd, values.out);
  const config = await loadSuite(configPath);
  if (values["require-judge"]) config.requireJudge = true;
  if (values.repeat !== undefined) {
    const k = Number(values.repeat);
    if (!Number.isInteger(k) || k < 1 || k > MAX_REPEAT) throw new UsageError(`--repeat must be a whole number from 1 to ${MAX_REPEAT}, got "${values.repeat}"`);
    config.repeat = k;
    // A case's own repeat wins over the suite's in the config, but the command line wins over both.
    for (const c of config.cases) if (c.output === undefined) delete c.repeat;
  }
  // The agent can write to its own tree, so run never reads a judge cache unless one is named on purpose.
  const cacheDir = values["judge-cache"] === undefined ? undefined : resolve(io.cwd, values["judge-cache"]);
  const agentDir = resolve(dirname(configPath), config.run?.cwd ?? ".");
  if (cacheDir !== undefined && config.run && (isInside(agentDir, cacheDir) || isInside(dirname(configPath), cacheDir))) {
    io.stderr(
      `markscheme: warning: the judge cache ${displayPath(cacheDir, io.cwd)} is inside the folder the agent runs in. An agent that writes there can forge judge answers.\n`,
    );
  }
  const judge = await makeJudge(values.judge ?? config.judge, io, cacheDir);
  const raw = await runSuite(config, { cwd: dirname(configPath), judge, env: { ...process.env, ...io.env }, outDir });
  const run = await writeResults(raw, outDir, io);
  io.stdout(shortSummary(run, displayPath(outDir, io.cwd)));
  return run.passed ? EXIT_PASS : EXIT_FAIL;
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
  const judge = await makeJudge(values.judge, io, join(resolve(io.cwd, values.out), "cache"));
  const mod = (await import("./handbacks/index.ts")) as {
    runWeekly: (opts: { dir: string; week?: string; judge?: Judge; writeLessons?: boolean }) => Promise<WeeklyReport>;
  };
  const report = await mod.runWeekly({ dir: resolve(io.cwd, values.dir), week: values.week, judge, writeLessons: values["write-lessons"] });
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
      out: { type: "string", short: "o", default: ".markscheme" },
      judge: { type: "string" },
      "require-judge": { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  if (positionals.length === 0) throw new UsageError("copy needs at least one file");
  const outDir = resolve(io.cwd, values.out);
  // No agent runs in the copy check, so its judge answers are cached under the output folder.
  const judge = await makeJudge(values.judge ?? copyConfigJudge(values.config, io.cwd), io, join(outDir, "cache"));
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
};

/** Runs the CLI. Returns the exit code instead of exiting, so tests can call it directly. */
export async function main(argv: string[], ioOverrides: Partial<CliIo> = {}): Promise<number> {
  const io: CliIo = { ...defaultIo(), ...ioOverrides };
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "run":
        return await cmdRun(rest, io);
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
      io.stderr(`markscheme: ${e.message}\nRun "markscheme --help" for usage.\n`);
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
