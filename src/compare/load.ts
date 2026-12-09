// Reads a results file for comparison. Only the fields the comparison uses are validated; other keys are ignored.
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { UsageError } from "../errors.ts";

export const MAX_RESULTS_BYTES = 50 * 1024 * 1024;

// weight is optional so hand-written files without it still load; it defaults to 1, as in the runner.
const check = z.object({ status: z.enum(["pass", "fail", "skipped", "error"]), score: z.number().min(0).max(1), weight: z.number().default(1) });

const caseSchema = z.object({
  caseId: z.string(),
  checks: z.array(check),
  // passed is null for an attempt where no check ran.
  attempts: z.array(z.object({ passed: z.boolean().nullable() })).optional(),
});

const runSchema = z.object({
  schema: z.literal("markscheme.run/v1"),
  suite: z.string(),
  judge: z.object({ id: z.string().nullable() }),
  summary: z.object({ overall: z.number().nullable(), judgeSkipped: z.number() }),
  cases: z.array(caseSchema),
  // Present when the run used repeat; compare shows pass^k from it, for information.
  reliability: z.object({ k: z.number().int().positive(), passHatK: z.number().min(0).max(1) }).optional(),
});

/** The parts of a markscheme.run/v1 file that the comparison reads. */
export type ComparableRun = z.infer<typeof runSchema>;

/** Reads and validates one results file. Throws a UsageError with a short, specific message. */
export function loadRun(path: string, label: string): ComparableRun {
  let text: string;
  try {
    if (statSync(path).size > MAX_RESULTS_BYTES) throw new UsageError(`${label} file ${path} is larger than 50 MB`);
    text = readFileSync(path, "utf8");
  } catch (err) {
    if (err instanceof UsageError) throw err;
    throw new UsageError(`cannot read ${label} file ${path}: ${(err as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new UsageError(`${label} file ${path} is not valid JSON`);
  }
  const parsed = runSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? ` (at ${issue.path.join(".")}: ${issue.message})` : "";
    throw new UsageError(`${label} file ${path} is not a markscheme results file${where}`);
  }
  const seen = new Set<string>();
  for (const c of parsed.data.cases) {
    if (seen.has(c.caseId)) throw new UsageError(`${label} file ${path} has the case id "${c.caseId}" more than once`);
    seen.add(c.caseId);
  }
  return parsed.data;
}
