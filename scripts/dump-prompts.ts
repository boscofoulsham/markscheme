// Writes the exact judge requests of two commands to text files, so that a model can answer each one in an isolated
// session and the answers can be replayed later with the mock judge (see scripts/build-recorded-fixtures.ts):
//
//   synth --dimensions examples/synth/dimensions.yml --count 12 --seed 1
//     -> examples/synth/recorded/prompts/<case id>.txt (one file per sampled combination)
//   taxonomy --labels examples/review/labels.jsonl --judge <spec>   (default --max-modes)
//     -> examples/review/recorded/prompt.txt
//   taxonomy --labels examples/review/labels-coded.jsonl --judge <spec>   (default --max-modes)
//     -> examples/review/recorded-coded/prompt.txt
//
// The requests are not rebuilt here. The real pipelines (synthesise and axialCode) run against a judge that only
// records what it is asked and answers "skipped", so the files hold what a live judge would be sent.
//
// Run from anywhere: node scripts/dump-prompts.ts          writes the prompt files
//                    node scripts/dump-prompts.ts --check  writes nothing; exit 1 if a file is missing or differs

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildSystemPrompt, wrapMaterial } from "../src/judge/prompt.ts";
import { axialCode, DEFAULT_MAX_MODES } from "../src/review/axial.ts";
import { readLabels } from "../src/review/labels.ts";
import { loadDimensions } from "../src/synth/dimensions.ts";
import { generationMaterial } from "../src/synth/generate.ts";
import { DEFAULT_DEDUPE } from "../src/synth/index.ts";
import { candidateIds, synthesise } from "../src/synth/pipeline.ts";
import type { Judge, JudgeRequest, JudgeResponse } from "../src/types.ts";

/** The repository root, found from this file, so the script works from any directory. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The synth run that was recorded. Change these and every recorded answer is stale. */
export const SYNTH_RUN = { dimensions: "examples/synth/dimensions.yml", count: 12, seed: 1 } as const;
export const SYNTH_PROMPTS_DIR = "examples/synth/recorded/prompts";
export const SYNTH_ANSWERS_DIR = "examples/synth/recorded/answers";
export const SYNTH_FIXTURE = "examples/synth/recorded/fixture.json";

/** The taxonomy run that was recorded: the labels file and the default --max-modes. */
export const AXIAL_RUN = { labels: "examples/review/labels.jsonl", maxModes: DEFAULT_MAX_MODES } as const;
export const AXIAL_PROMPT = "examples/review/recorded/prompt.txt";
export const AXIAL_ANSWER = "examples/review/recorded/answer.json";
export const AXIAL_FIXTURE = "examples/review/recorded/fixture.json";

/** The taxonomy run on the hand-coded labels, recorded so the model's agreement with the hand coding can be replayed. */
export const AXIAL_CODED_RUN = { labels: "examples/review/labels-coded.jsonl", maxModes: DEFAULT_MAX_MODES } as const;
export const AXIAL_CODED_PROMPT = "examples/review/recorded-coded/prompt.txt";
export const AXIAL_CODED_ANSWER = "examples/review/recorded-coded/answer.json";
export const AXIAL_CODED_FIXTURE = "examples/review/recorded-coded/fixture.json";

export const ANSWER_LINE = "Answer with only the JSON object.";

/** One judge request and the file it is written to (path relative to the repository root). */
export interface DumpedRequest {
  id: string;
  promptPath: string;
  request: JudgeRequest;
}

/** A judge that records each request and answers "skipped", so no model is called and nothing is generated. */
export function recordingJudge(): { judge: Judge; requests: JudgeRequest[] } {
  const requests: JudgeRequest[] = [];
  const judge: Judge = {
    id: "dump-prompts",
    available: () => true,
    async judge<T>(req: JudgeRequest): Promise<JudgeResponse<T>> {
      requests.push(req);
      return { status: "skipped", reason: "request recorded by scripts/dump-prompts.ts" };
    },
  };
  return { judge, requests };
}

