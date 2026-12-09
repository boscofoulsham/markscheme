// markscheme report --results <results.json> [--out report.html] [--calibration <file or dir>]...
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { UsageError } from "../errors.ts";
import type { CalibrationReport, CliIo, RunResult } from "../types.ts";
import { renderHtmlReport } from "./index.ts";

const MAX_FILE_BYTES = 50 * 1024 * 1024;

const check = z.looseObject({
  id: z.string(),
  kind: z.string(),
  status: z.enum(["pass", "fail", "skipped", "error"]),
  score: z.number(),
  judged: z.boolean(),
  message: z.string(),
});

const caseResult = z.looseObject({
  caseId: z.string(),
  output: z.string(),
  exitCode: z.number().nullable(),
  durationMs: z.number(),
  checks: z.array(check),
  input: z.string().optional(),
});

const nullableNumber = z.number().nullable();

const runSchema = z.looseObject({
  schema: z.literal("markscheme.run/v1"),
  suite: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  harnessVersion: z.string(),
  judge: z.looseObject({ id: z.string().nullable(), available: z.boolean() }),
  threshold: z.number(),
  passed: z.boolean(),
  failureReasons: z.array(z.string()),
  summary: z.looseObject({
    deterministic: nullableNumber,
    judged: nullableNumber,
    overall: nullableNumber,
    counts: z.looseObject({ pass: z.number(), fail: z.number(), skipped: z.number(), error: z.number() }),
    judgeSkipped: z.number(),
  }),
  cases: z.array(caseResult),
});

const metrics = z.looseObject({
  n: z.number(),
  tp: z.number(),
  fp: z.number(),
  tn: z.number(),
  fn: z.number(),
  unknown: z.number(),
  tpr: nullableNumber,
  tnr: nullableNumber,
  accuracy: nullableNumber,
  kappa: nullableNumber,
});

const calibrationSchema = z.looseObject({
  schema: z.literal("markscheme.calibration/v1"),
  createdAt: z.string(),
  rubric: z.looseObject({ id: z.string(), sha256: z.string() }),
  judge: z.looseObject({ id: z.string(), source: z.enum(["live", "verdicts-file"]) }),
  metrics: z.looseObject({ dev: metrics, test: metrics }),
  correctedPassRate: z
    .looseObject({ observed: z.number(), corrected: z.number(), lo: z.number(), hi: z.number(), n: z.number() })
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
