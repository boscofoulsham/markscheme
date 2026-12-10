// Pure calibration logic: the split, the few-shot examples, the metrics, the corrected pass rate, the warnings
// and the calibration.json text. No file or network access here, so every number is easy to test by hand.

import { classify, confusion, correctedPassRate, seededRng, stratifiedSplit } from "../stats/index.ts";
import type { CalibrationReport, ClassifierMetrics, LabelRecord } from "../types.ts";
import type { FewShotExample, RubricVerdict } from "../assertions/rubric.ts";
import { CALIBRATION_SCHEMA } from "./schema.ts";

/** Few-shot examples are capped so the prompt stays small: at most this many, half pass and half fail when possible. */
export const MAX_FEW_SHOT = 8;
/** Fewer human passes or fails than this in the test split makes TPR or TNR unreliable. */
export const MIN_PER_CLASS = 10;
/** Test kappa below this is weak agreement (Landis and Koch call 0.21 to 0.40 "fair"). */
export const MIN_KAPPA = 0.4;
/** A perfect test score on fewer items than this gets a warning to check independence. */
export const SMALL_TEST_SAMPLE = 100;

export type Fractions = CalibrationReport["split"]["fractions"];
export type Verdicts = ReadonlyMap<string, RubricVerdict>;

/** A labelled item; the human label is pass or fail. */
export type LabelledItem = LabelRecord & { label: "pass" | "fail" };

export interface CalibrationPlan {
  train: LabelledItem[];
  dev: LabelledItem[];
  test: LabelledItem[];
  unlabelled: LabelRecord[];
  fewShot: FewShotExample[];
}

function isLabelled(record: LabelRecord): record is LabelledItem {
  return record.label !== null;
}

function toExample(item: Pick<LabelledItem, "id" | "input" | "output" | "label" | "critique">): FewShotExample {
  return {
    id: item.id,
    ...(item.input !== undefined ? { input: item.input } : {}),
    output: item.output,
    label: item.label,
    ...(item.critique !== undefined ? { critique: item.critique } : {}),
  };
}

/**
 * Chooses at most MAX_FEW_SHOT train items: half passes and half fails, topped up from the other label when one
 * runs short. Within a label the split's seeded order is kept, and the result alternates pass, fail, pass, ...
 * so neither label sits all at the end of the prompt.
 */
export function selectFewShot(train: readonly LabelledItem[]): FewShotExample[] {
  const passes = train.filter((item) => item.label === "pass");
  const fails = train.filter((item) => item.label === "fail");
  const half = MAX_FEW_SHOT / 2;
  const passCount = Math.min(passes.length, Math.max(half, MAX_FEW_SHOT - fails.length));
  const failCount = Math.min(fails.length, MAX_FEW_SHOT - passCount);
  const chosen: LabelledItem[] = [];
  for (let i = 0; i < Math.max(passCount, failCount); i++) {
    if (i < passCount) chosen.push(passes[i] as LabelledItem);
    if (i < failCount) chosen.push(fails[i] as LabelledItem);
  }
  return chosen.map(toExample);
}

/** Splits the labelled items (stratified by label, seeded) and picks the few-shot examples from train. */
export function planCalibration(records: readonly LabelRecord[], fractions: Fractions, seed: number): CalibrationPlan {
  const labelled = records.filter(isLabelled);
  const unlabelled = records.filter((record) => record.label === null);
  const { train, dev, test } = stratifiedSplit(labelled, (item) => item.label, fractions, seed);
  return { train, dev, test, unlabelled, fewShot: selectFewShot(train) };
}

/** Items the judge must grade: dev, test and unlabelled (train items are few-shot examples, never graded). */
export function itemsToJudge(plan: CalibrationPlan): LabelRecord[] {
  return [...plan.dev, ...plan.test, ...plan.unlabelled];
}

function verdictOf(verdicts: Verdicts, id: string): RubricVerdict {
  const verdict = verdicts.get(id);
  if (verdict === undefined) throw new Error(`no verdict for ${id}`);
  return verdict;
}

/** Metrics for one split. Pass is the positive class; an unknown verdict counts as a judge fail and is also counted. */
export function classifierMetrics(items: readonly LabelledItem[], verdicts: Verdicts): ClassifierMetrics {
  const pairs = items.map((item) => ({ truth: item.label === "pass", pred: verdictOf(verdicts, item.id) === "pass" }));
  const counts = confusion(pairs);
  const unknown = items.filter((item) => verdictOf(verdicts, item.id) === "unknown").length;
  return { n: items.length, ...counts, unknown, ...classify(counts) };
}

