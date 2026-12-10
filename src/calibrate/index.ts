// markscheme calibrate: measures an LLM judge against human pass/fail labels and writes calibration.json.
// See docs/DESIGN.md section 7.3. Exit 0 when the report is written, 2 for usage, input or judge problems.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import type { RubricVerdict } from "../assertions/rubric.ts";
import { UsageError } from "../errors.ts";
import { createJudge } from "../judge/index.ts";
import type { CalibrationReport, CliIo, Judge, LabelRecord, VerdictRecord } from "../types.ts";
import { isMockJudgeId } from "../score.ts";
import { HARNESS_VERSION } from "../version.ts";
import { formatReport } from "./format.ts";
import { readLabelsFile, readRubricFile, readVerdictsFile, type RubricFile } from "./inputs.ts";
import { judgeItems } from "./live.ts";
import { buildReport, itemsToJudge, MAX_FEW_SHOT, planCalibration, serialiseReport, type CalibrationPlan, type Fractions } from "./report.ts";

const DEFAULT_OUT = "calibration.json";
const DEFAULT_SEED = 1;
const DEFAULT_FRACTIONS: Fractions = { train: 0.2, dev: 0.4, test: 0.4 };
const DEFAULT_ITERATIONS = 2000;
const MAX_ITERATIONS = 100_000;
const MAX_LISTED_IDS = 20;
/** Judge id recorded when the verdicts file does not name one judge for every item. */
const VERDICTS_FILE_JUDGE = "verdicts-file";

const HELP = `Usage: markscheme calibrate --labels <labels.jsonl> --rubric <rubric.md> (--judge <spec> | --verdicts <verdicts.jsonl>) [options]

Measures a judge against human pass/fail labels and writes calibration.json.

  --labels <file>       markscheme.label/v1 lines; label null marks an unlabelled item
  --rubric <file>       one criterion; its text is hashed (trimmed, with LF line endings) so CI can spot changes
  --judge <spec>        judge the dev, test and unlabelled items live (anthropic:<model>, ...)
  --verdicts <file>     use verdicts recorded elsewhere: {id, verdict: pass | fail | unknown, reason?, judge?}
  --out <file>          where to write the report (default ${DEFAULT_OUT})
  --seed <n>            split and bootstrap seed (default ${DEFAULT_SEED})
  --split <a,b,c>       train, dev and test fractions (default 0.2,0.4,0.4)
  --iterations <n>      bootstrap resamples for the corrected pass rate (default ${DEFAULT_ITERATIONS})
  --rubric-id <id>      rubric id (default: the rubric file name without its extension)
  --json                print the report as JSON

Train items become few-shot examples in the judge prompt: at most ${MAX_FEW_SHOT}, half pass and half fail when
the train split has enough of each. Test metrics are what the CI gate (judge.require_calibration) checks.
Set SOURCE_DATE_EPOCH (seconds) to fix createdAt, so a committed report regenerates byte for byte.
`;

interface Options {
  labels: string;
  rubric: string;
  judge?: string;
  verdicts?: string;
  out: string;
  seed: number;
  fractions: Fractions;
  iterations: number;
  rubricId?: string;
  json: boolean;
}

function parseInteger(flag: string, text: string, min: number, max: number): number {
  const value = Number(text);
  if (!/^-?\d+$/.test(text.trim()) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new UsageError(`${flag} must be a whole number from ${min} to ${max}, got "${text}"`);
  }
  return value;
}

/** Parses "0.2,0.4,0.4": three numbers of at least 0 that sum to 1. */
export function parseFractions(text: string): Fractions {
  const parts = text.split(",").map((part) => part.trim());
  const numbers = parts.map(Number);
  if (parts.length !== 3 || parts.some((p) => p === "") || numbers.some((n) => !Number.isFinite(n) || n < 0)) {
    throw new UsageError(`--split needs three fractions for train, dev and test, such as 0.2,0.4,0.4, got "${text}"`);
  }
  const [train, dev, test] = numbers as [number, number, number];
  if (Math.abs(train + dev + test - 1) > 1e-9) throw new UsageError(`--split fractions must add up to 1, got "${text}"`);
  if (test === 0) throw new UsageError("--split needs a test fraction above 0: the test split is what CI checks");
  return { train, dev, test };
}

