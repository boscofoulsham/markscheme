// Human-readable summary of a calibration report for the terminal.

import type { CalibrationReport, ClassifierMetrics } from "../types.ts";

function rate(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(2);
}

function pad(cells: readonly string[], widths: readonly number[]): string {
  return cells.map((cell, i) => (i === 0 ? cell.padEnd(widths[i] as number) : cell.padStart(widths[i] as number))).join("  ").trimEnd();
}

function metricsTable(metrics: CalibrationReport["metrics"]): string[] {
  const header = ["split", "n", "TPR", "TNR", "accuracy", "kappa", "TP", "FN", "FP", "TN", "unknown"];
  const row = (name: string, m: ClassifierMetrics): string[] => [
    name,
    String(m.n),
    rate(m.tpr),
    rate(m.tnr),
    rate(m.accuracy),
    rate(m.kappa),
    String(m.tp),
    String(m.fn),
    String(m.fp),
    String(m.tn),
    String(m.unknown),
  ];
  const rows = [header, row("dev", metrics.dev), row("test", metrics.test)];
  const widths = header.map((_, i) => Math.max(...rows.map((r) => (r[i] as string).length)));
  return rows.map((r) => pad(r, widths));
}

function correctedLine(report: CalibrationReport): string {
  const c = report.correctedPassRate;
  if (c === null) return `Corrected pass rate on ${report.labels.unlabelled} unlabelled items: not available (see warnings).`;
  return (
    `Corrected pass rate on ${c.n} unlabelled items: ${rate(c.corrected)} (95% interval ${rate(c.lo)} to ${rate(c.hi)}, ` +
    `${c.iterations} bootstrap resamples); the judge passed ${rate(c.observed)} of them.`
  );
}

/** How the report's verdicts were made, for its first line. */
function sourceText(judge: CalibrationReport["judge"]): string {
  if (judge.source === "live") return "live";
  if (judge.source === "mock") return "mock judge: answers from a fixture file, not a model";
  return `recorded in ${judge.verdictsFile ?? "a verdicts file"}`;
}

/** A compact summary: what was measured, the split, dev and test metrics, the corrected pass rate and the warnings. */
export function formatReport(report: CalibrationReport, outFile: string): string {
  const { split, judge, rubric, labels } = report;
  const source = sourceText(judge);
  const lines = [
    `Rubric ${rubric.id} (sha256 ${rubric.sha256.slice(0, 12)}), judge ${judge.id} (${source})`,
    `Labels: ${labels.labelled} labelled, ${labels.unlabelled} unlabelled. Split (seed ${split.seed}): train ${split.counts.train}, dev ${split.counts.dev}, test ${split.counts.test}.`,
    `Few-shot examples in the judge prompt: ${report.fewShot.length} of ${split.counts.train} train items (at most 8, balanced pass and fail).`,
    "",
    ...metricsTable(report.metrics),
    "",
    correctedLine(report),
  ];
  if (report.warnings.length > 0) lines.push("", "Warnings:", ...report.warnings.map((w) => `- ${w}`));
  lines.push("", `Wrote ${outFile}`);
  return `${lines.join("\n")}\n`;
}
