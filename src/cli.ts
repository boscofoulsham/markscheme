#!/usr/bin/env node
// markscheme command line. Runs under Node >= 22.18 with native type stripping, so only erasable
// TypeScript syntax is used here. Other loops (judge, handbacks, copy) are imported lazily.

import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse as parseYaml, stringify as toYaml } from "yaml";
import { ConfigError, loadSuite } from "./config.ts";
import { toPromptfooConfig } from "./promptfoo.ts";
import { runSuite } from "./runner.ts";
import { badgeFor, formatPercent } from "./score.ts";
import type { Judge, RunResult, WeeklyReport } from "./types.ts";
import { HARNESS_VERSION } from "./version.ts";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Record<string, string | undefined>;
  cwd: string;
}

/** Exit codes: 0 passed, 1 failed the threshold or a required judge, 2 usage or config error. */
export const EXIT_PASS = 0;
export const EXIT_FAIL = 1;
export const EXIT_CONFIG = 2;

const HELP = `markscheme ${HARNESS_VERSION}: small, honest eval loops for AI agents

Usage:
  markscheme run [--config markscheme.yml] [--out .markscheme] [--require-judge] [--judge <spec>]
  markscheme badge --results <results.json> [--label markscheme]
  markscheme weekly [--dir <memory clone>] [--week YYYY-Www] [--write-lessons] [--judge <spec>]
  markscheme copy <files...> [--sources sources.yml] [--config copy.yml] [--out .markscheme] [--judge <spec>] [--require-judge]
  markscheme export-promptfoo [--config markscheme.yml]
  markscheme --version | --help

Judge specs: anthropic:<model>, openai-compatible:<model>, mock[:<fixture.json>], none.
MARKSCHEME_JUDGE in the environment overrides --judge and any judge in a config file.

Exit codes: 0 passed, 1 below threshold or judge required but skipped, 2 usage or config error.
`;

class UsageError extends Error {}

const defaultIo = (): CliIo => ({
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
  env: process.env,
  cwd: process.cwd(),
});

async function makeJudge(spec: string | undefined, io: CliIo, outDir: string): Promise<Judge> {
  const mod = (await import("./judge/index.ts")) as {
    createJudge: (spec: string | undefined, env: Record<string, string | undefined>, opts: { cacheDir?: string }) => Judge;
  };
  return mod.createJudge(spec, io.env, { cacheDir: join(outDir, "cache") });
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/** Markdown report: headline, scores, failure reasons, then one row per check. */
export function renderSummary(run: RunResult): string {
  const s = run.summary;
  const lines: string[] = [];
  lines.push(`## markscheme: ${cell(run.suite)}`, "");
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
  lines.push(`Judge: ${cell(judge)}. Harness ${run.harnessVersion}.`, "");
  if (run.retrieval) lines.push(`Retrieval: ${retrievalLine(run)}.`, "");
  if (run.failureReasons.length > 0) {
    lines.push("Why it failed:", "");
    for (const r of run.failureReasons) lines.push(`- ${cell(r)}`);
    lines.push("");
  }
  lines.push("| Case | Check | Status | Score | Message |", "|---|---|---|---|---|");
  for (const c of run.cases) {
    if (c.checks.length === 0) lines.push(`| ${cell(c.caseId)} | (none) | | | |`);
    for (const k of c.checks) {
      const score = k.status === "pass" || k.status === "fail" ? formatPercent(k.score) : "";
      const name = k.location ? `${k.kind} (${k.location.file}:${k.location.line})` : k.id.replace(/^case:[^/]*\//, "");
      lines.push(`| ${cell(c.caseId)} | ${cell(name)} | ${k.status} | ${score} | ${cell(k.message)} |`);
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

function shortSummary(run: RunResult, outDir: string): string {
  const s = run.summary;
  const parts = [
    `markscheme: ${run.suite}: ${formatPercent(s.overall)}${s.judgeSkipped > 0 ? " (no judge)" : ""} (threshold ${formatPercent(run.threshold)}) ${run.passed ? "PASSED" : "FAILED"}`,
    `  deterministic ${formatPercent(s.deterministic)}, judged ${formatPercent(s.judged)}; ${s.counts.pass} pass, ${s.counts.fail} fail, ${s.counts.error} error, ${s.counts.skipped} skipped`,
  ];
  if (run.retrieval) parts.push(`  retrieval: ${retrievalLine(run)}`);
  for (const r of run.failureReasons) parts.push(`  - ${r}`);
  parts.push(`  results written to ${outDir}`);
  return `${parts.join("\n")}\n`;
}

/** Writes results.json, score.json and summary.md, plus GitHub step summary and outputs when available. */
export function writeResults(run: RunResult, outDir: string, io: CliIo): void {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "results.json"), `${JSON.stringify(run, null, 2)}\n`);
  writeFileSync(join(outDir, "score.json"), `${JSON.stringify(badgeFor(run), null, 2)}\n`);
  const md = renderSummary(run);
  writeFileSync(join(outDir, "summary.md"), md);
  const stepSummary = io.env.GITHUB_STEP_SUMMARY;
  if (stepSummary) appendFileSync(stepSummary, `${md}\n`);
  const ghOutput = io.env.GITHUB_OUTPUT;
  if (ghOutput) {
    const score = run.summary.overall === null ? "" : String(Math.round(run.summary.overall * 10000) / 10000);
    appendFileSync(ghOutput, `score=${score}\npassed=${run.passed}\njudge-skipped=${run.summary.judgeSkipped}\n`);
  }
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
    },
    strict: true,
    allowPositionals: false,
  });
  const configPath = resolve(io.cwd, values.config);
  const outDir = resolve(io.cwd, values.out);
  const config = await loadSuite(configPath);
  if (values["require-judge"]) config.requireJudge = true;
  const judge = await makeJudge(values.judge ?? config.judge, io, outDir);
  const run = await runSuite(config, { cwd: dirname(configPath), judge, env: { ...process.env, ...io.env } });
  writeResults(run, outDir, io);
  io.stdout(shortSummary(run, outDir));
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
  const judge = await makeJudge(values.judge, io, resolve(io.cwd, values.out));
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
  const judge = await makeJudge(values.judge ?? copyConfigJudge(values.config, io.cwd), io, outDir);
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
  writeResults(run, outDir, io);
  io.stdout(shortSummary(run, outDir));
  return run.passed ? EXIT_PASS : EXIT_FAIL;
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
