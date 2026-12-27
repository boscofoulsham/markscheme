// Evaluates a single suite assertion against a case output.
// Text comparisons (equals, lengths) use the output with surrounding whitespace trimmed, so a trailing
// newline from `console.log` or `echo` does not change the result. Substring and regex checks use it as is.
// When the runner cut the output at its size cap, only verdicts that the missing part cannot change are kept;
// the rest become errors, because a check that did not see the whole output must never pass.

import { compileRegex } from "./config.ts";
import { findAmericanSpellings, findEmDashes } from "./copy/checks.ts";
import { evaluatePrivacyLeak, evaluateStaleFact } from "./assertions/memory.ts";
import { evaluateRetrieval } from "./assertions/retrieval.ts";
import { judgeRubric, type CalibrationGate } from "./assertions/rubric.ts";
import { evaluateTrajectory, isTrajectoryType } from "./assertions/trajectory.ts";
import { deepEqual, JsonSchemaError, validateJsonSchema } from "./assertions/json-schema.ts";
import type { Assertion, AssertionType, CheckResult, Judge, JsonSchema, RetrievalSpec, Trace } from "./types.ts";

export { validateJsonSchema } from "./assertions/json-schema.ts";

// llm-rubric lives in src/assertions/rubric.ts; these re-exports keep the v1 import paths working.
export { buildRubricPrompt, escapeFraming, RUBRIC_RESPONSE_SCHEMA } from "./assertions/rubric.ts";
import { error, fail, parseJson, verdict, type Verdict } from "./assertions/verdict.ts";
export type { Verdict } from "./assertions/verdict.ts";

export interface AssertionContext {
  caseId: string;
  index: number;
  output: string;
  exitCode: number | null;
  judge?: Judge;
  /** The case input, shown to the judge for llm-rubric so the rubric can refer to the question. */
  input?: string;
  /** v2: traces for this attempt, for trajectory assertions. Undefined when the case has none. */
  traces?: Trace[];
  /** v2: problems reading this attempt's traces (trajectory checks report them as errors). */
  traceErrors?: string[];
  /** v2.1.1: notes from reading traces that do not change a verdict (repeated identical spans dropped). */
  traceNotes?: string[];
  /** v2: command duration, used by latency-budget when there are no trace timings. */
  durationMs?: number;
  /** v2: calibration gate for llm-rubric (present when the suite sets judge.require_calibration). */
  calibration?: CalibrationGate;
  /** v2: set when the agent printed more than this many bytes, so `output` holds only the first part. */
  outputCutAtBytes?: number;
}

const MAX_LISTED = 5;

function quote(s: string, max = 60): string {
  const flat = s.replace(/\s+/g, " ");
  return JSON.stringify(flat.length > max ? `${flat.slice(0, max - 3)}...` : flat);
}

/**
 * What a check can still say about an output that was cut. `keeps` is the verdict the missing part cannot change:
 * "pass" when what was read already meets the check (contains), "fail" when it already breaks it (not-contains),
 * null when the check needs the whole output. Any other verdict becomes an error naming `needs`, the thing that
 * cannot be checked. Kinds not listed do not read the output (exit-code and the trajectory checks).
 */
interface CutOutputRule {
  keeps: "pass" | "fail" | null;
  needs: (value: unknown) => string;
}

const CUT_OUTPUT_RULES: Partial<Record<AssertionType, CutOutputRule>> = {
  contains: { keeps: "pass", needs: (v) => `whether the rest contains ${quote(String(v))}` },
  icontains: { keeps: "pass", needs: (v) => `whether the rest contains ${quote(String(v))} (any case)` },
  regex: { keeps: "pass", needs: (v) => `whether the rest matches ${String(v)}` },
  "min-length": { keeps: "pass", needs: () => "its full length" },
  "not-contains": { keeps: "fail", needs: (v) => `the absence of ${quote(String(v))}` },
  "not-regex": { keeps: "fail", needs: (v) => `the absence of a match for ${String(v)}` },
  "max-length": { keeps: "fail", needs: () => "its full length" },
  "max-words": { keeps: "fail", needs: () => "its full word count" },
  "min-words": { keeps: "pass", needs: () => "its full word count" },
  "no-em-dash": { keeps: null, needs: () => "the absence of em dashes" },
  "british-english": { keeps: null, needs: () => "the absence of American spellings" },
  equals: { keeps: null, needs: () => "equality with the expected value" },
  "is-json": { keeps: null, needs: () => "whether it is valid JSON" },
  "json-schema": { keeps: null, needs: () => "the JSON schema" },
  retrieval: { keeps: null, needs: () => "the retrieved results" },
  "llm-rubric": { keeps: null, needs: () => "the rubric" },
  "stale-fact": { keeps: "fail", needs: () => "the absence of stale values" },
  "privacy-leak": { keeps: "fail", needs: () => "the absence of personal data" },
};

