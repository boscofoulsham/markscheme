// Loads and validates markscheme.yml into a SuiteConfig.
// YAML keys are snake_case (require_judge, timeout_ms, cases_file); the result uses camelCase.

import { readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { jsonSchemaProblems } from "./assertions/json-schema.ts";
import { validatePrivacyLeakValue, validateStaleFactValue } from "./assertions/memory.ts";
import { isTrajectoryType, TRAJECTORY_TYPES, validateTrajectoryValue } from "./assertions/trajectory.ts";
import type { Assertion, AssertionType, CalibrationRequirement, RetrievalMetric, RetrievalSpec, SuiteCase, SuiteConfig } from "./types.ts";

export const ASSERTION_TYPES = [
  "contains",
  "not-contains",
  "icontains",
  "regex",
  "not-regex",
  "equals",
  "is-json",
  "json-schema",
  "max-length",
  "min-length",
  "max-words",
  "min-words",
  "exit-code",
  "no-em-dash",
  "british-english",
  "llm-rubric",
  "retrieval",
  "stale-fact",
  "privacy-leak",
  ...TRAJECTORY_TYPES,
] as const satisfies readonly AssertionType[];

export const RETRIEVAL_METRICS = ["recall_at_k", "mrr", "ndcg_at_k"] as const satisfies readonly RetrievalMetric[];
/** Default cut-off when a retrieval assertion gives no k. */
export const DEFAULT_RETRIEVAL_K = 10;
/** Default minimum per metric when a retrieval assertion gives none. */
export const DEFAULT_RETRIEVAL_MIN = 0.5;

export const DEFAULT_THRESHOLD = 0.8;

/** Thrown for any problem with a suite config. `issues` holds one line per problem, each starting with the field path. */
export class ConfigError extends Error {
  readonly issues: string[];
  constructor(source: string, issues: string[]) {
    super(`Invalid markscheme config (${source}):\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

/**
 * v2 path keys (rubric_file, judge.calibration) must stay inside the suite's folder, so a suite cannot make
 * the judge job read files such as /proc/self/environ. Returns a problem message, or null when the path is fine.
 * Symbolic links are followed when the target exists. (v1's cases_file is left as it was, for compatibility.)
 */
export function outsideSuite(baseDir: string, path: string): string | null {
  if (isAbsolute(path)) return `must be a path inside the suite's folder, not an absolute path (${path})`;
  const root = resolve(baseDir);
  let target = resolve(root, path);
  try {
    target = realpathSync(target);
  } catch {
    // Missing files are reported where they are read.
  }
  let realRoot = root;
  try {
    realRoot = realpathSync(root);
  } catch {
    // Keep the resolved path.
  }
  return target === realRoot || target.startsWith(realRoot + sep) || target.startsWith(root + sep)
    ? null
    : `must stay inside the suite's folder (${path} is outside it)`;
}

/** Parses "/pattern/flags" into a RegExp, or treats the whole string as a pattern with no flags. Throws on bad patterns. */
export function compileRegex(value: string): RegExp {
  const m = /^\/(.+)\/([dgimsuvy]*)$/s.exec(value);
  return m ? new RegExp(m[1] as string, m[2]) : new RegExp(value);
}

const isMetric = (m: unknown): m is RetrievalMetric => (RETRIEVAL_METRICS as readonly unknown[]).includes(m);

/** Problems with a retrieval `metrics` value: a non-empty list of metric names, or a non-empty map of metric to a minimum in [0, 1]. */
function metricsProblems(metrics: unknown): string[] {
  if (metrics === undefined) return [];
  const names = `use ${RETRIEVAL_METRICS.join(", ")}`;
  if (Array.isArray(metrics)) {
    if (metrics.length === 0) return ["must list at least one metric"];
    return metrics.filter((m) => !isMetric(m)).map((m) => `unknown metric ${JSON.stringify(m)}; ${names}`);
  }
  if (typeof metrics !== "object" || metrics === null) return [`expected a list of metrics or a map of metric to minimum; ${names}`];
  const entries = Object.entries(metrics);
  if (entries.length === 0) return ["must list at least one metric"];
  const problems: string[] = [];
  for (const [m, v] of entries) {
    if (!isMetric(m)) problems.push(`unknown metric "${m}"; ${names}`);
    else if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) problems.push(`${m}: expected a minimum between 0 and 1`);
  }
  return problems;
}

const STRING_VALUE_TYPES = new Set<AssertionType>(["contains", "not-contains", "icontains", "regex", "not-regex", "llm-rubric"]);

/** Largest allowed repeat count, so a typo cannot launch thousands of agent runs. */
export const MAX_REPEAT = 100;
const repeatSchema = z
  .number({ error: "expected a whole number" })
  .int({ error: "must be a whole number" })
  .min(1, { error: "must be 1 or more" })
  .max(MAX_REPEAT, { error: `must be ${MAX_REPEAT} or less` });

/** The closest assertion type to a mistyped one, by edit distance, when it is close enough to be a typo. */
export function closestAssertionType(input: string): string | null {
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const t of ASSERTION_TYPES) {
    const d = editDistance(input.toLowerCase(), t);
    if (d < bestDistance) {
      best = t;
      bestDistance = d;
    }
  }
  return best !== null && bestDistance <= Math.max(2, Math.floor(input.length / 4)) ? best : null;
}

function editDistance(a: string, b: string): number {
  if (a.length > 64 || b.length > 64) return Infinity;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

function unknownTypeMessage(input: unknown): string {
  const guess = typeof input === "string" ? closestAssertionType(input) : null;
  return `${guess === null ? "" : `unknown type "${String(input)}"; did you mean "${guess}"? `}expected one of: ${ASSERTION_TYPES.join(", ")}`;
}

const assertionSchema = z
  .strictObject({
    type: z.enum(ASSERTION_TYPES, { error: (issue) => unknownTypeMessage(issue.input) }),
    value: z.unknown().optional(),
    weight: z.number({ error: "expected a number" }).min(0, { error: "must be 0 or more" }).max(1_000_000, { error: "must be 1000000 or less" }).optional(),
    name: z.string({ error: "expected a string" }).optional(),
    // retrieval only (contract with mcp-commonplace): expected ids, cut-off, metrics and minimums.
    // Ids are opaque strings compared exactly, so numbers are refused rather than converted (007 would become 7).
    expected: z
      .array(z.string({ error: (iss) => (typeof iss.input === "number" ? "ids must be strings; quote numeric ids, e.g. '007'" : "ids must be strings") }), {
        error: "expected a list of ids",
      })
      .optional(),
    k: z.number({ error: "expected a whole number" }).int({ error: "must be a whole number" }).positive({ error: "must be more than 0" }).optional(),
    // A list of metrics, or a map of metric to minimum; checked in superRefine so errors stay specific.
    metrics: z.unknown().optional(),
    min: z.number({ error: "expected a number between 0 and 1" }).min(0, { error: "must be between 0 and 1" }).max(1, { error: "must be between 0 and 1" }).optional(),
    // llm-rubric only: read the rubric text from a file (relative to the suite file) instead of value.
    rubric_file: z.string({ error: "expected a path to a rubric file" }).min(1, { error: "must not be empty" }).optional(),
  })
  .superRefine((a, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: "custom", message, path: ["value"] });
    if (a.type !== "retrieval") {
      for (const key of ["expected", "k", "metrics", "min"] as const) {
        if (a[key] !== undefined) ctx.addIssue({ code: "custom", message: `"${key}" is only used by "retrieval" assertions`, path: [key] });
      }
    }
    if (a.rubric_file !== undefined && a.type !== "llm-rubric") {
      ctx.addIssue({ code: "custom", message: `"rubric_file" is only used by "llm-rubric" assertions`, path: ["rubric_file"] });
    }
    if (a.type === "llm-rubric" && a.rubric_file !== undefined) {
      if (a.value !== undefined) bad(`give the rubric either as "value" or as "rubric_file", not both`);
      return;
    }
    if (isTrajectoryType(a.type)) {
      const problem = validateTrajectoryValue(a.type, a.value);
      if (problem) bad(problem);
      return;
    }
    if (STRING_VALUE_TYPES.has(a.type)) {
      if (typeof a.value !== "string" || a.value === "") {
        bad(`"${a.type}" needs a non-empty string value`);
        return;
      }
      if (a.type === "regex" || a.type === "not-regex") {
        try {
          compileRegex(a.value);
        } catch (err) {
          bad(`invalid regular expression: ${(err as Error).message}`);
        }
      }
    } else if (a.type === "equals") {
      if (a.value === undefined) bad(`"equals" needs a value`);
    } else if (a.type === "max-length" || a.type === "min-length" || a.type === "max-words" || a.type === "min-words") {
      if (typeof a.value !== "number" || !Number.isInteger(a.value) || a.value < 0) {
        bad(`"${a.type}" needs a whole number value of 0 or more`);
      }
    } else if (a.type === "exit-code") {
      if (a.value !== undefined && (typeof a.value !== "number" || !Number.isInteger(a.value))) {
        bad(`"exit-code" value must be a whole number (default 0)`);
      }
    } else if (a.type === "json-schema") {
      if (typeof a.value !== "object" || a.value === null || Array.isArray(a.value)) {
        bad(`"json-schema" needs a JSON schema object as its value`);
      } else {
        // A schema with a keyword markscheme does not check is refused here, not at check time.
        const problems = jsonSchemaProblems(a.value);
        if (problems.length > 0) bad(`"json-schema" schema cannot be checked: ${problems.join("; ")}`);
      }
    } else if (a.type === "british-english") {
      const v = a.value;
      const ok =
        v === undefined ||
        (typeof v === "object" && v !== null && !Array.isArray(v) &&
          Object.entries(v).every(([k, x]) => (k === "allow_ize" || k === "allowIze") && typeof x === "boolean"));
      if (!ok) bad(`"british-english" value, if given, must be { allow_ize: true|false }`);
    } else if (a.type === "is-json" || a.type === "no-em-dash") {
      if (a.value !== undefined) bad(`"${a.type}" takes no value`);
    } else if (a.type === "stale-fact" || a.type === "privacy-leak") {
      const problem = a.type === "stale-fact" ? validateStaleFactValue(a.value) : validatePrivacyLeakValue(a.value);
      if (problem) bad(problem);
    } else if (a.type === "retrieval") {
      if (a.value !== undefined) bad(`"retrieval" takes expected, k, metrics and min instead of a value`);
      for (const problem of metricsProblems(a.metrics)) ctx.addIssue({ code: "custom", message: problem, path: ["metrics"] });
      if (a.expected === undefined || a.expected.length === 0) {
        ctx.addIssue({ code: "custom", message: `"retrieval" needs "expected": a non-empty list of relevant ids`, path: ["expected"] });
      } else if (a.expected.some((id) => id === "")) {
        ctx.addIssue({ code: "custom", message: "ids must not be empty", path: ["expected"] });
      }
      if (a.min !== undefined && a.metrics !== undefined && a.metrics !== null && !Array.isArray(a.metrics)) {
        ctx.addIssue({ code: "custom", message: `give minimums either in the "metrics" map or as "min", not both`, path: ["min"] });
      }
    }
  });

