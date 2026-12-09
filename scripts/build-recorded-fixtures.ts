// Turns answers recorded from isolated model sessions into mock judge fixtures, so that the recorded runs replay
// with no key:
//
//   examples/synth/recorded/answers/<case id>.json  -> examples/synth/recorded/fixture.json
//   examples/review/recorded/answer.json            -> examples/review/recorded/fixture.json
//   examples/review/recorded-coded/answer.json      -> examples/review/recorded-coded/fixture.json   (optional)
//
// The hand-coded run is optional: until its answer has been recorded, it is skipped with a note and the other
// fixtures are still built. An answer file that exists but cannot be used is an error, as for the others.
//
// Each answer is keyed by the sha256 of the request input that the mock judge hashes (byHash), so replaying the
// recorded command returns each answer for its own request only. A request with no recorded answer gets an error
// from the fixture's default, never a placeholder. Before anything is written, the committed prompt files are
// checked against what the code builds now: an answer recorded for an older prompt is refused.
//
// Answers are untrusted model output. Each file is size-capped and parsed with markscheme's own judge answer parser
// (one surrounding code fence is tolerated), then checked against the request's schema. Nothing in it is executed.
//
// Run: node scripts/build-recorded-fixtures.ts [--synth-answers <dir>] [--review-answer <file>] [--coded-answer <file>]

import { readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { sha256 } from "../src/judge/cache.ts";
import type { MockFixture } from "../src/judge/mock.ts";
import { parseJudgeOutput } from "../src/judge/prompt.ts";
import type { JudgeRequest } from "../src/types.ts";
import {
  AXIAL_ANSWER,
  AXIAL_CODED_ANSWER,
  AXIAL_CODED_FIXTURE,
  AXIAL_FIXTURE,
  axialCodedRequest,
  axialRequest,
  REPO_ROOT,
  SYNTH_ANSWERS_DIR,
  SYNTH_FIXTURE,
  stalePrompts,
  synthRequests,
} from "./dump-prompts.ts";
import type { DumpedRequest } from "./dump-prompts.ts";

/** Largest answer file read. A recorded answer is a few hundred bytes to a few kilobytes. */
export const MAX_ANSWER_BYTES = 64 * 1024;

/** The fixture's default: a request that matches no recording fails loudly instead of getting a placeholder. */
export const NO_RECORDING = { $error: "no recorded answer for this request (the prompt differs from the one that was recorded)" };

export type AnswerRead = { ok: true; value: unknown } | { ok: false; reason: string };

/** A recorded answer paired with the request it answers. */
export interface RecordedAnswer {
  request: JudgeRequest;
  answer: unknown;
}

/** Parses one answer file's text against the request schema. */
export function parseAnswer(text: string, request: JudgeRequest): AnswerRead {
  const parsed = parseJudgeOutput(text, request.schema);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (value !== null && typeof value === "object" && "$error" in value) {
    return { ok: false, reason: 'the answer has a "$error" key, which the mock judge reserves for errors' };
  }
  return { ok: true, value };
}

/** Reads and parses one answer file, refusing a missing file, a non-file or one over MAX_ANSWER_BYTES. */
export async function readAnswer(path: string, request: JudgeRequest): Promise<AnswerRead> {
  const info = await stat(path).catch(() => undefined);
  if (info === undefined) return { ok: false, reason: "file not found" };
  if (!info.isFile()) return { ok: false, reason: "not a file" };
  if (info.size > MAX_ANSWER_BYTES) return { ok: false, reason: `${info.size} bytes, over the limit of ${MAX_ANSWER_BYTES}` };
  return parseAnswer(await readFile(path, "utf8"), request);
}

/** A mock fixture that returns each answer for the request whose input it was recorded for, and an error otherwise. */
export function buildFixture(recorded: readonly RecordedAnswer[]): MockFixture {
  const byHash: Record<string, unknown> = {};
  for (const { request, answer } of recorded) {
    const hash = sha256(request.input);
    if (Object.hasOwn(byHash, hash)) throw new Error("two recorded requests have the same input, so their answers cannot be told apart");
    byHash[hash] = answer;
  }
  return { byHash, default: NO_RECORDING };
}

/** Reads the answer of every request; returns the answers, or one problem line per file that could not be used. */
async function collect(pairs: ReadonlyArray<{ dumped: DumpedRequest; answerPath: string }>): Promise<{ recorded: RecordedAnswer[]; problems: string[] }> {
  const recorded: RecordedAnswer[] = [];
  const problems: string[] = [];
  for (const { dumped, answerPath } of pairs) {
    const read = await readAnswer(answerPath, dumped.request);
    if (read.ok) recorded.push({ request: dumped.request, answer: read.value });
    else problems.push(`${answerPath}: ${read.reason}`);
  }
  return { recorded, problems };
}

/** True when something exists at path (a directory too: readAnswer then refuses it). */
async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined)) !== undefined;
}

async function writeFixture(relPath: string, fixture: MockFixture): Promise<void> {
  await writeFile(join(REPO_ROOT, relPath), `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      "synth-answers": { type: "string", default: join(REPO_ROOT, SYNTH_ANSWERS_DIR) },
      "review-answer": { type: "string", default: join(REPO_ROOT, AXIAL_ANSWER) },
      "coded-answer": { type: "string", default: join(REPO_ROOT, AXIAL_CODED_ANSWER) },
    },
    strict: true,
  });
  const synth = await synthRequests();
  const axial = await axialRequest();
  const coded = await axialCodedRequest();
  const stale = await stalePrompts([...synth, axial, coded]);
  if (stale.length > 0) {
    process.stderr.write(`These prompt files are missing or differ from what the code sends now, so answers recorded for them would not match:\n${stale.map((p) => `  ${p}\n`).join("")}`);
    return 1;
  }

  const synthDir = resolve(values["synth-answers"]);
  const synthAnswers = await collect(synth.map((dumped) => ({ dumped, answerPath: join(synthDir, `${dumped.id}.json`) })));
  const axialAnswers = await collect([{ dumped: axial, answerPath: resolve(values["review-answer"]) }]);
  const codedPath = resolve(values["coded-answer"]);
  const codedRecorded = await exists(codedPath);
  const codedAnswers = codedRecorded ? await collect([{ dumped: coded, answerPath: codedPath }]) : { recorded: [], problems: [] };
  const problems = [...synthAnswers.problems, ...axialAnswers.problems, ...codedAnswers.problems];
  if (problems.length > 0) {
    process.stderr.write(`No fixture written. These answers cannot be used:\n${problems.map((p) => `  ${p}\n`).join("")}`);
    return 1;
  }

  await writeFixture(SYNTH_FIXTURE, buildFixture(synthAnswers.recorded));
  await writeFixture(AXIAL_FIXTURE, buildFixture(axialAnswers.recorded));
  process.stdout.write(`Wrote ${SYNTH_FIXTURE} (${synthAnswers.recorded.length} answers) and ${AXIAL_FIXTURE} (1 answer).\n`);
  if (codedRecorded) {
    await writeFixture(AXIAL_CODED_FIXTURE, buildFixture(codedAnswers.recorded));
    process.stdout.write(`Wrote ${AXIAL_CODED_FIXTURE} (1 answer).\n`);
  } else process.stdout.write(`Skipped ${AXIAL_CODED_FIXTURE}: no answer recorded yet at ${codedPath}.\n`);
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`build-recorded-fixtures: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 2;
    },
  );
}
