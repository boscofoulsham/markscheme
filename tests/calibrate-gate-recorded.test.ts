// The calibration gate and recorded verdicts: a calibration made from a verdicts file only claims its judge id, so the
// gate refuses it unless the suite sets judge.require_calibration.allow_recorded, and then says so on every check.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AssertionContext } from "../src/assertions.ts";
import { judgeRubric, rubricSha256, type CalibrationGate } from "../src/assertions/rubric.ts";
import { checkCalibration, loadCalibrationGate, RECORDED_NOTE } from "../src/calibrate/gate.ts";
import { main } from "../src/cli.ts";
import { parseSuite } from "../src/config.ts";
import { createMockJudge } from "../src/judge/index.ts";
import type { CalibrationReport, CalibrationRequirement, CheckResult, RunResult } from "../src/types.ts";

const RUBRIC = "The answer is correct.";
const JUDGE = "anthropic:claude-haiku-5-5";

function report(judge: CalibrationReport["judge"], createdAt = "2026-12-09T12:00:00.000Z", tpr = 0.9): CalibrationReport {
  const metrics = { n: 40, tp: Math.round(tpr * 20), fp: 2, tn: 18, fn: 20 - Math.round(tpr * 20), unknown: 0, tpr, tnr: 0.9, accuracy: 0.9, kappa: 0.8 };
  return {
    schema: "markscheme.calibration/v1",
    createdAt,
    harnessVersion: "2.0.0",
    rubric: { id: "accuracy", sha256: rubricSha256(RUBRIC) },
    judge,
    labels: { file: "labels.jsonl", sha256: "c".repeat(64), labelled: 100, unlabelled: 0 },
    split: { seed: 1, fractions: { train: 0.2, dev: 0.4, test: 0.4 }, counts: { train: 20, dev: 40, test: 40 } },
    fewShot: [],
    metrics: { dev: metrics, test: metrics },
    correctedPassRate: null,
    warnings: [],
  };
}

const LIVE = report({ id: JUDGE, source: "live" });
const RECORDED = report({ id: JUDGE, source: "verdicts-file", verdictsFile: "verdicts.jsonl" });
const MINIMUMS: CalibrationRequirement = { path: "calibration.json", minTpr: 0.8, minTnr: 0.8 };
const UNTRUSTED =
  `untrusted calibration: it was made from recorded verdicts, not by running judge ${JUDGE}, so the gate does not trust it. ` +
  "Re-run markscheme calibrate with --judge, or set judge.require_calibration.allow_recorded: true to trust recorded verdicts";