const varValue = z.union([z.string(), z.number(), z.boolean()], { error: "expected a string, number or boolean" }).transform(String);

const pathList = z
  .union([z.string().min(1, { error: "must not be empty" }), z.array(z.string().min(1, { error: "must not be empty" })).min(1, { error: "must list at least one path" })], {
    error: "expected a path or a list of paths",
  })
  .transform((v) => (Array.isArray(v) ? v : [v]));

const caseSchema = z.strictObject({
  id: z.union([z.string(), z.number()], { error: "expected a string" }).transform(String).pipe(z.string().min(1, { error: "must not be empty" })),
  input: z.string({ error: "expected a string" }).default(""),
  repeat: repeatSchema.optional(),
  traces: pathList.optional(),
  output: z.string({ error: "expected a string" }).optional(),
  vars: z.record(z.string(), varValue).optional(),
  assert: z.array(assertionSchema, { error: "expected a list of assertions" }).default([]),
});

const unitInterval = z.number({ error: "expected a number between 0 and 1" }).min(0, { error: "must be between 0 and 1" }).max(1, { error: "must be between 0 and 1" });

const judgeObjectSchema = z.strictObject({
  spec: z.string({ error: "expected a judge spec string, e.g. anthropic:claude-haiku-5-5" }).min(1).optional(),
  calibration: z.string({ error: "expected a path to a calibration.json file or a directory of them" }).min(1).optional(),
  require_calibration: z
    .union(
      [
        z.literal(true),
        z.strictObject({
          min_tpr: unitInterval.optional(),
          min_tnr: unitInterval.optional(),
          // Trust a calibration made from recorded verdicts (calibrate --verdicts); by default only live ones count.
          allow_recorded: z.boolean({ error: "expected true or false" }).optional(),
        }),
      ],
      { error: "expected true or { min_tpr, min_tnr, allow_recorded }" },
    )
    .optional(),
  // A stronger judge asked once when the first judge cannot decide (see withEscalation in src/judge/index.ts).
  escalate_to: z.string({ error: "expected a judge spec string, e.g. anthropic:claude-sonnet-5-5" }).trim().min(1, { error: "must not be empty" }).optional(),
});

