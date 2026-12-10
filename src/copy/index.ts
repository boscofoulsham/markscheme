// Loop (c): copy and claims. Deterministic style checks, claim checks against sources.yml with a
// judge, and an optional tone check. Returns a standard RunResult with threshold 1.0.

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { summarise } from "../score.ts";
import type { CaseResult, CheckResult, Judge, JsonSchema, RunResult, SourceEntry } from "../types.ts";
import { HARNESS_VERSION } from "../version.ts";
import {
  checkExclamations,
  findAmericanSpellings,
  findBannedPhrases,
  findEmDashes,
  findHypeWords,
  findLongSentences,
} from "./checks.ts";
import { checkClaim, extractClaims, loadSources } from "./claims.ts";
import { loadCopyConfig, type CopyConfig } from "./config.ts";

export { checkClaim, extractClaims, loadSources, parseSources, rankSources, quoteAppearsIn } from "./claims.ts";
export { defaultCopyConfig, loadCopyConfig, parseCopyConfig, type CopyConfig } from "./config.ts";
export * from "./checks.ts";

export interface RunCopyCheckOptions {
  files: string[];
  sourcesFile?: string;
  configFile?: string;
  judge?: Judge;
  cwd?: string;
  now?: () => Date;
  /** When true, judged checks that were skipped (no judge) fail the run. */
  requireJudge?: boolean;
}

export const COPY_THRESHOLD = 1;

/** Judge calls in flight at once. */
const CONCURRENCY = 4;

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function displayPath(cwd: string, file: string): string {
  const abs = resolve(cwd, file);
  const rel = relative(cwd, abs);
  const shown = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : abs;
  return shown.split(sep).join("/");
}

function check(
  kind: string,
  id: string,
  status: CheckResult["status"],
  message: string,
  extra: { location?: CheckResult["location"]; details?: Record<string, unknown>; judged?: boolean } = {},
): CheckResult {
  return {
    id,
    kind,
    status,
    score: status === "pass" ? 1 : 0,
    weight: 1,
    judged: extra.judged ?? false,
    message,
    ...(extra.location ? { location: extra.location } : {}),
    ...(extra.details ? { details: extra.details } : {}),
  };
}

/** One fail check per finding, or a single pass check when there are none. */
function findingsToChecks<T extends { line: number; column: number }>(
  kind: string,
  file: string,
  findings: readonly T[],
  passMessage: string,
  describe: (f: T) => string,
  details?: (f: T) => Record<string, unknown>,
): CheckResult[] {
  if (findings.length === 0) return [check(kind, `copy:${kind}:${file}`, "pass", passMessage, { location: { file, line: 1 } })];
  return findings.map((f) =>
    check(kind, `copy:${kind}:${file}:${f.line}:${f.column}`, "fail", describe(f), {
      location: { file, line: f.line, column: f.column },
      ...(details ? { details: details(f) } : {}),
    }),
  );
}

function deterministicChecks(text: string, file: string, config: CopyConfig): CheckResult[] {
  const checks: CheckResult[] = [];
  checks.push(
    ...findingsToChecks("no-em-dash", file, findEmDashes(text), "No em dashes", (f) =>
      f.char === "--" ? `"--" used as a dash; use a comma, colon, brackets or a full stop` : `Dash used as punctuation (U+${f.char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}); use a comma, colon, brackets or a full stop`,
    ),
  );
  if (config.british) {
    checks.push(
      ...findingsToChecks(
        "british-english",
        file,
        findAmericanSpellings(text, { allowIze: config.allow_ize }),
        "No American spellings found",
        (f) => `American spelling "${f.word}"; use "${f.suggestion}"`,
        (f) => ({ word: f.word, suggestion: f.suggestion }),
      ),
    );
  }
  if (config.banned_phrases.length > 0) {
    checks.push(
      ...findingsToChecks("banned-phrase", file, findBannedPhrases(text, config.banned_phrases), "No banned phrases", (f) => `Banned phrase "${f.match}"`),
    );
  }
  if (config.hype_words.length > 0) {
    checks.push(
      ...findingsToChecks("hype-word", file, findHypeWords(text, config.hype_words), "No hype words", (f) => `Hype word "${f.match}"; say what it does instead`),
    );
  }
  const ex = checkExclamations(text, config.max_exclamations_per_100_words);
  const exDetails = { count: ex.count, words: ex.words, allowed: ex.allowed, positions: ex.findings };
  checks.push(
    ex.exceeded
      ? check("exclamations", `copy:exclamations:${file}`, "fail", `${ex.count} exclamation marks in ${ex.words} words; at most ${ex.allowed} allowed (${config.max_exclamations_per_100_words} per 100 words)`, {
          location: { file, line: ex.findings[0]?.line ?? 1, column: ex.findings[0]?.column ?? 1 },
          details: exDetails,
        })
      : check("exclamations", `copy:exclamations:${file}`, "pass", `${ex.count} exclamation marks (at most ${ex.allowed})`, { location: { file, line: 1 }, details: exDetails }),
  );
  checks.push(
    ...findingsToChecks(
      "sentence-length",
      file,
      findLongSentences(text, config.max_sentence_words),
      `No sentences over ${config.max_sentence_words} words`,
      (f) => `Sentence of ${f.words} words (max ${config.max_sentence_words}): "${f.excerpt}"`,
      (f) => ({ words: f.words }),
    ),
  );
  return checks;
}