describe("checkCalibration and recorded verdicts", () => {
  it("refuses a recorded calibration by default, with or without minimums", () => {
    expect(checkCalibration([RECORDED], MINIMUMS, { text: RUBRIC }, JUDGE)).toEqual({ ok: false, reason: UNTRUSTED });
    expect(checkCalibration([RECORDED], { path: "c.json" }, { text: RUBRIC }, JUDGE)).toEqual({ ok: false, reason: UNTRUSTED });
  });

  it("with allow_recorded, accepts it and adds the note", () => {
    expect(checkCalibration([RECORDED], { ...MINIMUMS, allowRecorded: true }, { text: RUBRIC }, JUDGE)).toEqual({ ok: true, report: RECORDED, note: RECORDED_NOTE });
    expect(RECORDED_NOTE).toBe("calibration from recorded verdicts, trusted as given");
  });

  it("accepts a live calibration as before, with no note, whether or not allow_recorded is set", () => {
    expect(checkCalibration([LIVE], MINIMUMS, { text: RUBRIC }, JUDGE)).toEqual({ ok: true, report: LIVE });
    expect(checkCalibration([LIVE], { ...MINIMUMS, allowRecorded: true }, { text: RUBRIC }, JUDGE)).toEqual({ ok: true, report: LIVE });
  });

  it("still applies the minimums to an allowed recorded calibration", () => {
    const weak = report({ id: JUDGE, source: "verdicts-file" }, undefined, 0.5);
    const answer = checkCalibration([weak], { ...MINIMUMS, allowRecorded: true }, { text: RUBRIC }, JUDGE);
    expect(answer).toEqual({ ok: false, reason: "calibration below threshold: test TPR 0.50 is under 0.80 (test split: 20 passes, 20 fails)" });
  });

  it("reports a judge mismatch as stale before the source, so the message names the real problem first", () => {
    const answer = checkCalibration([RECORDED], MINIMUMS, { text: RUBRIC }, "mock");
    expect(answer).toEqual({ ok: false, reason: `stale: calibrated with judge ${JUDGE}, but this run uses judge mock` });
  });

  it("lets the newest report for the judge decide: a newer recorded one beside an older live one is refused", () => {
    const newerRecorded = report({ id: JUDGE, source: "verdicts-file" }, "2026-12-10T00:00:00.000Z");
    expect(checkCalibration([LIVE, newerRecorded], MINIMUMS, { text: RUBRIC }, JUDGE)).toEqual({ ok: false, reason: UNTRUSTED });
    const newerLive = report({ id: JUDGE, source: "live" }, "2026-12-10T00:00:00.000Z");
    expect(checkCalibration([RECORDED, newerLive], MINIMUMS, { text: RUBRIC }, JUDGE)).toEqual({ ok: true, report: newerLive });
  });

  it("compares createdAt as a time: a report whose createdAt is not a date never counts as newest", () => {
    const junk = report({ id: JUDGE, source: "live" }, "zzz", 0.1);
    expect(checkCalibration([junk, LIVE], MINIMUMS, { text: RUBRIC }, JUDGE)).toEqual({ ok: true, report: LIVE });
    const offset = report({ id: JUDGE, source: "verdicts-file" }, "2026-12-10T09:00:00.000+10:00");
    // 09:00 at +10:00 on the 10th is 23:00 UTC on the 9th, newer than LIVE's 12:00 UTC.
    expect(checkCalibration([LIVE, offset], MINIMUMS, { text: RUBRIC }, JUDGE)).toEqual({ ok: false, reason: UNTRUSTED });
  });

  it("loadCalibrationGate passes allow_recorded through", () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-gate-recorded-"));
    writeFileSync(join(dir, "calibration.json"), JSON.stringify(RECORDED));
    expect(loadCalibrationGate(MINIMUMS, dir).check({ text: RUBRIC }, JUDGE)).toEqual({ ok: false, reason: UNTRUSTED });
    expect(loadCalibrationGate({ ...MINIMUMS, allowRecorded: true }, dir).check({ text: RUBRIC }, JUDGE)).toMatchObject({ ok: true, note: RECORDED_NOTE });
  });
});

describe("judgeRubric adds the gate's note to the message", () => {
  const gate = (note?: string): CalibrationGate => ({ check: () => (note === undefined ? { ok: true, report: LIVE } : { ok: true, report: LIVE, note }) });
  const ctx = (calibration: CalibrationGate): AssertionContext => ({ caseId: "c", index: 0, output: "o", exitCode: 0, judge: createMockJudge({ default: { verdict: "fail", reason: "wrong" } }), calibration });

  it("appends the note after the verdict, and leaves a live calibration's message alone", async () => {
    const assertion = { type: "llm-rubric" as const, value: RUBRIC };
    expect((await judgeRubric(assertion, ctx(gate(RECORDED_NOTE)))).message).toBe(`rubric not met: wrong (${RECORDED_NOTE})`);
    expect((await judgeRubric(assertion, ctx(gate()))).message).toBe("rubric not met: wrong");
  });
});