const suiteSchema = z.strictObject({
  // version 2 is accepted as a label for suites that use v2 features; both parse the same way.
  version: z.union([z.literal(1), z.literal(2)], { error: "expected version 1 or 2" }).default(1),
  name: z.string({ error: "expected a string" }).min(1, { error: "must not be empty" }).default("markscheme"),
  threshold: z
    .number({ error: "expected a number between 0 and 1" })
    .min(0, { error: "must be between 0 and 1" })
    .max(1, { error: "must be between 0 and 1" })
    .default(DEFAULT_THRESHOLD),
  judge: z
    .union([z.string().min(1, { error: "must not be empty" }), judgeObjectSchema], {
      error: "expected a judge spec string (e.g. anthropic:claude-haiku-5-5) or { spec, calibration, require_calibration, escalate_to }",
    })
    .optional(),
  repeat: repeatSchema.optional(),
  badge: z.enum(["overall", "pass_hat_k"], { error: 'expected "overall" or "pass_hat_k"' }).optional(),
  require_judge: z.boolean({ error: "expected true or false" }).optional(),
  run: z
    .strictObject({
      command: z.string({ error: "expected a shell command string" }).min(1, { error: "must not be empty" }),
      timeout_ms: z.number({ error: "expected a number of milliseconds" }).int({ error: "must be a whole number" }).positive({ error: "must be more than 0" }).optional(),
      cwd: z.string({ error: "expected a string" }).optional(),
      env_passthrough: z
        .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, { error: "expected an environment variable name such as MY_API_KEY" }), {
          error: "expected a list of environment variable names",
        })
        .optional(),
      env: z.enum(["inherit", "minimal"], { error: 'expected "inherit" or "minimal"' }).optional(),
    })
    .optional(),
  cases: z.array(z.unknown(), { error: "expected a list of cases" }).default([]),
  cases_file: z.string({ error: "expected a path to a .jsonl, .json or .yaml file" }).optional(),
});