/** The requests synth sends for SYNTH_RUN, one per sampled combination, named by synth's own case ids. */
export async function synthRequests(root: string = REPO_ROOT): Promise<DumpedRequest[]> {
  const spec = loadDimensions(join(root, SYNTH_RUN.dimensions), SYNTH_RUN.dimensions);
  const { judge, requests } = recordingJudge();
  const result = await synthesise(spec, judge, { count: SYNTH_RUN.count, seed: SYNTH_RUN.seed, dedupeThreshold: DEFAULT_DEDUPE });
  const ids = candidateIds(spec, result.sample.tuples);
  if (requests.length !== ids.length) throw new Error(`synth sent ${requests.length} requests for ${ids.length} combinations`);
  return result.sample.tuples.map((tuple, i) => {
    const id = ids[i] as string;
    const material = generationMaterial(spec, tuple);
    const matching = requests.filter((r) => r.input === material);
    if (matching.length !== 1) throw new Error(`expected one synth request for ${id}, found ${matching.length}`);
    return { id, promptPath: `${SYNTH_PROMPTS_DIR}/${id}.txt`, request: matching[0] as JudgeRequest };
  });
}

/** The single request that taxonomy --judge sends for one labels file and --max-modes. */
async function taxonomyRequest(root: string, run: { labels: string; maxModes: number }, id: string, promptPath: string): Promise<DumpedRequest> {
  const records = await readLabels(join(root, run.labels), true);
  const { judge, requests } = recordingJudge();
  await axialCode(records, judge, run.maxModes);
  const [request, ...extra] = requests;
  if (request === undefined || extra.length > 0) throw new Error(`taxonomy sent ${requests.length} requests for ${run.labels}, expected 1`);
  return { id, promptPath, request };
}

/** The single request that taxonomy --judge sends for AXIAL_RUN. */
export async function axialRequest(root: string = REPO_ROOT): Promise<DumpedRequest> {
  return taxonomyRequest(root, AXIAL_RUN, "axial", AXIAL_PROMPT);
}

/** The single request that taxonomy --judge sends for AXIAL_CODED_RUN. */
export async function axialCodedRequest(root: string = REPO_ROOT): Promise<DumpedRequest> {
  return taxonomyRequest(root, AXIAL_CODED_RUN, "axial-coded", AXIAL_CODED_PROMPT);
}

/**
 * The prompt file for one request: the system prompt and user message as the anthropic adapter sends them (the
 * material escaped and wrapped), the JSON schema the answer must match, then ANSWER_LINE.
 */
export function renderPromptFile(request: JudgeRequest): string {
  return [
    "=== SYSTEM PROMPT ===",
    buildSystemPrompt(request.rubric),
    "",
    "=== USER MESSAGE ===",
    wrapMaterial(request.input, request.inputEscaped === true),
    "",
    "=== JSON SCHEMA OF THE ANSWER ===",
    JSON.stringify(request.schema, null, 2),
    "",
    ANSWER_LINE,
    "",
  ].join("\n");
}

/** Every recorded request: the synth ones, then the axial one, then the axial one on the hand-coded labels. */
export async function allRequests(root: string = REPO_ROOT): Promise<DumpedRequest[]> {
  return [...(await synthRequests(root)), await axialRequest(root), await axialCodedRequest(root)];
}

/** Paths (relative to root) whose prompt file is missing or differs from what the code builds now. */
export async function stalePrompts(dumped: readonly DumpedRequest[], root: string = REPO_ROOT): Promise<string[]> {
  const stale: string[] = [];
  for (const d of dumped) {
    const onDisk = await readFile(join(root, d.promptPath), "utf8").catch(() => undefined);
    if (onDisk !== renderPromptFile(d.request)) stale.push(d.promptPath);
  }
  return stale;
}

async function writePrompts(dumped: readonly DumpedRequest[], root: string): Promise<void> {
  for (const d of dumped) {
    const path = join(root, d.promptPath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, renderPromptFile(d.request), "utf8");
  }
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { check: { type: "boolean", default: false } }, strict: true });
  const dumped = await allRequests();
  if (values.check) {
    const stale = await stalePrompts(dumped);
    for (const path of stale) process.stderr.write(`missing or different: ${path}\n`);
    process.stdout.write(stale.length === 0 ? `All ${dumped.length} prompt files match the code.\n` : "Run node scripts/dump-prompts.ts to rewrite them.\n");
    return stale.length === 0 ? 0 : 1;
  }
  await writePrompts(dumped, REPO_ROOT);
  for (const d of dumped) process.stdout.write(`${d.promptPath}\n`);
  process.stdout.write(`Wrote ${dumped.length} prompt files.\n`);
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`dump-prompts: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 2;
    },
  );
}