function parseOptions(args: string[]): Options | "help" {
  const { values } = parseArgs({
    args,
    options: {
      labels: { type: "string" },
      rubric: { type: "string" },
      judge: { type: "string" },
      verdicts: { type: "string" },
      out: { type: "string" },
      seed: { type: "string" },
      split: { type: "string" },
      iterations: { type: "string" },
      "rubric-id": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return "help";
  if (values.labels === undefined) throw new UsageError("calibrate needs --labels <labels.jsonl>");
  if (values.rubric === undefined) throw new UsageError("calibrate needs --rubric <rubric.md>");
  if ((values.judge === undefined) === (values.verdicts === undefined)) {
    throw new UsageError("calibrate needs exactly one of --judge <spec> or --verdicts <verdicts.jsonl>");
  }
  const rubricId = values["rubric-id"]?.trim();
  if (rubricId === "") throw new UsageError("--rubric-id must not be empty");
  return {
    labels: values.labels,
    rubric: values.rubric,
    ...(values.judge !== undefined ? { judge: values.judge } : {}),
    ...(values.verdicts !== undefined ? { verdicts: values.verdicts } : {}),
    out: values.out ?? DEFAULT_OUT,
    seed: values.seed === undefined ? DEFAULT_SEED : parseInteger("--seed", values.seed, 0, 2 ** 32 - 1),
    fractions: values.split === undefined ? DEFAULT_FRACTIONS : parseFractions(values.split),
    iterations: values.iterations === undefined ? DEFAULT_ITERATIONS : parseInteger("--iterations", values.iterations, 1, MAX_ITERATIONS),
    ...(rubricId !== undefined ? { rubricId } : {}),
    json: values.json === true,
  };
}

/** createdAt: SOURCE_DATE_EPOCH (whole seconds) when set, so reports regenerate byte for byte; otherwise now. */
export function reportTimestamp(env: Record<string, string | undefined>, now: () => Date = () => new Date()): string {
  const epoch = env.SOURCE_DATE_EPOCH?.trim();
  if (epoch === undefined || epoch === "") return now().toISOString();
  if (!/^\d+$/.test(epoch)) throw new UsageError(`SOURCE_DATE_EPOCH must be whole seconds since 1970, got "${epoch}"`);
  const date = new Date(Number(epoch) * 1000);
  if (Number.isNaN(date.getTime())) throw new UsageError(`SOURCE_DATE_EPOCH is out of range: "${epoch}"`);
  return date.toISOString();
}

/** A path as recorded in the report: relative to the working directory, with forward slashes, never absolute. */
function recordedPath(cwd: string, given: string): string {
  return relative(cwd, resolve(cwd, given)).split(sep).join("/");
}

function listIds(ids: readonly string[]): string {
  const shown = ids.slice(0, MAX_LISTED_IDS).join(", ");
  return ids.length > MAX_LISTED_IDS ? `${shown} and ${ids.length - MAX_LISTED_IDS} more` : shown;
}

/** The judge id for recorded verdicts: their shared judge field, or "verdicts-file" when they do not all name the same one. */
export function verdictsJudgeId(records: readonly VerdictRecord[]): string {
  const first = records[0]?.judge;
  return first !== undefined && first !== "" && records.every((r) => r.judge === first) ? first : VERDICTS_FILE_JUDGE;
}

interface Judged {
  verdicts: Map<string, RubricVerdict>;
  judge: CalibrationReport["judge"];
  notes: string[];
}

function fromVerdictsFile(path: string, shown: string, plan: CalibrationPlan): Judged {
  const needed = itemsToJudge(plan);
  const records = readVerdictsFile(path, shown);
  const byId = new Map(records.map((r) => [r.id, r]));
  const missing = needed.filter((item) => !byId.has(item.id)).map((item) => item.id);
  if (missing.length > 0) {
    throw new UsageError(`${shown} has no verdict for ${missing.length} dev, test or unlabelled item${missing.length === 1 ? "" : "s"}: ${listIds(missing)}`);
  }
  const used = needed.map((item) => byId.get(item.id) as VerdictRecord);
  return {
    verdicts: new Map(used.map((r) => [r.id, r.verdict])),
    judge: { id: verdictsJudgeId(used), source: "verdicts-file", verdictsFile: shown },
    notes: ignoredVerdictNotes(records, needed, plan.train),
  };
}

/** Notes on verdicts that were not used: train items (few-shot examples, never scored) and ids not in the labels. */
function ignoredVerdictNotes(records: readonly VerdictRecord[], needed: readonly LabelRecord[], train: readonly LabelRecord[]): string[] {
  const neededIds = new Set(needed.map((item) => item.id));
  const trainIds = new Set(train.map((item) => item.id));
  const forTrain = records.filter((r) => trainIds.has(r.id)).length;
  const unmatched = records.filter((r) => !neededIds.has(r.id) && !trainIds.has(r.id)).length;
  const notes: string[] = [];
  if (forTrain > 0) notes.push(`ignored ${forTrain} verdict${forTrain === 1 ? "" : "s"} for train items (train items are few-shot examples and are not scored)`);
  if (unmatched > 0) notes.push(`ignored ${unmatched} verdict${unmatched === 1 ? "" : "s"} whose ids are not in the labels file`);
  return notes;
}

function buildJudge(spec: string, io: CliIo): Judge {
  let judge: Judge;
  try {
    judge = createJudge(spec, io.env, { cacheDir: resolve(io.cwd, ".markscheme", "cache") });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  if (!judge.available()) {
    throw new UsageError(
      `judge ${judge.id} is not available (${judgeSetupHint(judge.id)}). Calibration needs a judge or recorded verdicts: fix the judge, or pass --verdicts <verdicts.jsonl>`,
    );
  }
  return judge;
}

/** What to set up for a judge that is not available, named by its provider. */
function judgeSetupHint(id: string): string {
  if (id.startsWith("anthropic:")) return "set ANTHROPIC_API_KEY";
  if (id.startsWith("openai-compatible:")) return "set OPENAI_API_KEY";
  if (id.startsWith("claude-cli")) return "install the claude CLI and sign in";
  return "check its API key";
}

async function fromLiveJudge(spec: string, io: CliIo, rubric: RubricFile, plan: CalibrationPlan): Promise<Judged | { failed: string }> {
  const judge = buildJudge(spec, io);
  const result = await judgeItems(judge, { id: rubric.id, text: rubric.text, fewShot: plan.fewShot }, itemsToJudge(plan));
  if (!result.ok) return { failed: result.message };
  // A mock judge answers from a fixture file, which can hold the labels themselves, so its report says so.
  const source = isMockJudgeId(judge.id) ? "mock" : "live";
  return { verdicts: result.verdicts, judge: { id: judge.id, source }, notes: [] };
}

export async function cmdCalibrate(args: string[], io: CliIo): Promise<number> {
  const options = parseOptions(args);
  if (options === "help") {
    io.stdout(HELP);
    return 0;
  }
  const createdAt = reportTimestamp(io.env);
  const labelsShown = recordedPath(io.cwd, options.labels);
  const rubricShown = recordedPath(io.cwd, options.rubric);
  const labels = readLabelsFile(resolve(io.cwd, options.labels), labelsShown);
  const rubric = readRubricFile(resolve(io.cwd, options.rubric), rubricShown, options.rubricId);
  if (!labels.records.some((r) => r.label !== null)) throw new UsageError(`${labelsShown} has no labelled items (every label is null)`);

  const plan = planCalibration(labels.records, options.fractions, options.seed);
  if (plan.test.length === 0) throw new UsageError("the test split is empty: label more items or raise the test fraction");
  const judged =
    options.verdicts !== undefined
      ? fromVerdictsFile(resolve(io.cwd, options.verdicts), recordedPath(io.cwd, options.verdicts), plan)
      : await fromLiveJudge(options.judge as string, io, rubric, plan);
  if ("failed" in judged) {
    io.stderr(`markscheme: ${judged.failed}\n`);
    return 2;
  }
  for (const note of judged.notes) io.stderr(`markscheme: ${note}\n`);

  const report = buildReport(plan, judged.verdicts, {
    createdAt,
    harnessVersion: HARNESS_VERSION,
    rubric: { id: rubric.id, sha256: rubric.sha256, file: rubricShown },
    judge: judged.judge,
    labels: { file: labelsShown, sha256: labels.sha256 },
    seed: options.seed,
    fractions: options.fractions,
    iterations: options.iterations,
  });
  const text = serialiseReport(report);
  const outPath = resolve(io.cwd, options.out);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, text, "utf8");
  io.stdout(options.json ? text : formatReport(report, recordedPath(io.cwd, options.out)));
  return 0;
}
