// The CI calibration gate: decides whether a judged llm-rubric check may run, from calibration.json files.
// Re-exported by src/assertions/rubric.ts, where the runner and the llm-rubric assertion pick it up.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CalibrationGate } from "../assertions/rubric.ts";
import type { CalibrationReport, CalibrationRequirement } from "../types.ts";
import { isMockJudgeId } from "../score.ts";
import { MIN_PER_CLASS } from "./report.ts";
import { parseCalibrationReport } from "./schema.ts";

/** Largest calibration file the gate reads. Real reports are a few kilobytes. */
const MAX_CALIBRATION_BYTES = 5 * 1024 * 1024;

type GateAnswer = ReturnType<CalibrationGate["check"]>;
type Loaded = { ok: true; reports: CalibrationReport[] } | { ok: false; reason: string };

/**
 * Rubric text as it is hashed and sent to the judge: line endings made "\n" (a rubric checked out with CRLF or CR
 * line endings hashes as it does with LF) and surrounding whitespace removed. Text with LF line endings is only
 * trimmed, so calibrations made before line endings were normalised still match.
 */
export function normaliseRubric(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

/** SHA-256 (hex) of the normalised rubric text (see normaliseRubric). calibrate records it and the gate matches on it. */
export function rubricSha256(text: string): string {
  return createHash("sha256").update(normaliseRubric(text), "utf8").digest("hex");
}

function errorText(err: unknown): string {
  const code = (err as NodeJS.ErrnoException).code;
  return code ?? (err as Error).message;
}

function readReport(file: string, shown: string): { ok: true; report: CalibrationReport } | { ok: false; reason: string } {
  let text: string;
  try {
    if (statSync(file).size > MAX_CALIBRATION_BYTES) return { ok: false, reason: `calibration file ${shown} is larger than 5 MB` };
    text = readFileSync(file, "utf8");
  } catch (err) {
    return { ok: false, reason: `cannot read calibration file ${shown} (${errorText(err)})` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: `calibration file ${shown} is not valid JSON` };
  }
  const parsed = parseCalibrationReport(value);
  return parsed.ok ? parsed : { ok: false, reason: `calibration file ${shown} is ${parsed.reason}` };
}

/** The .json files to read: the path itself, or every .json file in it (name order) when it is a directory. */
function calibrationFiles(path: string, shown: string): { ok: true; files: Array<{ file: string; shown: string }> } | { ok: false; reason: string } {
  let isDirectory: boolean;
  try {
    isDirectory = statSync(path).isDirectory();
  } catch (err) {
    return { ok: false, reason: `cannot read calibration ${shown} (${errorText(err)})` };
  }
  if (!isDirectory) return { ok: true, files: [{ file: path, shown }] };
  const names = readdirSync(path).filter((name) => name.endsWith(".json")).sort();
  if (names.length === 0) return { ok: false, reason: `no .json calibration files in ${shown}` };
  return { ok: true, files: names.map((name) => ({ file: join(path, name), shown: join(shown, name) })) };
}

function loadReports(req: CalibrationRequirement, baseDir: string): Loaded {
  const listed = calibrationFiles(resolve(baseDir, req.path), req.path);
  if (!listed.ok) return listed;
  const reports: CalibrationReport[] = [];
  for (const { file, shown } of listed.files) {
    const read = readReport(file, shown);
    if (!read.ok) return read;
    reports.push(read.report);
  }
  return { ok: true, reports };
}

function format(rate: number): string {
  return rate.toFixed(2);
}

/** Human passes and human fails in a report's test split. */
interface TestCounts {
  passes: number;
  fails: number;
}

function testCounts(report: CalibrationReport): TestCounts {
  const t = report.metrics.test;
  return { passes: t.tp + t.fn, fails: t.tn + t.fp };
}

/** The test TPR and TNR that the confusion counts give, null for a class with no items. */
function countedRates(report: CalibrationReport): { TPR: number | null; TNR: number | null } {
  const t = report.metrics.test;
  return { TPR: t.tp + t.fn > 0 ? t.tp / (t.tp + t.fn) : null, TNR: t.tn + t.fp > 0 ? t.tn / (t.tn + t.fp) : null };
}

/**
 * Null when the test TPR and TNR agree with the confusion counts in the same file, else the reason. A rate must be
 * missing exactly when its class has no items, and the counts must add up: tp + fn + tn + fp is the number of test
 * items judged, and unknown verdicts are part of those (an unknown counts as a fail), so unknown is at most n.
 */
function inconsistentRates(report: CalibrationReport): string | null {
  const t = report.metrics.test;
  const disagree = `the calibration file does not agree with itself`;
  const counts = [t.tp, t.fn, t.tn, t.fp, t.unknown, t.n];
  if (!counts.every((x) => Number.isInteger(x) && x >= 0)) return `${disagree}: its test counts are not whole numbers of 0 or more (re-run markscheme calibrate)`;
  if (t.tp + t.fn + t.tn + t.fp !== t.n) {
    return `${disagree}: its test counts (tp ${t.tp}, fn ${t.fn}, tn ${t.tn}, fp ${t.fp}) add up to ${t.tp + t.fn + t.tn + t.fp}, not n ${t.n} (re-run markscheme calibrate)`;
  }
  if (t.unknown > t.n) return `${disagree}: it has ${t.unknown} unknown verdicts on ${t.n} test items (re-run markscheme calibrate)`;
  const expected = countedRates(report);
  const stored = { TPR: t.tpr, TNR: t.tnr };
  for (const name of ["TPR", "TNR"] as const) {
    const a = expected[name];
    const b = stored[name];
    if (a === null && b === null) continue;
    if (a === null || b === null || Math.abs(a - b) > 1e-9) {
      const given = b === null ? "missing" : String(b);
      const counted = a === null ? "no rate (that class has no items)" : a.toFixed(3);
      return `${disagree}: its test ${name} is ${given} but its counts give ${counted} (re-run markscheme calibrate)`;
    }
  }
  return null;
}

const RELABEL = `Label at least ${MIN_PER_CLASS} items of each class for the test split and re-run markscheme calibrate`;

/**
 * Null when the test split holds both classes, else the reason. With one class only one rate can be measured, so a
 * judge that always gives that class's answer looks perfect. Applies whether or not the suite sets minimums.
 */
function missingClass(counts: TestCounts): string | null {
  const shown = `${counts.passes} passes, ${counts.fails} fails`;
  if (counts.passes === 0 && counts.fails === 0) return `the test split has no labelled items (${shown}). ${RELABEL}`;
  if (counts.fails === 0) return `the test split has no human fails (${shown}), so TNR cannot be measured and a judge that passes everything looks perfect. ${RELABEL}`;
  if (counts.passes === 0) return `the test split has no human passes (${shown}), so TPR cannot be measured and a judge that fails everything looks perfect. ${RELABEL}`;
  return null;
}

/**
 * Null when each class has at least MIN_PER_CLASS test items, else the reason. A rate measured on a handful of items
 * says little (TPR 1.00 on 3 items is consistent with a true TPR well under 0.8), so the gate refuses it whether or not
 * the suite sets a minimum for it: the chance check needs both rates too.
 */
function tooFewItems(counts: TestCounts, req: CalibrationRequirement): string | null {
  const needs: string[] = [];
  const purpose = (name: "TPR" | "TNR", minimum: number | undefined) => (minimum === undefined ? `to measure ${name}` : `to check the ${name} minimum`);
  if (counts.passes < MIN_PER_CLASS) needs.push(`${MIN_PER_CLASS} human passes ${purpose("TPR", req.minTpr)}`);
  if (counts.fails < MIN_PER_CLASS) needs.push(`${MIN_PER_CLASS} human fails ${purpose("TNR", req.minTnr)}`);
  if (needs.length === 0) return null;
  return `too few test items to trust: ${counts.passes} passes, ${counts.fails} fails in the test split (needs at least ${needs.join(" and ")})`;
}

/**
 * Null unless the judge did no better than chance on the test split (TPR + TNR at most 1, so kappa at most 0). Such
 * a judge is refused even when the suite sets no minimums: its verdicts carry no information. The rates come from
 * the confusion counts, which the class checks have already found to hold both classes.
 */
function noBetterThanChance(report: CalibrationReport): string | null {
  const { TPR: tpr, TNR: tnr } = countedRates(report);
  if (tpr === null || tnr === null || tpr + tnr > 1) return null;
  return `the judge does no better than chance on the test split (TPR ${tpr.toFixed(2)} + TNR ${tnr.toFixed(2)} is not above 1)`;
}

function countsText(counts: TestCounts): string {
  return `test split: ${counts.passes} passes, ${counts.fails} fails`;
}

/** Null when the report meets the minimum for one rate, else the reason it does not. */
function belowMinimum(name: "TPR" | "TNR", rate: number | null, minimum: number | undefined, counts: TestCounts): string | null {
  if (minimum === undefined) return null;
  if (rate === null) {
    const missing = name === "TPR" ? "passes" : "fails";
    return `calibration below threshold: test ${name} is undefined (no human ${missing} in the test split), minimum ${format(minimum)} (${countsText(counts)})`;
  }
  return rate < minimum ? `calibration below threshold: test ${name} ${format(rate)} is under ${format(minimum)} (${countsText(counts)})` : null;
}

/** Added to the message of every check the gate lets through on a recorded calibration. */
export const RECORDED_NOTE = "calibration from recorded verdicts, trusted as given";

/** Added to the message of every check the gate lets through on a mock judge's calibration. */
export const MOCK_NOTE = "calibration of a mock judge, whose answers come from a fixture file, trusted as given";

/**
 * True when the report's verdicts did not come from running a model: recorded verdicts (calibrate --verdicts), or a
 * mock judge, which answers from a fixture file. The judge id is checked as well as the source, so a mock judge's
 * report edited to say "live" is still a mock judge's report.
 */
function recordedOrMock(report: CalibrationReport): "recorded" | "mock" | null {
  if (report.judge.source === "verdicts-file") return "recorded";
  return report.judge.source === "mock" || isMockJudgeId(report.judge.id) ? "mock" : null;
}

/**
 * Null when the gate may trust where the report's verdicts came from, else the reason. A report made from a verdicts
 * file (calibrate --verdicts) only claims its judge id: anyone can write such a file with the labels copied into it.
 * A mock judge's fixture is the same thing under another name. So either counts only when the suite sets
 * require_calibration.allow_recorded.
 */
function untrustedSource(report: CalibrationReport, req: CalibrationRequirement): string | null {
  const kind = recordedOrMock(report);
  if (kind === null || req.allowRecorded === true) return null;
  const how =
    kind === "mock"
      ? `it measures the mock judge ${report.judge.id}, which answers from a fixture file rather than a model`
      : `it was made from recorded verdicts, not by running judge ${report.judge.id}`;
  return (
    `untrusted calibration: ${how}, so the gate does not trust it. ` +
    `Re-run markscheme calibrate with --judge${kind === "mock" ? " and a real judge" : ""}, or set judge.require_calibration.allow_recorded: true to trust ${kind === "mock" ? "a mock judge's answers" : "recorded verdicts"}`
  );
}

/** A context window suffix such as "[1m]" at the end of a claude CLI model ("sonnet[1m]", "claude-sonnet-4-5[1m]"). */
const CONTEXT_SUFFIX = /\[[^\]]*\]$/;