/**
 * True when a pattern can look past the end of its match (a lookahead, \b, \B or $), so a match in the part that
 * was read might not be a match in the whole output, and the absence of one might not hold either. Errs on the
 * side of true: an escaped "$" also counts.
 */
export function looksPastMatch(pattern: string): boolean {
  return /\(\?[=!]|\\[bB]|\$/.test(pattern);
}

function formatBytes(bytes: number): string {
  const mb = 1024 * 1024;
  if (bytes % mb === 0) return `${bytes / mb} MB`;
  if (bytes % 1024 === 0) return `${bytes / 1024} KB`;
  return `${bytes} bytes`;
}

/** Evaluates a check on an output that was cut at `cutAt` bytes, keeping only verdicts the missing part cannot change. */
async function checkCutOutput(a: Assertion, ctx: AssertionContext, cutAt: number): Promise<Verdict> {
  const rule = CUT_OUTPUT_RULES[a.type];
  if (rule === undefined) return checkWholeOutput(a, ctx);
  const cut = `output was cut at ${formatBytes(cutAt)}`;
  const isPattern = (a.type === "regex" || a.type === "not-regex") && typeof a.value === "string";
  if (isPattern && looksPastMatch(a.value as string)) {
    return error(`${cut} and the pattern ${a.value as string} looks past its match (lookahead, \\b or $), so it cannot be checked`);
  }
  if (rule.keeps === null) return error(`${cut}, so ${rule.needs(a.value)} cannot be checked`);
  const v = await checkWholeOutput(a, ctx);
  if (v.status !== "pass" && v.status !== "fail") return v;
  if (v.status !== rule.keeps) return error(`${cut}, so ${rule.needs(a.value)} cannot be checked`);
  return { ...v, message: `${v.message} (in the first ${formatBytes(cutAt)}; the rest was cut)` };
}

async function check(a: Assertion, ctx: AssertionContext): Promise<Verdict> {
  return ctx.outputCutAtBytes === undefined ? checkWholeOutput(a, ctx) : checkCutOutput(a, ctx, ctx.outputCutAtBytes);
}

async function checkWholeOutput(a: Assertion, ctx: AssertionContext): Promise<Verdict> {
  const { output } = ctx;
  const v = a.value;
  const needString = (): Verdict | null => (typeof v === "string" ? null : error(`"${a.type}" needs a string value`));

  switch (a.type) {
    case "contains":
      return needString() ?? verdict(output.includes(v as string), `contains ${quote(v as string)}`, `does not contain ${quote(v as string)}`);
    case "not-contains":
      return needString() ?? verdict(!output.includes(v as string), `does not contain ${quote(v as string)}`, `contains ${quote(v as string)}`);
    case "icontains":
      return (
        needString() ??
        verdict(output.toLowerCase().includes((v as string).toLowerCase()), `contains ${quote(v as string)} (any case)`, `does not contain ${quote(v as string)} (any case)`)
      );
    case "regex":
    case "not-regex": {
      const bad = needString();
      if (bad) return bad;
      let re: RegExp;
      try {
        re = compileRegex(v as string);
      } catch (err) {
        return error(`invalid regular expression: ${(err as Error).message}`);
      }
      const m = re.exec(output);
      const details = m ? { match: m[0] } : undefined;
      return a.type === "regex"
        ? verdict(m !== null, `matches ${v as string}`, `does not match ${v as string}`, details)
        : verdict(m === null, `does not match ${v as string}`, `matches ${v as string}: ${quote(m?.[0] ?? "")}`, details);
    }
    case "equals": {
      if (typeof v === "string") {
        return verdict(output.trim() === v.trim(), "equals the expected text", `expected ${quote(v)}, got ${quote(output.trim())}`);
      }
      const parsed = parseJson(output);
      if (!parsed.ok) return fail(`output is not JSON, so it cannot equal the expected value (${parsed.reason})`);
      return verdict(deepEqual(parsed.value, v), "equals the expected JSON value", "JSON value differs from the expected value", { expected: v });
    }
    case "is-json": {
      const parsed = parseJson(output);
      return verdict(parsed.ok, "is valid JSON", `is not valid JSON: ${parsed.ok ? "" : parsed.reason}`);
    }
    case "json-schema": {
      if (typeof v !== "object" || v === null || Array.isArray(v)) return error("json-schema needs a schema object as its value");
      const parsed = parseJson(output);
      if (!parsed.ok) return fail(`is not valid JSON: ${parsed.reason}`);
      let errors: string[];
      try {
        errors = validateJsonSchema(parsed.value, v as JsonSchema);
      } catch (err) {
        if (err instanceof JsonSchemaError) return error(err.message);
        throw err;
      }
      return verdict(
        errors.length === 0,
        "matches the JSON schema",
        `does not match the JSON schema: ${errors.slice(0, 3).join("; ")}${errors.length > 3 ? ` (+${errors.length - 3} more)` : ""}`,
        errors.length ? { errors } : undefined,
      );
    }
    case "max-length":
    case "min-length": {
      if (typeof v !== "number") return error(`"${a.type}" needs a number value`);
      const len = [...output.trim()].length;
      return a.type === "max-length"
        ? verdict(len <= v, `${len} characters (max ${v})`, `${len} characters, over the maximum of ${v}`, { length: len })
        : verdict(len >= v, `${len} characters (min ${v})`, `${len} characters, under the minimum of ${v}`, { length: len });
    }
    case "max-words":
    case "min-words": {
      if (typeof v !== "number") return error(`"${a.type}" needs a number value`);
      const words = output.split(/\s+/).filter(Boolean).length;
      return a.type === "max-words"
        ? verdict(words <= v, `${words} words (max ${v})`, `${words} words, over the maximum of ${v}`, { words })
        : verdict(words >= v, `${words} words (min ${v})`, `${words} words, under the minimum of ${v}`, { words });
    }
    case "exit-code": {
      const expected = v === undefined ? 0 : v;
      if (typeof expected !== "number") return error("exit-code needs a number value");
      if (ctx.exitCode === null) return error(`no exit code to check (fixed output or the process did not exit normally); expected ${expected}`);
      return verdict(ctx.exitCode === expected, `exit code ${ctx.exitCode}`, `exit code ${ctx.exitCode}, expected ${expected}`);
    }
    case "no-em-dash": {
      const found = findEmDashes(output);
      const first = found[0];
      return verdict(
        found.length === 0,
        "no em dashes",
        `${found.length} em dash${found.length === 1 ? "" : "es"}${first ? `, first at line ${first.line} column ${first.column}` : ""}`,
        found.length ? { found: found.slice(0, 20) } : undefined,
      );
    }
    case "british-english": {
      const allowIze = typeof v === "object" && v !== null && (v as { allowIze?: unknown }).allowIze === true;
      const found = findAmericanSpellings(output, { allowIze });
      const listed = found.slice(0, MAX_LISTED).map((f) => `${f.word} -> ${f.suggestion}`).join(", ");
      return verdict(
        found.length === 0,
        "British spelling",
        `${found.length} American spelling${found.length === 1 ? "" : "s"}: ${listed}${found.length > MAX_LISTED ? ", ..." : ""}`,
        found.length ? { found } : undefined,
      );
    }
    case "llm-rubric":
      return judgeRubric(a, ctx);
    case "retrieval": {
      if (typeof v !== "object" || v === null || !Array.isArray((v as RetrievalSpec).expected)) return error("retrieval needs expected ids");
      return evaluateRetrieval(v as RetrievalSpec, output);
    }
    case "stale-fact":
      return evaluateStaleFact(v, output);
    case "privacy-leak":
      return evaluatePrivacyLeak(v, output);
    default:
      if (isTrajectoryType(a.type)) return evaluateTrajectory(a, ctx);
      return error(`unknown assertion type "${String((a as { type: unknown }).type)}"`);
  }
}

/** Evaluates one assertion. Never throws: unexpected problems become status "error". */
export async function evaluateAssertion(a: Assertion, ctx: AssertionContext): Promise<CheckResult> {
  let v: Verdict;
  try {
    v = await check(a, ctx);
  } catch (err) {
    v = error(`check failed: ${(err as Error).message}`);
  }
  const result: CheckResult = {
    id: `case:${ctx.caseId}/${a.type}#${ctx.index}`,
    kind: a.type,
    status: v.status,
    score: v.score ?? (v.status === "pass" ? 1 : 0),
    weight: a.weight ?? 1,
    judged: a.type === "llm-rubric",
    message: a.name ? `${a.name}: ${v.message}` : v.message,
  };
  const details = { ...(a.name ? { name: a.name } : {}), ...(v.details ?? {}) };
  if (Object.keys(details).length > 0) result.details = details;
  return result;
}