/** Why Rogan-Gladen is undefined for these test-split rates. */
function undefinedCorrection(rates: { tpr: number | null; tnr: number | null }): string {
  if (rates.tpr === null) return "the test split has no human passes, so TPR is undefined";
  if (rates.tnr === null) return "the test split has no human fails, so TNR is undefined";
  return `test TPR ${rates.tpr.toFixed(2)} plus TNR ${rates.tnr.toFixed(2)} is not above 1, so the judge's verdicts carry no information to correct with`;
}

type Corrected = NonNullable<CalibrationReport["correctedPassRate"]>;

/**
 * The bootstrap resamples test items within each human label, so a test TPR or TNR of exactly 0 or 1 is the same in
 * every resample and the interval leaves out its uncertainty. One warning per such rate.
 */
export function fixedRateWarnings(testPairs: ReadonlyArray<{ truth: boolean; pred: boolean }>): string[] {
  const warnings: string[] = [];
  for (const [name, truth, label] of [["TPR", true, "human passes"], ["TNR", false, "human fails"]] as const) {
    const group = testPairs.filter((p) => p.truth === truth);
    const agreed = group.filter((p) => p.pred === truth).length;
    if (group.length === 0 || (agreed !== 0 && agreed !== group.length)) continue;
    warnings.push(
      `test ${name} is ${(agreed / group.length).toFixed(2)} (${agreed} of ${group.length} ${label}), so it is the same in every bootstrap resample: the corrected pass rate interval leaves out the uncertainty in ${name} and is too narrow`,
    );
  }
  return warnings;
}

/**
 * Rogan-Gladen corrected pass rate on the unlabelled items, with TPR and TNR from the test split only and a seeded
 * percentile bootstrap (test items resampled within each human label). Null, with the reason in the warnings, when there is nothing to correct or the
 * correction is undefined.
 */
export function correctUnlabelled(
  plan: CalibrationPlan,
  verdicts: Verdicts,
  opts: { iterations: number; seed: number },
): { result: Corrected | null; warnings: string[] } {
  if (plan.unlabelled.length === 0) {
    return { result: null, warnings: ["there are no unlabelled items, so there is no corrected pass rate"] };
  }
  const testPairs = plan.test.map((item) => ({ truth: item.label === "pass", pred: verdictOf(verdicts, item.id) === "pass" }));
  const unlabelledPreds = plan.unlabelled.map((item) => verdictOf(verdicts, item.id) === "pass");
  const r = correctedPassRate({ testPairs, unlabelledPreds, iterations: opts.iterations, rng: seededRng(opts.seed) });
  if (r.corrected === null) return { result: null, warnings: [`corrected pass rate not computed: ${undefinedCorrection(classify(confusion(testPairs)))}`] };
  if (r.lo === null || r.hi === null) {
    return {
      result: null,
      warnings: [`corrected pass rate not reported: its point estimate is ${r.corrected.toFixed(2)}, but every bootstrap resample was undefined, so there is no interval`],
    };
  }
  const warnings = fixedRateWarnings(testPairs);
  if (r.dropped > 0) warnings.push(`${r.dropped} of ${r.iterations} bootstrap resamples had an undefined correction and were left out of the interval`);
  const result: Corrected = {
    observed: r.observed,
    corrected: r.corrected,
    lo: r.lo,
    hi: r.hi,
    n: unlabelledPreds.length,
    iterations: r.iterations,
    method: "rogan-gladen-bootstrap",
  };
  return { result, warnings };
}

function plural(n: number, word: string, words = `${word}s`): string {
  return `${n} ${n === 1 ? word : words}`;
}

/** Plain-language warnings about the test split (the split that gates CI) and the verdicts as a whole. */
export function metricWarnings(test: ClassifierMetrics, dev: ClassifierMetrics, unlabelledUnknown: number): string[] {
  const warnings: string[] = [];
  const humanPasses = test.tp + test.fn;
  const humanFails = test.tn + test.fp;
  if (humanPasses < MIN_PER_CLASS) warnings.push(`test split has only ${plural(humanPasses, "human pass", "human passes")}; TPR is unreliable`);
  if (humanFails < MIN_PER_CLASS) warnings.push(`test split has only ${plural(humanFails, "human fail")}; TNR is unreliable`);
  if (test.kappa !== null && test.kappa < MIN_KAPPA) {
    warnings.push(`test kappa is ${test.kappa.toFixed(2)}, below ${MIN_KAPPA.toFixed(2)}: agreement with the human labels is weak or no better than chance`);
  }
  if (test.kappa === null && test.n > 0) warnings.push("test kappa is undefined: the human labels and the judge verdicts are all the same single label");
  const unknown = dev.unknown + test.unknown + unlabelledUnknown;
  if (unknown > 0) {
    warnings.push(
      `the judge answered unknown on ${plural(unknown, "item")} (dev ${dev.unknown}, test ${test.unknown}, unlabelled ${unlabelledUnknown}); unknown counts as a judge fail`,
    );
  }
  if (test.tpr === 1 && test.tnr === 1 && test.n < SMALL_TEST_SAMPLE) {
    warnings.push(`TPR and TNR of 1.00 on ${plural(test.n, "test item")}: check the labels and the verdicts were produced independently`);
  }
  return warnings;
}

