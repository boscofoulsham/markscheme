// Zod schema for calibration.json (markscheme.calibration/v1). Calibration files are untrusted input to the CI
// gate, so every field the gate or the prompt relies on is checked before use.

import { z } from "zod";
import type { CalibrationReport } from "../types.ts";

export const CALIBRATION_SCHEMA = "markscheme.calibration/v1";

const count = z.number().int().min(0);
const rate = z.number().min(0).max(1);

const metricsSchema = z.object({
  n: count,
  tp: count,
  fp: count,
  tn: count,
  fn: count,
  unknown: count,
  tpr: rate.nullable(),
  tnr: rate.nullable(),
  accuracy: rate.nullable(),
  kappa: z.number().min(-1).max(1).nullable(),
});

const fewShotSchema = z.object({
  id: z.string(),
  input: z.string().optional(),
  output: z.string(),
  label: z.enum(["pass", "fail"]),
  critique: z.string().optional(),
});

const splitSizes = z.object({ train: z.number(), dev: z.number(), test: z.number() });

export const calibrationReportSchema = z.object({
  schema: z.literal(CALIBRATION_SCHEMA),
  createdAt: z.string(),
  harnessVersion: z.string(),
  rubric: z.object({ id: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/), file: z.string().optional() }),
  judge: z.object({ id: z.string().min(1), source: z.enum(["live", "mock", "verdicts-file"]), verdictsFile: z.string().optional() }),
  labels: z.object({ file: z.string(), sha256: z.string(), labelled: count, unlabelled: count }),
  split: z.object({ seed: z.number().int(), fractions: splitSizes, counts: splitSizes }),
  fewShot: z.array(fewShotSchema),
  metrics: z.object({ dev: metricsSchema, test: metricsSchema }),
  correctedPassRate: z
    .object({
      observed: rate,
      corrected: rate,
      lo: rate,
      hi: rate,
      n: count,
      iterations: count,
      method: z.literal("rogan-gladen-bootstrap"),
    })
    .nullable(),
  warnings: z.array(z.string()),
});

/** Validates parsed JSON as a calibration report; the reason names the first problem and where it is. */
export function parseCalibrationReport(value: unknown): { ok: true; report: CalibrationReport } | { ok: false; reason: string } {
  const parsed = calibrationReportSchema.safeParse(value);
  if (parsed.success) return { ok: true, report: parsed.data as CalibrationReport };
  const issue = parsed.error.issues[0];
  const where = issue && issue.path.length > 0 ? ` at ${issue.path.join(".")}` : "";
  return { ok: false, reason: `not a ${CALIBRATION_SCHEMA} report (${issue?.message ?? "invalid"}${where})` };
}