describe("judge.require_calibration.allow_recorded in the suite file", () => {
  const suite = (req: string) => `name: s\njudge:\n  spec: mock\n  calibration: cal.json\n  require_calibration: ${req}\ncases:\n  - id: a\n    output: x\n    assert:\n      - type: contains\n        value: x\n`;

  it("is read into the requirement, and left out when absent or false", () => {
    expect(parseSuite(suite("{ min_tpr: 0.8, allow_recorded: true }"), tmpdir()).calibration).toEqual({ path: "cal.json", minTpr: 0.8, allowRecorded: true });
    expect(parseSuite(suite("{ allow_recorded: false }"), tmpdir()).calibration).toEqual({ path: "cal.json" });
    expect(parseSuite(suite("{ min_tpr: 0.8, min_tnr: 0.8 }"), tmpdir()).calibration).toEqual({ path: "cal.json", minTpr: 0.8, minTnr: 0.8 });
    expect(parseSuite(suite("true"), tmpdir()).calibration).toEqual({ path: "cal.json" });
  });

  it("must be true or false", () => {
    expect(() => parseSuite(suite("{ allow_recorded: yes please }"), tmpdir())).toThrow("judge: expected a judge spec string");
  });
});

describe("reviewer repro: a hand-made verdicts file copying the labels and claiming judge mock", () => {
  const EXAMPLE = new URL("../examples/calibration/", import.meta.url);

  /** A project whose calibration was made from verdicts that copy the human labels and claim to come from "mock". */
  async function forgedProject(requireCalibration: string): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "ms-gate-forged-"));
    const labels = readFileSync(new URL("labels.jsonl", EXAMPLE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { id: string; label?: string });
    // Labelled items get their human label back; unlabelled ones need a verdict too, and any will do.
    const forged = labels.map((l) => JSON.stringify({ id: l.id, verdict: l.label ?? "pass", judge: "mock" }));
    writeFileSync(join(dir, "verdicts.jsonl"), `${forged.join("\n")}\n`);
    writeFileSync(join(dir, "rubric.md"), readFileSync(new URL("rubric.md", EXAMPLE)));
    const quiet = { stdout: () => {}, stderr: () => {}, env: {}, cwd: dir };
    const args = ["calibrate", "--labels", new URL("labels.jsonl", EXAMPLE).pathname, "--rubric", "rubric.md", "--verdicts", "verdicts.jsonl", "--iterations", "200", "--out", "calibration.json"];
    expect(await main(args, quiet)).toBe(0);
    // The plain mock judge answers "pass" to everything: it is no judge at all.
    writeFileSync(
      join(dir, "markscheme.yml"),
      `name: forged\nthreshold: 0.5\njudge:\n  spec: mock\n  calibration: calibration.json\n  require_calibration: ${requireCalibration}\n` +
        "cases:\n  - id: wrong\n    input: How long does the bin keep tasks?\n    output: Deleted tasks are kept for 2 days.\n    assert:\n      - type: llm-rubric\n        rubric_file: rubric.md\n",
    );
    return dir;
  }

  const rubricCheck = (dir: string) => (JSON.parse(readFileSync(join(dir, "out/results.json"), "utf8")) as RunResult).cases[0]?.checks[0] as CheckResult;
  const run = (dir: string) => main(["run", "--out", "out"], { stdout: () => {}, stderr: () => {}, env: {}, cwd: dir });

  it("the forged calibration meets the minimums on paper, but the gate refuses it", async () => {
    const dir = await forgedProject("{ min_tpr: 0.8, min_tnr: 0.8 }");
    const cal = JSON.parse(readFileSync(join(dir, "calibration.json"), "utf8")) as CalibrationReport;
    expect([cal.judge.id, cal.judge.source, cal.metrics.test.tpr, cal.metrics.test.tnr]).toEqual(["mock", "verdicts-file", 1, 1]);
    expect(await run(dir)).toBe(1);
    expect(rubricCheck(dir)).toMatchObject({ status: "error", message: `rubric: ${UNTRUSTED.replace(JUDGE, "mock")}` });
  });

  it("with allow_recorded the suite owner takes the forged numbers as given, and the message says so", async () => {
    const dir = await forgedProject("{ min_tpr: 0.8, min_tnr: 0.8, allow_recorded: true }");
    expect(await run(dir)).toBe(0);
    expect(rubricCheck(dir).message).toBe(`rubric: rubric met (${RECORDED_NOTE})`);
  });
});
