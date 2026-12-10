// The calibration gate needs both classes in the test split, with at least 10 items each, even when the suite sets
// no minimums. Without that, a judge that always says pass, calibrated on labels that are all "pass", looked perfect
// (TPR 1, TNR undefined) and the chance check could not see it.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkCalibration, rubricSha256 } from "../src/calibrate/gate.ts";
import { main } from "../src/cli.ts";
import type { CalibrationReport, CalibrationRequirement, CheckResult, ClassifierMetrics, RunResult } from "../src/types.ts";

const RUBRIC = "The answer is correct.";
const JUDGE = "anthropic:claude-haiku-5-5";
const RELABEL = "Label at least 10 items of each class for the test split and re-run markscheme calibrate";

function report(test: Pick<ClassifierMetrics, "tp" | "fn" | "tn" | "fp">, source: "live" | "verdicts-file" = "live"): CalibrationReport {
  const n = test.tp + test.fn + test.tn + test.fp;
  const rate = (a: number, b: number) => (a + b === 0 ? null : a / (a + b));
  const metrics: ClassifierMetrics = { n, ...test, unknown: 0, tpr: rate(test.tp, test.fn), tnr: rate(test.tn, test.fp), accuracy: n === 0 ? null : (test.tp + test.tn) / n, kappa: null };
  return {
    schema: "markscheme.calibration/v1",
    createdAt: "2026-12-09T12:00:00.000Z",
    harnessVersion: "2.1.1",
    rubric: { id: "accuracy", sha256: rubricSha256(RUBRIC) },
    judge: source === "live" ? { id: JUDGE, source } : { id: JUDGE, source, verdictsFile: "verdicts.jsonl" },
    labels: { file: "labels.jsonl", sha256: "c".repeat(64), labelled: n, unlabelled: 0 },
    split: { seed: 1, fractions: { train: 0.2, dev: 0.4, test: 0.4 }, counts: { train: 0, dev: 0, test: n } },
    fewShot: [],
    metrics: { dev: metrics, test: metrics },
    correctedPassRate: null,
    warnings: [],
  };
}

const check = (r: CalibrationReport, req: Omit<CalibrationRequirement, "path"> = {}) => checkCalibration([r], { path: "c.json", ...req }, { text: RUBRIC }, JUDGE);

describe("calibration gate: both classes in the test split", () => {
  it("refuses the reviewer's case: an always-pass judge on 16 all-pass test items, recorded, no minimums", () => {
    const allPass = report({ tp: 16, fn: 0, tn: 0, fp: 0 }, "verdicts-file");
    expect(check(allPass, { allowRecorded: true })).toEqual({
      ok: false,
      reason: `the test split has no human fails (16 passes, 0 fails), so TNR cannot be measured and a judge that passes everything looks perfect. ${RELABEL}`,
    });
  });

  it("refuses a test split with no human passes, and an empty one", () => {
    expect(check(report({ tp: 0, fn: 0, tn: 16, fp: 0 }))).toEqual({
      ok: false,
      reason: `the test split has no human passes (0 passes, 16 fails), so TPR cannot be measured and a judge that fails everything looks perfect. ${RELABEL}`,
    });
    expect(check(report({ tp: 0, fn: 0, tn: 0, fp: 0 }))).toEqual({ ok: false, reason: `the test split has no labelled items (0 passes, 0 fails). ${RELABEL}` });
  });

  it("refuses a one-class split with minimums set too, before comparing the one rate it has", () => {
    const answer = check(report({ tp: 30, fn: 0, tn: 0, fp: 0 }), { minTpr: 0.8 });
    expect(!answer.ok && answer.reason).toMatch(/^the test split has no human fails \(30 passes, 0 fails\)/);
  });

  it("refuses fewer than 10 items of a class with no minimums, naming both short classes", () => {
    expect(check(report({ tp: 9, fn: 0, tn: 2, fp: 0 }))).toEqual({
      ok: false,
      reason: "too few test items to trust: 9 passes, 2 fails in the test split (needs at least 10 human passes to measure TPR and 10 human fails to measure TNR)",
    });
  });

  it("accepts 10 of each with no minimums, and still refuses a chance-level judge with enough items", () => {
    expect(check(report({ tp: 10, fn: 0, tn: 10, fp: 0 }))).toMatchObject({ ok: true });
    expect(check(report({ tp: 10, fn: 0, tn: 0, fp: 10 }))).toEqual({
      ok: false,
      reason: "the judge does no better than chance on the test split (TPR 1.00 + TNR 0.00 is not above 1)",
    });
  });

  it("refuses a report that leaves a rate out while its counts give one, so it cannot dodge the chance check", () => {
    const hidden = report({ tp: 10, fn: 0, tn: 0, fp: 10 });
    hidden.metrics.test = { ...hidden.metrics.test, tnr: null };
    expect(check(hidden)).toEqual({
      ok: false,
      reason: "the calibration file does not agree with itself: its test TNR is missing but its counts give 0.000 (re-run markscheme calibrate)",
    });
  });

  it("refuses counts that do not add up to n, and more unknown verdicts than items", () => {
    const short = report({ tp: 10, fn: 0, tn: 10, fp: 0 });
    short.metrics.test = { ...short.metrics.test, n: 25 };
    expect(check(short).ok).toBe(false);
    expect((check(short) as { reason: string }).reason).toMatch(/add up to 20, not n 25/);
    const unknowns = report({ tp: 10, fn: 0, tn: 10, fp: 0 });
    unknowns.metrics.test = { ...unknowns.metrics.test, unknown: 21 };
    expect((check(unknowns) as { reason: string }).reason).toMatch(/21 unknown verdicts on 20 test items/);
  });
});

