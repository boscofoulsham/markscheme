// Reads a results file for comparison. Only the fields the comparison uses are validated; other keys are ignored.
// The file is untrusted, so the figures it stores are not used as given: verify.ts recomputes them from its checks.
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { UsageError } from "../errors.ts";
import { recomputeFigures, refuseInconsistentChecks } from "./verify.ts";

export const MAX_RESULTS_BYTES = 50 * 1024 * 1024;

const check = z.object({
  status: z.enum(["pass", "fail", "skipped", "error"]),
  // Read only to apply the runner's rules for the kind: its scoring and whether it can be skipped (see verify.ts).
  kind: z.string().optional(),
  // A skipped check may carry no score. verify.ts refuses a score that its status and kind rule out.
  score: z.number().min(0).max(1).nullable().optional(),
  // Optional so hand-written files without it still load; it defaults to 1, as in the runner. Never negative, as in
  // the suite file: a negative weight could hide a failed check from the case score. verify.ts caps it above.
  weight: z.number().min(0).default(1),
  // judged and details.attempt are read only to recompute the stored figures. A file without judged counts every
  // check as deterministic.
  judged: z.boolean().optional(),
  details: z.object({ attempt: z.number().int().positive().optional() }).optional(),
});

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
  summary: z.object({ overall: z.number().min(0).max(1).nullable(), judgeSkipped: z.number().int().min(0) }),
  cases: z.array(caseSchema),
  // Present when the run used repeat; compare shows pass^k from it, for information.
  reliability: z.object({ k: z.number().int().positive(), passHatK: z.number().min(0).max(1) }).optional(),
});

/** The parts of a markscheme.run/v1 file that the comparison reads. */
export type ComparableRun = z.infer<typeof runSchema> & {
  /** Set by loadRun: each stored figure that differed from the one recomputed from the checks. compare warns about each. */
  storedMismatches?: string[];
};

/**
 * Reads and validates one results file, and returns it with each attempt's pass or fail, its summary and its
 * reliability recomputed from its checks (see verify.ts), and the stored figures that differed in storedMismatches.
 * A check whose score its status rules out, a skipped check of a kind that is never skipped, or a weight above
 * MAX_CHECK_WEIGHT makes the file unusable. Throws a UsageError with a short, specific message.
 */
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
  const where = `${label} file ${path}`;
  refuseInconsistentChecks(parsed.data, where);
  const { run, mismatches } = recomputeFigures(parsed.data, where);
  return { ...run, storedMismatches: mismatches };
}
