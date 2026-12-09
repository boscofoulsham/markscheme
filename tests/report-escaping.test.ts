import { describe, expect, it } from "vitest";
import { renderHtmlReport } from "../src/report/index.ts";
import { costEstimate, num } from "../src/report/format.ts";
import type { CalibrationReport, RunResult } from "../src/types.ts";
import { baseRun, check } from "./report-helpers.ts";

const XSS = "<script>alert(1)</script>";
/** A crafted results file can put text anywhere a number belongs; the types cannot stop that at run time. */
const bad = XSS as unknown as number;

function craftedRun(): RunResult {
  const usage = { llmCalls: bad, toolCalls: bad, inputTokens: bad, outputTokens: bad, costUsd: bad, costIsEstimate: true as const, latencyMs: bad };
  const reliability = { n: bad, passes: bad, passRate: bad, wilson: { lo: bad, hi: bad }, k: bad, passAtK: bad, passHatK: bad, meanScore: bad, scoreVariance: bad, skippedAttempts: bad };
  const attempt = { attempt: bad, output: "x", exitCode: bad, durationMs: bad, score: bad, passed: true };
  const run = baseRun({
    summary: { deterministic: bad, judged: bad, overall: bad, counts: { pass: bad, fail: bad, skipped: bad, error: bad }, judgeSkipped: bad },
    cases: [
      {
        caseId: "a",
        output: "x",
        exitCode: bad,
        durationMs: bad,
        checks: [check({ status: XSS as unknown as "pass", score: bad, weight: bad, location: { file: "f", line: bad, column: bad } })],
        attempts: [attempt],
        reliability,
        usage,
      },
    ],
    reliability: {
      k: bad,
      cases: bad,
      passAtK: bad,
      passHatK: bad,
      passRate: bad,
      wilson: { lo: bad, hi: bad },
      meanScore: bad,
      scoreVariance: bad,
      usage,
      perAttempt: { costUsd: bad, latencyMs: bad, inputTokens: bad, outputTokens: bad },
    },
    retrieval: { checks: bad, errored: bad, k: bad, recall_at_k: bad, mrr: bad, ndcg_at_k: bad },
  });
  Object.assign(run.reliability as object, { passRateInterval: { lo: bad, hi: bad, method: "case-bootstrap" }, skippedAttempts: bad });
  return run;
}

function craftedCalibration(): CalibrationReport {
  const metrics = { n: bad, tp: bad, fp: bad, tn: bad, fn: bad, unknown: bad, tpr: bad, tnr: bad, accuracy: bad, kappa: bad };
  return {
    schema: "markscheme.calibration/v1",
    createdAt: "2026-12-09T09:00:00.000Z",
    harnessVersion: "0.1.0",
    rubric: { id: "r", sha256: "abc" },
    judge: { id: "j", source: "live" },
    labels: { file: "l", sha256: "x", labelled: bad, unlabelled: bad },
    split: { seed: bad, fractions: { train: bad, dev: bad, test: bad }, counts: { train: bad, dev: bad, test: bad } },
    fewShot: [],
    metrics: { dev: metrics, test: metrics },
    correctedPassRate: { observed: bad, corrected: bad, lo: bad, hi: bad, n: bad, iterations: bad, method: "rogan-gladen-bootstrap" },
    warnings: [],
  };
}

describe("report escaping of numeric fields", () => {
  it("never writes raw markup from a numeric field of a crafted results file", () => {
    const html = renderHtmlReport(craftedRun(), { calibrations: [craftedCalibration()] });
    expect(html).not.toContain("<script");
    expect(html).toContain("Exit code n/a");
    expect(html).toContain('<span class="status">UNKNOWN</span>');
  });
  it("num prints finite numbers and n/a for anything else", () => {
    expect(num(5)).toBe("5");
    expect(num(-2.5)).toBe("-2.5");
    expect(num(XSS)).toBe("n/a");
    expect(num(Number.NaN)).toBe("n/a");
    expect(num(Infinity)).toBe("n/a");
    expect(num(null)).toBe("n/a");
    expect(num("7")).toBe("n/a");
  });
  it("costEstimate prints n/a for a cost that is not a number", () => {
    expect(costEstimate(bad)).toBe("n/a");
    expect(costEstimate(null)).toBe("not priced");
    expect(costEstimate(0.01234)).toBe("$0.0123 (estimate)");
  });
});
