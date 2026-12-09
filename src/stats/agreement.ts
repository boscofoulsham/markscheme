// Judge-versus-human agreement and the bias-corrected pass rate.

import type { Rng } from "./rng.ts";
import { percentileInterval } from "./descriptive.ts";
import { bootstrapSettings, randomIndex, requireProbability } from "./validate.ts";

export interface Confusion {
  tp: number;
  fp: number;
  tn: number;
  fn: number;
}

export interface LabelledPair {
  truth: boolean;
  pred: boolean;
}

/**
 * truth = human says pass; pred = judge says pass. The positive class is "pass":
 * tp = both pass, fn = human pass and judge fail, fp = human fail and judge pass, tn = both fail.
 */
export function confusion(pairs: ReadonlyArray<LabelledPair>): Confusion {
  const counts: Confusion = { tp: 0, fp: 0, tn: 0, fn: 0 };
  for (const { truth, pred } of pairs) {
    if (truth) counts[pred ? "tp" : "fn"]++;
    else counts[pred ? "fp" : "tn"]++;
  }
  return counts;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

/**
 * TPR, TNR, accuracy and Cohen's kappa; each null when undefined (zero denominator).
 * TPR = tp / (tp + fn), TNR = tn / (tn + fp), accuracy = (tp + tn) / total.
 */
export function classify(c: Confusion): { tpr: number | null; tnr: number | null; accuracy: number | null; kappa: number | null } {
  return {
    tpr: ratio(c.tp, c.tp + c.fn),
    tnr: ratio(c.tn, c.tn + c.fp),
    accuracy: ratio(c.tp + c.tn, c.tp + c.fp + c.tn + c.fn),
    kappa: cohensKappa(c),
  };
}

/**
 * Cohen's kappa for a 2x2 table: (po - pe) / (1 - pe), with po the observed agreement and pe the agreement
 * expected by chance from the two raters' marginal pass rates. Null when expected agreement is 1 (which happens
 * when both raters gave every item the same single label, so observed agreement is 1 too and kappa is 0 / 0:
 * the table says nothing about agreement beyond chance). Also null for an empty table.
 */
export function cohensKappa(c: Confusion): number | null {
  const total = c.tp + c.fp + c.tn + c.fn;
  if (total === 0) return null;
  const observed = (c.tp + c.tn) / total;
  const humanPass = (c.tp + c.fn) / total;
  const judgePass = (c.tp + c.fp) / total;
  const expected = humanPass * judgePass + (1 - humanPass) * (1 - judgePass);
  if (expected >= 1) return null;
  // Rounding in observed - expected can leave about 1e-16 where the true value is 0 (a judge that always says fail).
  const above = Math.abs(observed - expected) < 1e-12 ? 0 : observed - expected;
  return above / (1 - expected);
}

/**
 * Rogan-Gladen corrected prevalence (p_obs + tnr - 1) / (tpr + tnr - 1), clipped to [0, 1]. Null when tpr + tnr <= 1
 * (the judge is no better than chance, so the correction is undefined). All three inputs must be in [0, 1];
 * a RangeError is thrown otherwise.
 */
export function roganGladen(observed: number, tpr: number, tnr: number): number | null {
  requireProbability("observed", observed);
  requireProbability("tpr", tpr);
  requireProbability("tnr", tnr);
  const informedness = tpr + tnr - 1;
  if (informedness <= 0) return null;
  return Math.min(1, Math.max(0, (observed + tnr - 1) / informedness));
}

function passShare(preds: readonly boolean[]): number {
  let passes = 0;
  for (const pred of preds) if (pred) passes++;
  return passes / preds.length;
}

/** Rogan-Gladen from labelled pairs and an observed pass rate; null when TPR or TNR is undefined or tpr + tnr <= 1. */
function correctFromPairs(pairs: ReadonlyArray<LabelledPair>, observed: number): number | null {
  const { tpr, tnr } = classify(confusion(pairs));
  if (tpr === null || tnr === null) return null;
  return roganGladen(observed, tpr, tnr);
}

function resample<T>(items: readonly T[], rng: Rng): T[] {
  return Array.from({ length: items.length }, () => items[randomIndex(rng, items.length)] as T);
}

/** Resamples human passes and human fails separately, so each resample keeps the split's count of each. */
function resampleWithinLabel(passes: readonly LabelledPair[], fails: readonly LabelledPair[], rng: Rng): LabelledPair[] {
  return [...resample(passes, rng), ...resample(fails, rng)];
}

/**
 * Bias-corrected pass rate with a percentile bootstrap interval: each iteration resamples the labelled
 * test pairs (for TPR and TNR) and the unlabelled judge verdicts (for p_obs) with replacement, then
 * applies Rogan-Gladen. Iterations where the correction is undefined are dropped (and counted).
 *
 * The test pairs are resampled within each human label (stratified), matching the stratified split: every
 * resample has as many human passes and human fails as testPairs. A TPR or TNR of exactly 0 or 1 is then the
 * same in every resample, so the interval leaves out the uncertainty in that rate; callers should say so.
 *
 * - observed is the judge pass share on unlabelledPreds, which must not be empty (RangeError otherwise).
 * - corrected applies Rogan-Gladen with TPR and TNR from all of testPairs. When it is undefined (no human
 *   passes, no human fails, or tpr + tnr <= 1), corrected, lo and hi are null, no bootstrap is run and
 *   iterations is 0.
 * - Otherwise iterations is the number requested (default 2000) and dropped counts those whose resample had
 *   tpr + tnr <= 1. lo and hi are the alpha / 2 and 1 - alpha / 2
 *   quantiles (default alpha 0.05) of the kept estimates, or null if every iteration was dropped.
 * - rng defaults to seededRng(1), so results are reproducible.
 *
 * judgy (Shankar and Husain) holds p_obs fixed and resamples only the labelled set. Resampling the unlabelled
 * verdicts as well, so the interval also reflects sampling error in p_obs, is our documented extension.
 */
export function correctedPassRate(opts: {
  testPairs: ReadonlyArray<LabelledPair>;
  unlabelledPreds: readonly boolean[];
  iterations?: number;
  alpha?: number;
  rng?: Rng;
}): { observed: number; corrected: number | null; lo: number | null; hi: number | null; iterations: number; dropped: number } {
  const { iterations, alpha, rng } = bootstrapSettings(opts, 2000);
  const { testPairs, unlabelledPreds } = opts;
  if (unlabelledPreds.length === 0) throw new RangeError("unlabelledPreds must contain at least one verdict");
  const observed = passShare(unlabelledPreds);
  const corrected = correctFromPairs(testPairs, observed);
  if (corrected === null) return { observed, corrected: null, lo: null, hi: null, iterations: 0, dropped: 0 };

  const passes = testPairs.filter((pair) => pair.truth);
  const fails = testPairs.filter((pair) => !pair.truth);
  const estimates: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const pairs = resampleWithinLabel(passes, fails, rng);
    const estimate = correctFromPairs(pairs, passShare(resample(unlabelledPreds, rng)));
    if (estimate !== null) estimates.push(estimate);
  }
  const dropped = iterations - estimates.length;
  if (estimates.length === 0) return { observed, corrected, lo: null, hi: null, iterations, dropped };
  return { observed, corrected, ...percentileInterval(estimates, alpha), iterations, dropped };
}
