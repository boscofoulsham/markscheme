// markscheme synth: dimension-based synthetic inputs. Samples tuples of dimension values, asks an LLM for one
// input per tuple, removes near-duplicates, reports coverage and diversity, and writes a review file. It never
// writes into a suite file.

import { isAbsolute, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { UsageError } from "../errors.ts";
import { createJudge, DEFAULT_ANTHROPIC_MODEL } from "../judge/index.ts";
import type { CliIo, Judge } from "../types.ts";
import { DimensionsError, loadDimensions } from "./dimensions.ts";
import type { DimensionsSpec } from "./dimensions.ts";
import { synthesise } from "./pipeline.ts";
import type { SynthResult } from "./pipeline.ts";
import { renderTextReport, toJsonReport } from "./report.ts";
import type { ReportContext } from "./report.ts";
import { DEFAULT_REVIEW_FILE, ensureReviewFolder, renderReviewFile, reviewTargetProblem, writeReviewFile } from "./review-file.ts";
import { countProblem, minimumCount } from "./sample.ts";

export const DEFAULT_COUNT = 30;
export const MAX_COUNT = 1000;
export const DEFAULT_DEDUPE = 0.8;
export const DEFAULT_SYNTH_JUDGE = "anthropic";

const SYNTH_HELP = `Usage: markscheme synth --dimensions <dims.yml> [--count ${DEFAULT_COUNT}] [--seed 1] [--judge <spec>]
                       [--dedupe ${DEFAULT_DEDUPE}] [--out ${DEFAULT_REVIEW_FILE}] [--force] [--json]

Writes candidate test inputs from dimensions (for example persona x scenario x difficulty) to a review file.
  --dimensions <file>  YAML with a dimensions map of name to values, plus optional context and instructions
  --count <n>          most tuples to use (default ${DEFAULT_COUNT}, at most ${MAX_COUNT}). If the full cross product is no
                       larger, all of it is used; otherwise a seeded sample covers every value at least once.
  --seed <n>           seed for the sample (default 1)
  --judge <spec>       model that writes the inputs (default ${DEFAULT_SYNTH_JUDGE}:${DEFAULT_ANTHROPIC_MODEL}). With "none" or no
                       API key, generation is skipped and every input is left empty for you to write.
  --dedupe <t>         remove an input whose word 3-gram Jaccard similarity to a kept one is t or more (default ${DEFAULT_DEDUPE})
  --out <file>         review file to write (default ${DEFAULT_REVIEW_FILE}). Never a markscheme.yml.
  --force              replace --out if it exists
  --json               print the report as JSON
Exit codes: 0 written, 1 written but some generation calls failed, 2 usage or file error.
`;

interface SynthArgs {
  dimensionsPath: string;
  count: number;
  seed: number;
  judgeSpec: string;
  dedupe: number;
  outPath: string;
  force: boolean;
  json: boolean;
}

function parseNumber(name: string, value: string, ok: (n: number) => boolean, expected: string): number {
  const n = Number(value);
  if (value.trim() === "" || !ok(n)) throw new UsageError(`${name} must be ${expected}, got "${value}"`);
  return n;
}

/** Parses synth's arguments, or returns undefined after printing help. */
function parseSynthArgs(args: string[], io: CliIo): SynthArgs | undefined {
  const { values } = parseArgs({
    args,
    options: {
      dimensions: { type: "string" },
      count: { type: "string", default: String(DEFAULT_COUNT) },
      seed: { type: "string", default: "1" },
      judge: { type: "string" },
      dedupe: { type: "string", default: String(DEFAULT_DEDUPE) },
      out: { type: "string", default: DEFAULT_REVIEW_FILE },
      force: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });
  if (values.help) {
    io.stdout(SYNTH_HELP);
    return undefined;
  }
  if (values.dimensions === undefined) throw new UsageError("synth needs --dimensions <dims.yml>");
  return {
    dimensionsPath: resolve(io.cwd, values.dimensions),
    count: parseNumber("--count", values.count, (n) => Number.isInteger(n) && n >= 1 && n <= MAX_COUNT, `a whole number from 1 to ${MAX_COUNT}`),
    seed: parseNumber("--seed", values.seed, Number.isSafeInteger, "a whole number"),
    judgeSpec: values.judge ?? DEFAULT_SYNTH_JUDGE,
    dedupe: parseNumber("--dedupe", values.dedupe, (n) => n > 0 && n <= 1, "a number above 0 and at most 1"),
    outPath: resolve(io.cwd, values.out),
    force: values.force,
    json: values.json,
  };
}

/** A path for messages: relative to the working directory when inside it, otherwise absolute. */
function shownPath(path: string, cwd: string): string {
  const rel = relative(cwd, path);
  return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? path : rel;
}

function loadSpec(path: string, io: CliIo): DimensionsSpec {
  try {
    return loadDimensions(path, shownPath(path, io.cwd));
  } catch (err) {
    if (err instanceof DimensionsError) throw new UsageError(err.message);
    throw err;
  }
}

function checkCount(spec: DimensionsSpec, count: number): void {
  const sizes = spec.dimensions.map((d) => d.values.length);
  if (countProblem(sizes, count) !== undefined) {
    const needed = minimumCount(sizes);
    throw new UsageError(`--count ${count} cannot cover every value: the largest dimension has ${needed} values. Use --count ${needed} or more.`);
  }
}

function buildJudge(spec: string, io: CliIo): Judge {
  try {
    return createJudge(spec, io.env);
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
}

function samplingNote(result: SynthResult): string {
  const { sample } = result;
  return sample.mode === "full"
    ? `full cross product (${sample.tuples.length} combinations)`
    : `stratified sample of ${sample.tuples.length} from ${sample.crossProduct} combinations`;
}

function generationNote(result: SynthResult): string {
  const g = result.generation;
  if (g.skippedReason !== undefined) return `generation skipped: ${g.skippedReason}`;
  const failed = g.failed > 0 ? `, ${g.failed} failed` : "";
  return `generated ${g.generated} of ${result.sample.tuples.length} inputs${failed}`;
}

function keyHint(judge: Judge): string {
  return judge.id.startsWith("anthropic:")
    ? "Set ANTHROPIC_API_KEY to generate inputs, or use --judge mock:<fixture.json> to try generation without a key.\n"
    : "";
}

export async function cmdSynth(args: string[], io: CliIo): Promise<number> {
  const opts = parseSynthArgs(args, io);
  if (opts === undefined) return 0;
  const spec = loadSpec(opts.dimensionsPath, io);
  checkCount(spec, opts.count);
  const problem = await reviewTargetProblem(opts.outPath, opts.force, [opts.dimensionsPath]);
  if (problem !== undefined) throw new UsageError(problem);
  const folderProblem = await ensureReviewFolder(opts.outPath);
  if (folderProblem !== undefined) throw new UsageError(folderProblem);
  const judge = buildJudge(opts.judgeSpec, io);

  const result = await synthesise(spec, judge, { count: opts.count, seed: opts.seed, dedupeThreshold: opts.dedupe });
  const text = renderReviewFile({
    dimensionsFile: shownPath(opts.dimensionsPath, io.cwd),
    seed: opts.seed,
    sampling: samplingNote(result),
    judge: judge.id,
    generation: generationNote(result),
    dedupeThreshold: opts.dedupe,
    candidates: result.candidates,
    removed: result.removed,
    failures: result.failures,
  });
  const written = await writeReviewFile(opts.outPath, text, opts.force);
  if (!written.ok) throw new UsageError(written.reason);

  const ctx: ReportContext = { spec, count: opts.count, seed: opts.seed, dedupeThreshold: opts.dedupe, outPath: shownPath(opts.outPath, io.cwd) };
  if (opts.json) io.stdout(`${JSON.stringify(toJsonReport(result, ctx), null, 2)}\n`);
  else io.stdout(renderTextReport(result, ctx));
  const hint = result.generation.skippedReason === undefined ? "" : keyHint(judge);
  if (hint !== "") io.stderr(hint);
  return result.generation.failed > 0 ? 1 : 0;
}
