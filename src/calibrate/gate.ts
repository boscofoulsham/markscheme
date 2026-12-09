// The CI calibration gate: decides whether a judged llm-rubric check may run, from calibration.json files.
// Re-exported by src/assertions/rubric.ts, where the runner and the llm-rubric assertion pick it up.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CalibrationGate } from "../assertions/rubric.ts";
import type { CalibrationReport, CalibrationRequirement } from "../types.ts";
import { MIN_PER_CLASS } from "./report.ts";
import { parseCalibrationReport } from "./schema.ts";

/** Largest calibration file the gate reads. Real reports are a few kilobytes. */
const MAX_CALIBRATION_BYTES = 5 * 1024 * 1024;

type GateAnswer = ReturnType<CalibrationGate["check"]>;
type Loaded = { ok: true; reports: CalibrationReport[] } | { ok: false; reason: string };

/** Rubric text as it is hashed and sent to the judge: surrounding whitespace removed. */
export function normaliseRubric(text: string): string {
  return text.trim();
}

/** SHA-256 (hex) of the trimmed rubric text. calibrate records it and the gate matches on it. */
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

/**
 * Null when the test TPR and TNR agree with the confusion counts in the same file, else the reason. A missing rate is
 * left to the minimum checks, which refuse it whenever a minimum is set.
 */
function inconsistentRates(report: CalibrationReport): string | null {
  const t = report.metrics.test;
  const expected = { TPR: t.tp + t.fn > 0 ? t.tp / (t.tp + t.fn) : null, TNR: t.tn + t.fp > 0 ? t.tn / (t.tn + t.fp) : null };
  const stored = { TPR: t.tpr, TNR: t.tnr };
  for (const name of ["TPR", "TNR"] as const) {
    const a = expected[name];
    const b = stored[name];
    if (a !== null && b !== null && Math.abs(a - b) > 1e-9) {
      return `the calibration file does not agree with itself: its test ${name} is ${b} but its counts give ${a.toFixed(3)} (re-run markscheme calibrate)`;
    }
  }
  return null;
}

/**
 * Null unless the judge did no better than chance on the test split (TPR + TNR at most 1, so kappa at most 0). Such
 * a judge is refused even when the suite sets no minimums: its verdicts carry no information.
 */
function noBetterThanChance(report: CalibrationReport): string | null {
  const { tpr, tnr } = report.metrics.test;
  if (tpr === null || tnr === null || tpr + tnr > 1) return null;
  return `the judge does no better than chance on the test split (TPR ${tpr.toFixed(2)} + TNR ${tnr.toFixed(2)} is not above 1)`;
}

function countsText(counts: TestCounts): string {
  return `test split: ${counts.passes} passes, ${counts.fails} fails`;
}

/**
 * Null when each class that has a minimum has at least MIN_PER_CLASS test items, else the reason. A rate measured on a
 * handful of items says little (TPR 1.00 on 3 items is consistent with a true TPR well under 0.8), so the gate refuses
 * to compare it with a minimum.
 */
function tooFewItems(counts: TestCounts, req: CalibrationRequirement): string | null {
  const needs: string[] = [];
  if (req.minTpr !== undefined && counts.passes < MIN_PER_CLASS) needs.push(`${MIN_PER_CLASS} human passes to check the TPR minimum`);
  if (req.minTnr !== undefined && counts.fails < MIN_PER_CLASS) needs.push(`${MIN_PER_CLASS} human fails to check the TNR minimum`);
  if (needs.length === 0) return null;
  return `too few test items to trust: ${counts.passes} passes, ${counts.fails} fails in the test split (needs at least ${needs.join(" and ")})`;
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

/**
 * Null when the gate may trust where the report's verdicts came from, else the reason. A report made from a verdicts
 * file (calibrate --verdicts) only claims its judge id: anyone can write such a file with the labels copied into it.
 * So it counts only when the suite sets require_calibration.allow_recorded.
 */
function untrustedSource(report: CalibrationReport, req: CalibrationRequirement): string | null {
  if (report.judge.source !== "verdicts-file" || req.allowRecorded === true) return null;
  return (
    `untrusted calibration: it was made from recorded verdicts, not by running judge ${report.judge.id}, so the gate does not trust it. ` +
    "Re-run markscheme calibrate with --judge, or set judge.require_calibration.allow_recorded: true to trust recorded verdicts"
  );
}

/** The newest report, so a re-run calibration written beside an old one wins. File order breaks ties. */
function newest(reports: readonly CalibrationReport[]): CalibrationReport {
  return reports.reduce((best, r) => (r.createdAt > best.createdAt ? r : best));
}

/**
 * Gate decision for one rubric, in this order: a report for this exact rubric text (by SHA-256 of the trimmed
 * text), a report for this judge id (exact match), a live report unless allow_recorded is set (the newest report
 * for the judge decides), enough test items for each minimum that is set (at least MIN_PER_CLASS human passes for
 * min_tpr and human fails for min_tnr), then the test-split TPR and TNR minimums. The minimums are compared with the
 * point estimates; messages about them give the test-split counts. A recorded report that passes carries RECORDED_NOTE.
 */
export function checkCalibration(
  reports: readonly CalibrationReport[],
  req: CalibrationRequirement,
  rubric: { text: string; name?: string },
  judgeId: string,
): GateAnswer {
  const hash = rubricSha256(rubric.text);
  const sameText = reports.filter((r) => r.rubric.sha256 === hash);
  if (sameText.length === 0) {
    const sameName = rubric.name !== undefined && reports.some((r) => r.rubric.id === rubric.name);
    return { ok: false, reason: sameName ? "stale: the rubric text changed since calibration (re-run markscheme calibrate)" : "no calibration for this rubric" };
  }
  const sameJudge = sameText.filter((r) => r.judge.id === judgeId);
  if (sameJudge.length === 0) {
    return { ok: false, reason: `stale: calibrated with judge ${newest(sameText).judge.id}, running ${judgeId}` };
  }
  const report = newest(sameJudge);
  const counts = testCounts(report);
  const reason =
    untrustedSource(report, req) ??
    inconsistentRates(report) ??
    noBetterThanChance(report) ??
    tooFewItems(counts, req) ??
    belowMinimum("TPR", report.metrics.test.tpr, req.minTpr, counts) ??
    belowMinimum("TNR", report.metrics.test.tnr, req.minTnr, counts);
  if (reason !== null) return { ok: false, reason };
  return report.judge.source === "verdicts-file" ? { ok: true, report, note: RECORDED_NOTE } : { ok: true, report };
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
