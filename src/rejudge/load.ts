// Reads the results.json that markscheme rejudge works on. The file comes from the job that ran the agent, so it
// is untrusted data: its size is capped, every field rejudge reads or recomputes is checked, and unknown keys are
// kept as they are (looseObject) so nothing the run wrote is lost.

import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { MAX_RESULTS_BYTES } from "../compare/load.ts";
import { UsageError } from "../errors.ts";
import type { RunResult } from "../types.ts";

const status = z.enum(["pass", "fail", "skipped", "error"]);

const check = z.looseObject({
  id: z.string(),
  kind: z.string(),
  status,
  score: z.number().min(0).max(1),
  weight: z.number().min(0),
  judged: z.boolean(),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});

/** Trace files as the runner stored them; rejudge reads them again for trajectory checks when it can. */
const traceFiles = z.array(z.string()).optional();

const attempt = z.looseObject({
  attempt: z.number().int().positive(),
  output: z.string(),
  exitCode: z.number().nullable(),
  durationMs: z.number(),
  score: z.number().nullable(),
  passed: z.boolean().nullable(),
  outputTruncated: z.boolean().optional(),
  traceFiles,
});

const caseResult = z.looseObject({
  caseId: z.string(),
  output: z.string(),
  exitCode: z.number().nullable(),
  durationMs: z.number(),
  checks: z.array(check),
  // v1 results have no input; rejudge then takes it from the suite file.
  input: z.string().optional(),
  attempts: z.array(attempt).optional(),
  outputTruncated: z.boolean().optional(),
  traceFiles,
});

const runResult = z.looseObject({
  schema: z.literal("markscheme.run/v1"),
  suite: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  harnessVersion: z.string(),
  threshold: z.number().min(0).max(1),
  passed: z.boolean(),
  failureReasons: z.array(z.string()),
  cases: z.array(caseResult),
});

/** Parses and checks the text of a results file. `label` names the file in error messages. */
export function parseResults(text: string, label: string): RunResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new UsageError(`${label} is not valid JSON`);
  }
  const parsed = runResult.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? ` (at ${issue.path.join(".")}: ${issue.message})` : "";
    throw new UsageError(`${label} is not a markscheme results file${where}`);
  }
  const seen = new Set<string>();
  for (const c of parsed.data.cases) {
    if (seen.has(c.caseId)) throw new UsageError(`${label} has the case id "${c.caseId}" more than once`);
    seen.add(c.caseId);
  }
  // Every field rejudge reads or rewrites was checked above; the rest is carried through unchanged.
  return parsed.data as unknown as RunResult;
}

/** Reads a results file, refusing files over MAX_RESULTS_BYTES (50 MB). `label` names the file in error messages. */
export function loadResults(path: string, label: string): RunResult {
  let text: string;
  try {
    if (statSync(path).size > MAX_RESULTS_BYTES) throw new UsageError(`${label} is larger than 50 MB`);
    text = readFileSync(path, "utf8");
  } catch (err) {
    if (err instanceof UsageError) throw err;
    throw new UsageError(`cannot read ${label}: ${(err as Error).message}`);
  }
  return parseResults(text, label);
}