async function claimChecks(
  text: string,
  file: string,
  config: CopyConfig,
  sources: SourceEntry[] | null,
  judge: Judge | undefined,
): Promise<CheckResult[]> {
  const claims = extractClaims(text, file, config.claims.cues);
  if (claims.length === 0) {
    return [check("claim", `copy:claim:${file}`, "pass", "No claims found", { location: { file, line: 1 } })];
  }
  if (!sources) {
    return claims.map((c) =>
      check("claim", `copy:claim:${c.id}`, "fail", NO_SOURCES_MESSAGE, {
        location: { file, line: c.line },
        details: { claim: c.text },
        judged: true,
      }),
    );
  }
  const results = await mapLimit(claims, CONCURRENCY, (c) =>
    checkClaim(c, sources, judge, { maxSources: config.claims.max_sources }),
  );
  return results.map((r) => r.check);
}

export const TONE_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["on_tone", "score", "issues", "reasoning"],
  properties: {
    on_tone: { type: "boolean" },
    score: { type: "number" },
    issues: { type: "array", items: { type: "string" } },
    reasoning: { type: "string" },
  },
};

let toneRubric: string | undefined;
function loadToneRubric(): string {
  toneRubric ??= readFileSync(new URL("./rubrics/tone.md", import.meta.url), "utf8");
  return toneRubric;
}

async function toneCheck(text: string, file: string, examples: string, judge: Judge | undefined): Promise<CheckResult> {
  const id = `copy:tone:${file}`;
  const location = { file, line: 1 };
  if (!judge || !judge.available()) {
    return check("tone", id, "skipped", "Tone not checked: no judge available", { location, judged: true });
  }
  let res;
  try {
    res = await judge.judge<unknown>({
      rubricId: "copy/tone.md",
      rubric: loadToneRubric(),
      input: `EXAMPLES:\n${examples.trim()}\n\nCOPY:\n${text.trim()}`,
      schema: TONE_SCHEMA,
      maxTokens: 800,
    });
  } catch (err) {
    return check("tone", id, "error", `Judge failed: ${(err as Error).message}`, { location, judged: true });
  }
  if (res.status === "skipped") return check("tone", id, "skipped", `Tone not checked: ${res.reason}`, { location, judged: true });
  if (res.status === "error") return check("tone", id, "error", `Judge error: ${res.reason}`, { location, judged: true });
  const out = res.output as { on_tone?: unknown; score?: unknown; issues?: unknown; reasoning?: unknown } | null;
  if (!out || typeof out.on_tone !== "boolean" || typeof out.score !== "number" || !Array.isArray(out.issues)) {
    return check("tone", id, "fail", "Judge answer did not match the tone schema; failing closed", {
      location,
      judged: true,
      details: { output: res.output, model: res.model },
    });
  }
  const issues = out.issues.filter((i): i is string => typeof i === "string");
  const details = { score: out.score, issues, reasoning: out.reasoning, model: res.model, cached: res.cached };
  return out.on_tone
    ? check("tone", id, "pass", "On tone", { location, judged: true, details })
    : check("tone", id, "fail", `Off tone${issues[0] ? `: ${issues[0]}` : ""}`, { location, judged: true, details });
}

const NO_SOURCES_MESSAGE = "Claim cannot be checked: a sources file is required (sources.yml); pass --sources";

function reasonFor(c: CheckResult): string {
  const where = c.location ? `${c.location.file}:${c.location.line}${c.location.column ? `:${c.location.column}` : ""}` : c.id;
  return `${where} ${c.kind}${c.status === "error" ? " (error)" : ""}: ${c.message}`;
}

