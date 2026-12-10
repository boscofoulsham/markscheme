// The calibration gate checks that a report's rates agree with its own counts, and refuses a chance-level judge
// even when the suite sets no minimums.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { rubricSha256 } from "../src/calibrate/gate.ts";
import { loadCalibrationGate } from "../src/assertions/rubric.ts";

const RUBRIC = "Is accurate.";
const JUDGE = "anthropic:claude-haiku-5-5";

function gateFor(test: Record<string, number | null>) {
  const metrics = { n: 40, tp: 18, fp: 2, tn: 18, fn: 2, unknown: 0, tpr: 0.9, tnr: 0.9, accuracy: 0.9, kappa: 0.8, ...test };
  const dir = mkdtempSync(join(tmpdir(), "ms-gate-"));
  writeFileSync(
    join(dir, "c.json"),
    JSON.stringify({
      schema: "markscheme.calibration/v1",
      createdAt: "2026-12-09T12:00:00.000Z",
      harnessVersion: "2.0.0",
      rubric: { id: "accuracy", sha256: rubricSha256(RUBRIC), file: "accuracy.md" },
      judge: { id: JUDGE, source: "live" },
      labels: { file: "labels.jsonl", sha256: "c".repeat(64), labelled: 100, unlabelled: 0 },
      split: { seed: 1, fractions: { train: 0.2, dev: 0.4, test: 0.4 }, counts: { train: 20, dev: 40, test: 40 } },
      fewShot: [],
      metrics: { dev: metrics, test: metrics },
      correctedPassRate: null,
      warnings: [],
    }),
  );
  return loadCalibrationGate({ path: "c.json" }, dir);
}

describe("gate consistency and chance-level judges", () => {
  it("accepts a consistent report", () => {
    expect(gateFor({}).check({ text: RUBRIC }, JUDGE).ok).toBe(true);
  });

  it("refuses a TPR that its counts do not give", () => {
    const answer = gateFor({ tp: 0, fn: 20, tpr: 0.9 }).check({ text: RUBRIC }, JUDGE);
    expect(!answer.ok && answer.reason).toMatch(/does not agree with itself: its test TPR is 0.9 but its counts give 0.000/);
  });

  it("refuses a chance-level judge with no minimums set", () => {
    const answer = gateFor({ tp: 0, fn: 20, tpr: 0, tn: 20, fp: 0, tnr: 1 }).check({ text: RUBRIC }, JUDGE);
    expect(!answer.ok && answer.reason).toMatch(/no better than chance/);
  });
});

describe("compare refuses out-of-range scores and warns about removed cases", () => {
  it("rejects a check score above 1", async () => {
    const { loadRun } = await import("../src/compare/load.ts");
    const dir = mkdtempSync(join(tmpdir(), "ms-cmp-"));
    const run = {
      schema: "markscheme.run/v1",
      suite: "s",
      judge: { id: null },
      summary: { overall: 1, judgeSkipped: 0 },
      cases: [{ caseId: "a", checks: [{ status: "pass", score: 5, weight: 1 }] }],
    };
    writeFileSync(join(dir, "r.json"), JSON.stringify(run));
    expect(() => loadRun(join(dir, "r.json"), "baseline")).toThrow();
  });
});
