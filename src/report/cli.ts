// markscheme report --results <results.json> [--out report.html] [--calibration <file or dir>]...
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { UsageError } from "../errors.ts";
import type { CalibrationReport, CliIo, RunResult } from "../types.ts";
import { renderHtmlReport } from "./index.ts";

const MAX_FILE_BYTES = 50 * 1024 * 1024;

// Every field the renderer reads is checked here, numbers as numbers, so a crafted results file is refused
// with a clear message instead of reaching the HTML. Unknown keys are allowed (looseObject) for forward compatibility.

const nullableNumber = z.number().nullable();
/** A score, rate or interval end: a share from 0 to 1. Anything else would render as a nonsense percentage. */
const unit = z.number().min(0, { error: "must be between 0 and 1" }).max(1, { error: "must be between 0 and 1" });
const nullableUnit = unit.nullable();
const interval = z.looseObject({ lo: unit, hi: unit });

const check = z.looseObject({
  id: z.string(),
  kind: z.string(),
  status: z.enum(["pass", "fail", "skipped", "error"]),
  score: unit,
  judged: z.boolean(),
  message: z.string(),
  location: z.looseObject({ file: z.string(), line: z.number(), column: z.number().optional() }).optional(),
});

const usage = z.looseObject({
  llmCalls: z.number(),
  toolCalls: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  costUsd: nullableNumber,
  latencyMs: z.number(),
  unpricedModels: z.array(z.string()).optional(),
});

const attempt = z.looseObject({
  attempt: z.number(),
  output: z.string(),
  exitCode: nullableNumber,
  durationMs: z.number(),
  score: nullableUnit,
  passed: z.boolean().nullable(),
  usage: usage.optional(),
  traceFiles: z.array(z.string()).optional(),
});

const caseReliability = z.looseObject({
  n: z.number(),
  passes: z.number(),
  passRate: unit,
  wilson: interval,
  k: z.number(),
  passAtK: unit,
  passHatK: unit,
  meanScore: nullableUnit,
  scoreVariance: nullableNumber,
});

const caseResult = z.looseObject({
  caseId: z.string(),
  output: z.string(),
  exitCode: z.number().nullable(),
  durationMs: z.number(),
  checks: z.array(check),
  input: z.string().optional(),
  attempts: z.array(attempt).optional(),
  reliability: caseReliability.optional(),
  usage: usage.optional(),
  traceFiles: z.array(z.string()).optional(),
});

const suiteReliability = z.looseObject({
  k: z.number(),
  cases: z.number(),
  passAtK: unit,
  passHatK: unit,
  passRate: unit,
  wilson: interval,
  passRateInterval: interval.optional(),
  meanScore: nullableUnit,
  scoreVariance: nullableNumber,
  usage,
  perAttempt: z.looseObject({ costUsd: nullableNumber, latencyMs: z.number(), inputTokens: z.number(), outputTokens: z.number() }),
});

const retrieval = z.looseObject({
  checks: z.number(),
  errored: z.number(),
  k: nullableNumber,
  recall_at_k: unit,
  mrr: unit,
  ndcg_at_k: unit,
});

const runSchema = z.looseObject({
  schema: z.literal("markscheme.run/v1"),
  suite: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  harnessVersion: z.string(),
  judge: z.looseObject({ id: z.string().nullable(), available: z.boolean() }),
  threshold: unit,
  passed: z.boolean(),
  failureReasons: z.array(z.string()),
  summary: z.looseObject({
    deterministic: nullableUnit,
    judged: nullableUnit,
    overall: nullableUnit,
    counts: z.looseObject({ pass: z.number(), fail: z.number(), skipped: z.number(), error: z.number() }),
    judgeSkipped: z.number(),
  }),
  cases: z.array(caseResult),
  retrieval: retrieval.optional(),
  reliability: suiteReliability.optional(),
});

const metrics = z.looseObject({
  n: z.number(),
  tp: z.number(),
  fp: z.number(),
  tn: z.number(),
  fn: z.number(),
  unknown: z.number(),
  tpr: nullableUnit,
  tnr: nullableUnit,
  accuracy: nullableUnit,
  kappa: nullableNumber,
});

const calibrationSchema = z.looseObject({
  schema: z.literal("markscheme.calibration/v1"),
  createdAt: z.string(),
  rubric: z.looseObject({ id: z.string(), sha256: z.string() }),
  judge: z.looseObject({ id: z.string(), source: z.enum(["live", "mock", "verdicts-file"]) }),
  metrics: z.looseObject({ dev: metrics, test: metrics }),
  correctedPassRate: z
    .looseObject({ observed: unit, corrected: unit, lo: unit, hi: unit, n: z.number() })
    .nullable(),
  warnings: z.array(z.string()),
});

function readJson(path: string, what: string): unknown {
  let text: string;
  try {
    if (statSync(path).size > MAX_FILE_BYTES) throw new Error("file is larger than 50 MB");
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new UsageError(`Cannot read ${what} ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError(`${what} ${path} is not valid JSON.`);
  }
}

function parseWith<T>(schema: z.ZodType, data: unknown, path: string, what: string, expected: string): T {
  const result = schema.safeParse(data);
  if (result.success) return result.data as T;
  const issue = result.error.issues[0];
  const where = issue && issue.path.length > 0 ? ` at ${issue.path.join(".")}` : "";
  throw new UsageError(`${path} is not a valid ${what} (expected schema ${expected}): ${issue?.message ?? "unknown problem"}${where}.`);
}

/** A calibration path is a file, or a directory whose .json files are all read, in name order. */
function calibrationFiles(path: string): string[] {
  let isDir: boolean;
  try {
    isDir = statSync(path).isDirectory();
  } catch (error) {
    throw new UsageError(`Cannot read calibration ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isDir) return [path];
  const files = readdirSync(path).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) throw new UsageError(`No .json calibration files found in ${path}.`);
  return files.map((f) => join(path, f));
}

export async function cmdReport(args: string[], io: CliIo): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        results: { type: "string" },
        out: { type: "string" },
        calibration: { type: "string", multiple: true },
      },
      strict: true,
    }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  if (!values.results) throw new UsageError("report needs --results <results.json>.");

  const resultsPath = resolve(io.cwd, values.results);
  const run = parseWith<RunResult>(runSchema, readJson(resultsPath, "results file"), resultsPath, "results file", "markscheme.run/v1");

  const calibrations: CalibrationReport[] = [];
  for (const given of values.calibration ?? []) {
    for (const file of calibrationFiles(resolve(io.cwd, given))) {
      calibrations.push(parseWith<CalibrationReport>(calibrationSchema, readJson(file, "calibration file"), file, "calibration file", "markscheme.calibration/v1"));
    }
  }

  const outPath = resolve(io.cwd, values.out ?? "report.html");
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, renderHtmlReport(run, { calibrations }));
  } catch (error) {
    throw new UsageError(`Cannot write ${outPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  io.stdout(`${outPath}\n`);
  return 0;
}