/**
 * One line per failing check, except that claims failing for want of a sources file share one line: the
 * cause is the same for every claim, and listing each would bury the other reasons.
 */
function failureLines(failing: readonly CheckResult[]): string[] {
  const noSources = failing.filter((c) => c.kind === "claim" && c.message === NO_SOURCES_MESSAGE);
  const lines = failing.filter((c) => !noSources.includes(c)).map(reasonFor);
  const [first] = noSources;
  if (first !== undefined) {
    const more = noSources.length - 1;
    lines.push(more === 0 ? reasonFor(first) : `${reasonFor(first)} (and ${more} more claim${more === 1 ? "" : "s"} for the same reason)`);
  }
  return lines;
}

/** Run the copy and claims check over files. Any failing or erroring check fails the run. */
export async function runCopyCheck(opts: RunCopyCheckOptions): Promise<RunResult> {
  const now = opts.now ?? (() => new Date());
  const cwd = opts.cwd ?? process.cwd();
  const startedAt = now().toISOString();
  const cases: CaseResult[] = [];
  const setup: CheckResult[] = [];

  let config: CopyConfig | null = null;
  try {
    config = await loadCopyConfig(opts.configFile, cwd);
  } catch (err) {
    setup.push(check("config", "copy:config", "error", (err as Error).message));
  }

  let sources: SourceEntry[] | null = null;
  if (opts.sourcesFile) {
    try {
      sources = await loadSources(opts.sourcesFile, cwd);
    } catch (err) {
      setup.push(check("config", "copy:sources", "error", (err as Error).message));
    }
  }

  let examples: string | null = null;
  if (config?.tone.enabled && config.tone.examples_file) {
    try {
      examples = await readFile(config.tone.examples_file, "utf8");
    } catch {
      setup.push(check("config", "copy:tone-examples", "error", `Tone examples file not found: ${config.tone.examples_file}`));
    }
  }

  if (opts.files.length === 0) setup.push(check("config", "copy:files", "error", "No files to check"));
  if (setup.length > 0) cases.push({ caseId: "copy:setup", output: "", exitCode: null, durationMs: 0, checks: setup });

  if (config) {
    for (const f of opts.files) {
      const t0 = Date.now();
      const file = displayPath(cwd, f);
      let text: string;
      try {
        text = await readFile(resolve(cwd, f), "utf8");
      } catch {
        cases.push({
          caseId: file,
          output: "",
          exitCode: null,
          durationMs: Date.now() - t0,
          checks: [check("file", `copy:file:${file}`, "error", `File not found: ${file}`, { location: { file, line: 1 } })],
        });
        continue;
      }
      const checks = deterministicChecks(text, file, config);
      if (config.claims.enabled) {
        // If sources failed to load, claims fail on the setup error, not with "a sources file is required".
        if (opts.sourcesFile && !sources) {
          checks.push(check("claim", `copy:claim:${file}`, "error", "Claims not checked: the sources file could not be loaded", { location: { file, line: 1 }, judged: true }));
        } else {
          checks.push(...(await claimChecks(text, file, config, sources, opts.judge)));
        }
      }
      if (config.tone.enabled && examples !== null) checks.push(await toneCheck(text, file, examples, opts.judge));
      cases.push({ caseId: file, output: "", exitCode: null, durationMs: Date.now() - t0, checks });
    }
  }

  const all = cases.flatMap((c) => c.checks);
  const summary = summarise(all);
  const failureReasons = failureLines(all.filter((c) => c.status === "fail" || c.status === "error"));
  if (opts.requireJudge && summary.judgeSkipped > 0) {
    failureReasons.push(`Judge required but ${summary.judgeSkipped} judged check(s) were skipped`);
  }
  if (summary.overall === null && failureReasons.length === 0) failureReasons.push("No checks ran");
  if (summary.overall !== null && summary.overall < COPY_THRESHOLD && failureReasons.length === 0) {
    failureReasons.push(`Score ${summary.overall} is below the threshold of ${COPY_THRESHOLD}`);
  }

  return {
    schema: "markscheme.run/v1",
    suite: "copy",
    startedAt,
    finishedAt: now().toISOString(),
    harnessVersion: HARNESS_VERSION,
    judge: { id: opts.judge?.id ?? null, available: opts.judge?.available() ?? false },
    threshold: COPY_THRESHOLD,
    passed: failureReasons.length === 0,
    failureReasons,
    summary,
    cases,
  };
}