export interface ReportMeta {
  createdAt: string;
  harnessVersion: string;
  rubric: CalibrationReport["rubric"];
  judge: CalibrationReport["judge"];
  labels: { file: string; sha256: string };
  seed: number;
  fractions: Fractions;
  iterations: number;
}

/** Builds the report from the plan and a verdict for every dev, test and unlabelled item. */
export function buildReport(plan: CalibrationPlan, verdicts: Verdicts, meta: ReportMeta): CalibrationReport {
  const dev = classifierMetrics(plan.dev, verdicts);
  const test = classifierMetrics(plan.test, verdicts);
  const unlabelledUnknown = plan.unlabelled.filter((item) => verdictOf(verdicts, item.id) === "unknown").length;
  const corrected = correctUnlabelled(plan, verdicts, { iterations: meta.iterations, seed: meta.seed });
  const warnings = [...metricWarnings(test, dev, unlabelledUnknown), ...corrected.warnings];
  if (meta.judge.source === "verdicts-file") {
    warnings.push("verdicts came from a file, so this report cannot show they were made with the few-shot prompt that CI sends");
  }
  if (meta.judge.source === "mock") {
    warnings.push("the judge is a mock: its verdicts come from a fixture file, not a model, so this report measures the fixture, and the CI gate refuses it unless allow_recorded is set");
  }
  return {
    schema: CALIBRATION_SCHEMA,
    createdAt: meta.createdAt,
    harnessVersion: meta.harnessVersion,
    rubric: meta.rubric,
    judge: meta.judge,
    labels: { file: meta.labels.file, sha256: meta.labels.sha256, labelled: plan.train.length + plan.dev.length + plan.test.length, unlabelled: plan.unlabelled.length },
    split: {
      seed: meta.seed,
      fractions: { train: meta.fractions.train, dev: meta.fractions.dev, test: meta.fractions.test },
      counts: { train: plan.train.length, dev: plan.dev.length, test: plan.test.length },
    },
    fewShot: plan.fewShot,
    metrics: { dev, test },
    correctedPassRate: corrected.result,
    warnings,
  };
}

/**
 * calibration.json text: keys in the documented order (the order of CalibrationReport), 2-space indent and a
 * trailing newline, so the same inputs always give the same bytes.
 */
export function serialiseReport(report: CalibrationReport): string {
  const ordered: CalibrationReport = {
    schema: report.schema,
    createdAt: report.createdAt,
    harnessVersion: report.harnessVersion,
    rubric: { id: report.rubric.id, sha256: report.rubric.sha256, ...(report.rubric.file !== undefined ? { file: report.rubric.file } : {}) },
    judge: { id: report.judge.id, source: report.judge.source, ...(report.judge.verdictsFile !== undefined ? { verdictsFile: report.judge.verdictsFile } : {}) },
    labels: { file: report.labels.file, sha256: report.labels.sha256, labelled: report.labels.labelled, unlabelled: report.labels.unlabelled },
    split: {
      seed: report.split.seed,
      fractions: { train: report.split.fractions.train, dev: report.split.fractions.dev, test: report.split.fractions.test },
      counts: { train: report.split.counts.train, dev: report.split.counts.dev, test: report.split.counts.test },
    },
    fewShot: report.fewShot.map(toExample),
    metrics: { dev: orderedMetrics(report.metrics.dev), test: orderedMetrics(report.metrics.test) },
    correctedPassRate: report.correctedPassRate === null ? null : orderedCorrected(report.correctedPassRate),
    warnings: [...report.warnings],
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

function orderedMetrics(m: ClassifierMetrics): ClassifierMetrics {
  return { n: m.n, tp: m.tp, fp: m.fp, tn: m.tn, fn: m.fn, unknown: m.unknown, tpr: m.tpr, tnr: m.tnr, accuracy: m.accuracy, kappa: m.kappa };
}

function orderedCorrected(c: Corrected): Corrected {
  return { observed: c.observed, corrected: c.corrected, lo: c.lo, hi: c.hi, n: c.n, iterations: c.iterations, method: c.method };
}