type RawCase = z.output<typeof caseSchema>;

function formatPath(path: ReadonlyArray<PropertyKey>, prefix = ""): string {
  let out = prefix;
  for (const p of path) {
    if (typeof p === "number") out += `[${p}]`;
    else out += out === "" ? String(p) : `.${String(p)}`;
  }
  return out === "" ? "(root)" : out;
}

function issuesOf(error: z.ZodError, prefix: string): string[] {
  return error.issues.map((i) => `${formatPath(i.path, prefix)}: ${i.message}`);
}

function toRetrievalSpec(a: RawCase["assert"][number]): RetrievalSpec {
  // Shapes were validated in superRefine.
  const raw = a.metrics as RetrievalMetric[] | Partial<Record<RetrievalMetric, number>> | undefined;
  const metrics: RetrievalMetric[] = raw === undefined ? [...RETRIEVAL_METRICS] : Array.isArray(raw) ? [...new Set(raw)] : (Object.keys(raw) as RetrievalMetric[]);
  const base = a.min ?? DEFAULT_RETRIEVAL_MIN;
  const min = { recall_at_k: base, mrr: base, ndcg_at_k: base };
  if (raw !== undefined && !Array.isArray(raw)) {
    for (const [m, v] of Object.entries(raw) as Array<[RetrievalMetric, number | undefined]>) if (v !== undefined) min[m] = v;
  }
  return { expected: [...new Set(a.expected ?? [])], k: a.k ?? DEFAULT_RETRIEVAL_K, metrics, min };
}