describe("reviewer repro end to end: calibrate on all-pass labels, then run the gated suite", () => {
  it("the gate refuses the calibration and the judged check is an error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-gate-one-class-"));
    const ids = Array.from({ length: 40 }, (_, i) => `item-${String(i + 1).padStart(2, "0")}`);
    const label = (id: string) => ({ schema: "markscheme.label/v1", id, input: `Question ${id}?`, output: `Answer ${id}.`, label: "pass", source: { kind: "manual" }, labeller: "test", ts: "2026-12-09T12:00:00.000Z" });
    writeFileSync(join(dir, "labels.jsonl"), `${ids.map((id) => JSON.stringify(label(id))).join("\n")}\n`);
    writeFileSync(join(dir, "verdicts.jsonl"), `${ids.map((id) => JSON.stringify({ id, verdict: "pass", judge: "mock" })).join("\n")}\n`);
    writeFileSync(join(dir, "rubric.md"), `${RUBRIC}\n`);
    const quiet = { stdout: () => {}, stderr: () => {}, env: {}, cwd: dir };
    const calibrate = ["calibrate", "--labels", "labels.jsonl", "--rubric", "rubric.md", "--verdicts", "verdicts.jsonl", "--iterations", "200", "--out", "calibration.json"];
    expect(await main(calibrate, quiet)).toBe(0);
    const cal = JSON.parse(readFileSync(join(dir, "calibration.json"), "utf8")) as CalibrationReport;
    expect([cal.metrics.test.tp, cal.metrics.test.fn, cal.metrics.test.tn, cal.metrics.test.fp, cal.metrics.test.tpr, cal.metrics.test.tnr]).toEqual([16, 0, 0, 0, 1, null]);

    writeFileSync(
      join(dir, "markscheme.yml"),
      "name: one-class\nthreshold: 0.5\njudge:\n  spec: mock\n  calibration: calibration.json\n  require_calibration: { allow_recorded: true }\n" +
        "cases:\n  - id: a\n    input: Question?\n    output: Answer.\n    assert:\n      - type: llm-rubric\n        rubric_file: rubric.md\n",
    );
    expect(await main(["run", "--out", "out"], quiet)).toBe(1);
    const results = JSON.parse(readFileSync(join(dir, "out/results.json"), "utf8")) as RunResult;
    const rubricCheck = results.cases[0]?.checks[0] as CheckResult;
    expect(rubricCheck.status).toBe("error");
    expect(rubricCheck.message).toBe(`rubric: the test split has no human fails (16 passes, 0 fails), so TNR cannot be measured and a judge that passes everything looks perfect. ${RELABEL}`);
  });
});
