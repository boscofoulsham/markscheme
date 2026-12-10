// markscheme compare <baseline.json> <candidate.json>: per-case diff, a sign-flip test on case scores for the verdict,
// McNemar on pass or fail and a bootstrap interval for information, and an optional gate. Under the gate, baseline
// cases missing from the candidate, and shared cases with a score in the baseline and none in the candidate, fail it
// unless --allow-missing is given. Judged checks the candidate skipped where the baseline judged them fail it unless
// --allow-skipped is given.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { UsageError } from "../errors.ts";
import type { CliIo } from "../types.ts";
import { compareRuns, gate } from "./analyse.ts";
import type { FailPolicy } from "./analyse.ts";
import { loadRun } from "./load.ts";
import { renderMarkdown, skippedWarnings, toJson } from "./render.ts";

const POLICIES: readonly FailPolicy[] = ["none", "significant", "any"];
const MAX_ITERATIONS = 200_000;

function parsePolicy(value: string): FailPolicy {
  const policy = POLICIES.find((p) => p === value);
  if (policy === undefined) throw new UsageError(`--fail-on-regression must be none, significant or any, got "${value}"`);
  return policy;
}

function parseNumber(name: string, value: string, ok: (n: number) => boolean, expected: string): number {
  const n = Number(value);
  if (value.trim() === "" || !ok(n)) throw new UsageError(`${name} must be ${expected}, got "${value}"`);
  return n;
}

export async function cmdCompare(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      "fail-on-regression": { type: "string", default: "none" },
      alpha: { type: "string", default: "0.05" },
      markdown: { type: "string" },
      json: { type: "boolean", default: false },
      iterations: { type: "string", default: "5000" },
      seed: { type: "string", default: "1" },
      "allow-missing": { type: "boolean", default: false },
      "allow-skipped": { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  if (positionals.length !== 2) throw new UsageError("compare needs two files: markscheme compare <baseline.json> <candidate.json>");
  const policy = parsePolicy(values["fail-on-regression"]);
  const alpha = parseNumber("--alpha", values.alpha, (n) => n > 0 && n <= 0.5, "a number above 0 and at most 0.5");
  const iterations = parseNumber("--iterations", values.iterations, (n) => Number.isInteger(n) && n >= 100 && n <= MAX_ITERATIONS, `a whole number from 100 to ${MAX_ITERATIONS}`);
  const seed = parseNumber("--seed", values.seed, Number.isInteger, "a whole number");

  const [baselineFile, candidateFile] = positionals as [string, string];
  const baseline = loadRun(resolve(io.cwd, baselineFile), "baseline");
  const candidate = loadRun(resolve(io.cwd, candidateFile), "candidate");
  const options = { alpha, iterations, seed };
  const result = compareRuns(baseline, candidate, options);
  const allowMissing = values["allow-missing"];
  const allowSkipped = values["allow-skipped"];
  const verdictGate = gate(policy, result, { allowMissing, allowSkipped });

  const markdown = renderMarkdown(result, baseline.cases.length, candidate.cases.length);
  if (values.markdown !== undefined) {
    const target = resolve(io.cwd, values.markdown);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, markdown);
  }
  const stepSummary = io.env.GITHUB_STEP_SUMMARY;
  if (stepSummary) appendFileSync(stepSummary, `${markdown}\n`);

  if (values.json) {
    const json = toJson(result, { baselineFile, candidateFile, baselineTotal: baseline.cases.length, candidateTotal: candidate.cases.length, options, policy, allowMissing, allowSkipped, gate: verdictGate });
    io.stdout(`${JSON.stringify(json, null, 2)}\n`);
  } else {
    io.stdout(markdown);
  }
  for (const line of skippedWarnings(result, policy !== "none" && !allowSkipped)) io.stderr(`markscheme: warning: ${line}\n`);
  if (verdictGate.failed) {
    io.stderr(`markscheme: failing because of --fail-on-regression ${policy}: ${verdictGate.reason}\n`);
    return 1;
  }
  return 0;
}