/**
 * True when a claude CLI model is a versioned Claude model id: "claude-" with a digit after it ("claude-haiku-5-5",
 * "claude-sonnet-4-5-20250929"), once a context window suffix is removed. That also takes in Bedrock and Vertex ids
 * ("us.anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-sonnet-4-5@20250929"). Claude Code's aliases ("sonnet",
 * "opus", "haiku", "opusplan", "sonnet[1m]") have no "claude-".
 */
function isVersionedClaudeModel(model: string): boolean {
  return /claude-.*\d/i.test(model.replace(CONTEXT_SUFFIX, ""));
}

/**
 * Null when the judge id names a fixed model, else why it does not. Such a judge answers with whatever model its
 * provider maps the name to on the day, so a calibration of it says nothing about the model a later run uses:
 * `claude-cli:default` (the CLI's own default), a claude-cli model that is not a versioned Claude model id (Claude
 * Code's aliases, such as `sonnet` and `sonnet[1m]`), and any model ending in `-latest` or `:latest`. Mock judges
 * name no model and are handled by source. An openai-compatible model name is whatever its server says it is, so
 * only the "latest" endings are refused there: a name such as `gpt-4o` can still move to a newer snapshot.
 */
export function floatingModel(judgeId: string): string | null {
  if (isMockJudgeId(judgeId)) return null;
  const colon = judgeId.indexOf(":");
  const provider = colon === -1 ? judgeId : judgeId.slice(0, colon);
  const model = colon === -1 ? "" : judgeId.slice(colon + 1);
  if (provider === "claude-cli" && (model === "" || model === "default")) return "it gives no model, so the claude CLI uses its own default, which changes as the CLI does";
  if (provider === "claude-cli" && !isVersionedClaudeModel(model)) {
    return `${model} is not a versioned Claude model id such as claude-haiku-5-5, and the claude CLI moves its aliases to newer models`;
  }
  if (/[-:]latest$/i.test(model)) return `${model} is an alias that moves to newer models`;
  return null;
}