function toAssertion(a: RawCase["assert"][number], baseDir: string, issues: string[], label: string): Assertion {
  const out: Assertion = { type: a.type };
  if (a.type === "retrieval") {
    out.value = toRetrievalSpec(a);
  } else if (a.type === "llm-rubric" && a.rubric_file !== undefined) {
    const outside = outsideSuite(baseDir, a.rubric_file);
    if (outside) {
      issues.push(`${label}.rubric_file: ${outside}`);
      return out;
    }
    try {
      out.value = readFileSync(resolve(baseDir, a.rubric_file), "utf8").trim();
      if (out.value === "") issues.push(`${label}.rubric_file: ${a.rubric_file} is empty`);
    } catch (err) {
      issues.push(`${label}.rubric_file: cannot read ${a.rubric_file} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
    }
    if (a.name === undefined) out.name = basename(a.rubric_file).replace(/\.[^.]+$/, "");
  } else if (a.value !== undefined) {
    if (a.type === "british-english" && typeof a.value === "object" && a.value !== null) {
      const v = a.value as Record<string, boolean>;
      out.value = { allowIze: v.allow_ize ?? v.allowIze ?? false };
    } else {
      out.value = a.value;
    }
  }
  if (a.weight !== undefined) out.weight = a.weight;
  if (a.name !== undefined) out.name = a.name;
  return out;
}

function toCase(c: RawCase, baseDir: string, issues: string[], label: string): SuiteCase {
  const out: SuiteCase = { id: c.id, input: c.input, assert: c.assert.map((a, i) => toAssertion(a, baseDir, issues, `${label}.assert[${i}]`)) };
  if (c.output !== undefined) out.output = c.output;
  if (c.vars !== undefined) out.vars = c.vars;
  if (c.repeat !== undefined) out.repeat = c.repeat;
  if (c.traces !== undefined) out.traces = c.traces;
  return out;
}

/** Reads raw case objects from a cases file, labelled with a location prefix for error messages. */
function readCasesFile(file: string, baseDir: string, issues: string[]): Array<{ label: string; raw: unknown }> {
  const full = resolve(baseDir, file);
  let text: string;
  try {
    text = readFileSync(full, "utf8");
  } catch (err) {
    issues.push(`cases_file: cannot read ${file} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
    return [];
  }
  const ext = extname(full).toLowerCase();
  const out: Array<{ label: string; raw: unknown }> = [];
  if (ext === ".jsonl" || ext === ".ndjson") {
    text.split(/\r?\n/).forEach((line, i) => {
      if (line.trim() === "") return;
      try {
        out.push({ label: `${file}:${i + 1}`, raw: JSON.parse(line) });
      } catch (err) {
        issues.push(`${file}:${i + 1}: invalid JSON (${(err as Error).message})`);
      }
    });
    return out;
  }
  let doc: unknown;
  try {
    doc = ext === ".json" ? JSON.parse(text) : parseYaml(text);
  } catch (err) {
    issues.push(`cases_file: ${file} could not be parsed (${(err as Error).message})`);
    return [];
  }
  if (doc && typeof doc === "object" && !Array.isArray(doc) && "cases" in doc) doc = (doc as { cases: unknown }).cases;
  if (!Array.isArray(doc)) {
    issues.push(`cases_file: ${file} must contain a list of cases (or an object with a "cases" list)`);
    return [];
  }
  doc.forEach((raw, i) => out.push({ label: `${file}[${i}]`, raw }));
  return out;
}

/**
 * Parses and validates suite YAML. `baseDir` is used to resolve `cases_file`.
 * Throws ConfigError listing every problem with its field path.
 */
export function parseSuite(text: string, baseDir: string, source = "markscheme.yml"): SuiteConfig {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (err) {
    throw new ConfigError(source, [`(root): YAML could not be parsed (${(err as Error).message})`]);
  }
  if (doc === null || doc === undefined) throw new ConfigError(source, ["(root): the file is empty"]);
  if (typeof doc !== "object" || Array.isArray(doc)) throw new ConfigError(source, ["(root): expected a mapping of settings"]);

  const top = suiteSchema.safeParse(doc);
  if (!top.success) throw new ConfigError(source, issuesOf(top.error, ""));
  const s = top.data;

  const issues: string[] = [];
  const entries: Array<{ label: string; raw: unknown }> = s.cases.map((raw, i) => ({ label: `cases[${i}]`, raw }));
  if (s.cases_file !== undefined) entries.push(...readCasesFile(s.cases_file, baseDir, issues));

  const cases: SuiteCase[] = [];
  const seen = new Map<string, string>();
  for (const { label, raw } of entries) {
    const r = caseSchema.safeParse(raw);
    if (!r.success) {
      issues.push(...issuesOf(r.error, label));
      continue;
    }
    const c = r.data;
    const earlier = seen.get(c.id);
    if (earlier) issues.push(`${label}.id: duplicate case id "${c.id}" (also used by ${earlier})`);
    seen.set(c.id, label);
    if (c.output === undefined && s.run === undefined) {
      issues.push(`${label}: case "${c.id}" has no "output" and the suite has no run.command`);
    }
    if (c.output !== undefined && c.repeat !== undefined && c.repeat > 1) {
      issues.push(`${label}.repeat: case "${c.id}" has a fixed output, so repeating it measures nothing`);
    }
    cases.push(toCase(c, baseDir, issues, label));
  }
  if (entries.length === 0 && issues.length === 0) issues.push("cases: at least one case is needed (inline or through cases_file)");
  if (issues.length > 0) throw new ConfigError(source, issues);

  if (s.badge === "pass_hat_k" && !(s.repeat !== undefined && s.repeat > 1) && !cases.some((c) => (c.repeat ?? 1) > 1)) {
    throw new ConfigError(source, ['badge: "pass_hat_k" needs repeat of 2 or more on the suite or a case']);
  }

  const config: SuiteConfig = { version: 1, name: s.name, threshold: s.threshold, cases };
  if (typeof s.judge === "string") config.judge = s.judge;
  else if (s.judge !== undefined) {
    if (s.judge.spec !== undefined) config.judge = s.judge.spec;
    if (s.judge.escalate_to !== undefined) config.judgeEscalateTo = s.judge.escalate_to;
    const req = s.judge.require_calibration;
    if (req !== undefined && s.judge.calibration === undefined) {
      throw new ConfigError(source, ["judge.require_calibration: needs judge.calibration, the calibration.json file or directory to check against"]);
    }
    if (s.judge.calibration !== undefined && req !== undefined) {
      const outside = outsideSuite(baseDir, s.judge.calibration);
      if (outside) throw new ConfigError(source, [`judge.calibration: ${outside}`]);
      const cal: CalibrationRequirement = { path: s.judge.calibration };
      if (req !== true) {
        if (req.min_tpr !== undefined) cal.minTpr = req.min_tpr;
        if (req.min_tnr !== undefined) cal.minTnr = req.min_tnr;
        if (req.allow_recorded === true) cal.allowRecorded = true;
      }
      config.calibration = cal;
    }
  }
  if (s.repeat !== undefined) config.repeat = s.repeat;
  if (s.badge !== undefined) config.badge = s.badge;
  if (s.require_judge !== undefined) config.requireJudge = s.require_judge;
  if (s.run !== undefined) {
    config.run = { command: s.run.command };
    if (s.run.timeout_ms !== undefined) config.run.timeoutMs = s.run.timeout_ms;
    if (s.run.cwd !== undefined) config.run.cwd = s.run.cwd;
    if (s.run.env_passthrough !== undefined) config.run.envPassthrough = [...new Set(s.run.env_passthrough)];
    if (s.run.env !== undefined) config.run.env = s.run.env;
  }
  return config;
}

/** Reads and validates a suite file. Throws ConfigError on any problem, including a missing file. */
export async function loadSuite(path: string): Promise<SuiteConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new ConfigError(path, [code === "ENOENT" ? `(root): file not found: ${path} (pass --config <suite file>, or run from the folder that holds it)` : `(root): cannot read ${path} (${code ?? (err as Error).message})`]);
  }
  return parseSuite(text, dirname(resolve(path)), path);
}