/** The newest report, so a re-run calibration written beside an old one wins. File order breaks ties. */
function newest(reports: readonly CalibrationReport[]): CalibrationReport {
  return reports.reduce((best, r) => (createdTime(r) > createdTime(best) ? r : best));
}

/** createdAt as a time; a value that is not a date sorts first, so it never wins over a dated report. */
function createdTime(report: CalibrationReport): number {
  const t = Date.parse(report.createdAt);
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

/**
 * Gate decision for one rubric, in this order: a judge id that names a fixed model (see floatingModel), a report for
 * this exact rubric text (by SHA-256 of the normalised text), a report for this judge id (exact match), a live report of a real judge unless allow_recorded is set (the
 * newest report for the judge decides; recorded verdicts and mock judges need allow_recorded), rates that agree with
 * the report's own counts, both classes in the test split with at least MIN_PER_CLASS items each (whether or not
 * minimums are set), a judge better than chance, then the test-split TPR and TNR minimums. The minimums are compared
 * with the point estimates; messages about them give the test-split counts. A recorded report that passes carries
 * RECORDED_NOTE, and a mock judge's report MOCK_NOTE.
 */
export function checkCalibration(
  reports: readonly CalibrationReport[],
  req: CalibrationRequirement,
  rubric: { text: string; name?: string },
  judgeId: string,
): GateAnswer {
  const floating = floatingModel(judgeId);
  if (floating !== null) {
    return {
      ok: false,
      reason: `judge ${judgeId} names no fixed model (${floating}), so no calibration can cover it. Give the judge a versioned model name, calibrate with that judge and run with it`,
    };
  }
  const hash = rubricSha256(rubric.text);
  const sameText = reports.filter((r) => r.rubric.sha256 === hash);
  if (sameText.length === 0) {
    const sameName = rubric.name !== undefined && reports.some((r) => r.rubric.id === rubric.name);
    return { ok: false, reason: sameName ? "stale: the rubric text changed since calibration (re-run markscheme calibrate)" : "no calibration for this rubric" };
  }
  const sameJudge = sameText.filter((r) => r.judge.id === judgeId);
  if (sameJudge.length === 0) {
    return { ok: false, reason: `stale: calibrated with judge ${newest(sameText).judge.id}, but this run uses judge ${judgeId}` };
  }
  const report = newest(sameJudge);
  const counts = testCounts(report);
  const reason =
    untrustedSource(report, req) ??
    inconsistentRates(report) ??
    missingClass(counts) ??
    tooFewItems(counts, req) ??
    noBetterThanChance(report) ??
    belowMinimum("TPR", report.metrics.test.tpr, req.minTpr, counts) ??
    belowMinimum("TNR", report.metrics.test.tnr, req.minTnr, counts);
  if (reason !== null) return { ok: false, reason };
  const kind = recordedOrMock(report);
  if (kind === null) return { ok: true, report };
  return { ok: true, report, note: kind === "mock" ? MOCK_NOTE : RECORDED_NOTE };
}

/**
 * Reads a calibration.json file, or every .json file in a directory, resolved against baseDir. Never throws:
 * when a file is missing or invalid, every gated check reports that problem as an error, naming the file.
 */
export function loadCalibrationGate(req: CalibrationRequirement, baseDir: string): CalibrationGate {
  const loaded = loadReports(req, baseDir);
  if (!loaded.ok) {
    const failure: GateAnswer = { ok: false, reason: loaded.reason };
    return { check: () => failure };
  }
  return { check: (rubric, judgeId) => checkCalibration(loaded.reports, req, rubric, judgeId) };
}
