import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cmdCalibrate, parseFractions, reportTimestamp, verdictsJudgeId } from "../src/calibrate/index.ts";
import { readLabelsFile, readRubricFile, readVerdictsFile } from "../src/calibrate/inputs.ts";
import { calibrationReportSchema } from "../src/calibrate/schema.ts";
import { rubricSha256 } from "../src/assertions/rubric.ts";
import { UsageError } from "../src/errors.ts";
import type { CalibrationReport, CliIo, LabelRecord } from "../src/types.ts";

const EPOCH = "1796817600";

function label(id: string, value: "pass" | "fail" | null, extra: Partial<LabelRecord> = {}): LabelRecord {
  return { schema: "markscheme.label/v1", id, input: `question ${id}`, output: `answer ${id}`, label: value, ts: "2026-12-09T12:00:00.000Z", ...extra };
}

function jsonl(records: readonly unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

/**
 * Hand-computed fixture. 10 labelled items (6 human passes, 4 human fails) and 4 unlabelled.
 * Judge on the passes: pass x4, fail, unknown -> tp 4, fn 2. On the fails: fail x4 -> tn 4, fp 0. unknown 1.
 * TPR 4/6, TNR 1, accuracy 8/10. Kappa: po 0.8, human pass 0.6, judge pass 0.4, pe 0.6*0.4 + 0.4*0.6 = 0.48,
 * kappa (0.8 - 0.48) / 0.52 = 0.615385.
 * Unlabelled: pass, pass, fail, unknown -> p_obs 0.5. Rogan-Gladen (0.5 + 1 - 1) / (4/6 + 1 - 1) = 0.75.
 */
const LABELS = [
  ...["p1", "p2", "p3", "p4", "p5", "p6"].map((id) => label(id, "pass")),
  ...["f1", "f2", "f3", "f4"].map((id) => label(id, "fail", { critique: `wrong ${id}` })),
  ...["u1", "u2", "u3", "u4"].map((id) => label(id, null)),
];
const VERDICTS: Record<string, "pass" | "fail" | "unknown"> = {
  p1: "pass", p2: "pass", p3: "pass", p4: "pass", p5: "fail", p6: "unknown",
  f1: "fail", f2: "fail", f3: "fail", f4: "fail",
  u1: "pass", u2: "pass", u3: "fail", u4: "unknown",
};

function workspace(files: Record<string, string> = {}): { dir: string; io: CliIo; out: string[]; err: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "ms-calibrate-"));
  const defaults: Record<string, string> = {
    "labels.jsonl": jsonl(LABELS),
    "accuracy.md": "\n  The answer is correct.\n\n",
    "verdicts.jsonl": jsonl(Object.entries(VERDICTS).map(([id, verdict]) => ({ id, verdict, judge: "judge-a" }))),
  };
  for (const [name, text] of Object.entries({ ...defaults, ...files })) writeFileSync(join(dir, name), text);
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (t) => out.push(t), stderr: (t) => err.push(t), env: { SOURCE_DATE_EPOCH: EPOCH }, cwd: dir };
  return { dir, io, out, err };
}

const BASE_ARGS = ["--labels", "labels.jsonl", "--rubric", "accuracy.md", "--verdicts", "verdicts.jsonl", "--iterations", "300"];

function readReport(dir: string, file = "calibration.json"): CalibrationReport {
  return JSON.parse(readFileSync(join(dir, file), "utf8")) as CalibrationReport;
}

describe("calibrate: end to end with recorded verdicts", () => {
  it("computes the hand-checked metrics when every labelled item is in the test split", async () => {
    const { dir, io, out } = workspace();
    expect(await cmdCalibrate([...BASE_ARGS, "--split", "0,0,1"], io)).toBe(0);
    const report = readReport(dir);
    expect(calibrationReportSchema.safeParse(report).success).toBe(true);
    expect(report.metrics.test).toMatchObject({ n: 10, tp: 4, fn: 2, tn: 4, fp: 0, unknown: 1, tnr: 1, accuracy: 0.8 });
    expect(report.metrics.test.tpr).toBeCloseTo(4 / 6, 10);
    expect(report.metrics.test.kappa).toBeCloseTo(0.32 / 0.52, 10);
    expect(report.metrics.dev).toEqual({ n: 0, tp: 0, fp: 0, tn: 0, fn: 0, unknown: 0, tpr: null, tnr: null, accuracy: null, kappa: null });
    const corrected = report.correctedPassRate;
    expect(corrected).toMatchObject({ observed: 0.5, n: 4, iterations: 300, method: "rogan-gladen-bootstrap" });
    expect(corrected?.corrected).toBeCloseTo(0.75, 10);
    expect(corrected?.lo).toBeLessThanOrEqual(0.75);
    expect(corrected?.hi).toBeGreaterThanOrEqual(0.75);
    expect(report.warnings).toEqual(
      expect.arrayContaining([
        "test split has only 6 human passes; TPR is unreliable",
        "test split has only 4 human fails; TNR is unreliable",
        "the judge answered unknown on 2 items (dev 0, test 1, unlabelled 1); unknown counts as a judge fail",
        "verdicts came from a file, so this report cannot show they were made with the few-shot prompt that CI sends",
      ]),
    );
    expect(report.fewShot).toEqual([]);
    expect(report.split).toEqual({ seed: 1, fractions: { train: 0, dev: 0, test: 1 }, counts: { train: 0, dev: 0, test: 10 } });
    const text = out.join("");
    expect(text).toMatch(/test\s+10\s+0\.67\s+1\.00\s+0\.80\s+0\.62\s+4\s+2\s+0\s+4\s+1/);
    expect(text).toContain("Corrected pass rate on 4 unlabelled items: 0.75");
    expect(text).toContain("the judge passed 0.50 of them");
  });

  it("records the rubric, judge, labels and split, and picks few-shot examples from train only", async () => {
    const { dir, io } = workspace();
    expect(await cmdCalibrate(BASE_ARGS, io)).toBe(0);
    const report = readReport(dir);
    expect(report.rubric).toEqual({ id: "accuracy", sha256: rubricSha256("The answer is correct."), file: "accuracy.md" });
    expect(report.judge).toEqual({ id: "judge-a", source: "verdicts-file", verdictsFile: "verdicts.jsonl" });
    expect(report.labels).toMatchObject({ file: "labels.jsonl", labelled: 10, unlabelled: 4 });
    expect(report.labels.sha256).toMatch(/^[0-9a-f]{64}$/);
    // 6 passes at 0.2 / 0.4 / 0.4 -> 1 / 3 / 2 after largest remainders (1.2, 2.4, 2.4: dev wins the tie); 4 fails -> 1 / 2 / 1.
    expect(report.split.counts).toEqual({ train: 2, dev: 5, test: 3 });
    expect(report.metrics.dev.n + report.metrics.test.n).toBe(8);
    expect(report.fewShot.map((e) => e.label)).toEqual(["pass", "fail"]);
    const fail = report.fewShot[1];
    expect(fail?.critique).toBe(`wrong ${fail?.id}`);
    expect(report.createdAt).toBe("2026-12-09T12:00:00.000Z");
  });

  it("uses --rubric-id and --out, and prints the report with --json", async () => {
    const { dir, io, out } = workspace();
    expect(await cmdCalibrate([...BASE_ARGS, "--rubric-id", "tone", "--out", "cal/tone.json", "--json"], io)).toBe(0);
    const printed = JSON.parse(out.join("")) as CalibrationReport;
    expect(printed.rubric.id).toBe("tone");
    expect(readFileSync(join(dir, "cal", "tone.json"), "utf8")).toBe(out.join(""));
  });

  it("writes byte-identical output for the same inputs with SOURCE_DATE_EPOCH, with relative paths", async () => {
    const { dir, io } = workspace();
    await cmdCalibrate(BASE_ARGS, io);
    const first = readFileSync(join(dir, "calibration.json"), "utf8");
    await cmdCalibrate(["--labels", join(dir, "labels.jsonl"), ...BASE_ARGS.slice(2)], io);
    const second = readFileSync(join(dir, "calibration.json"), "utf8");
    expect(second).toBe(first);
    expect(first.endsWith("}\n")).toBe(true);
    expect(first).toContain('\n  "schema": "markscheme.calibration/v1",\n  "createdAt"');
    expect(Object.keys(JSON.parse(first) as object)).toEqual([
      "schema", "createdAt", "harnessVersion", "rubric", "judge", "labels", "split", "fewShot", "metrics", "correctedPassRate", "warnings",
    ]);
    expect(first).not.toContain(dir);
  });

  it("gives a different split and bootstrap for a different seed", async () => {
    const { dir, io } = workspace();
    await cmdCalibrate(BASE_ARGS, io);
    const one = readReport(dir);
    await cmdCalibrate([...BASE_ARGS, "--seed", "7"], io);
    const seven = readReport(dir);
    expect(seven.split.seed).toBe(7);
    expect(seven.fewShot.map((e) => e.id)).not.toEqual(one.fewShot.map((e) => e.id));
  });

  it("notes ignored verdicts for train items and unknown ids on stderr", async () => {
    const extra = jsonl([...Object.entries(VERDICTS).map(([id, verdict]) => ({ id, verdict })), { id: "zz", verdict: "pass" }]);
    const { dir, io, err } = workspace({ "verdicts.jsonl": extra });
    expect(await cmdCalibrate(BASE_ARGS, io)).toBe(0);
    expect(err.join("")).toContain("ignored 2 verdicts for train items");
    expect(err.join("")).toContain("ignored 1 verdict whose ids are not in the labels file");
    expect(readReport(dir).judge.id).toBe("verdicts-file");
  });

  it("reports no corrected pass rate when there are no unlabelled items", async () => {
    const { dir, io } = workspace({ "labels.jsonl": jsonl(LABELS.filter((l) => l.label !== null)) });
    expect(await cmdCalibrate(BASE_ARGS, io)).toBe(0);
    const report = readReport(dir);
    expect(report.correctedPassRate).toBeNull();
    expect(report.warnings).toContain("there are no unlabelled items, so there is no corrected pass rate");
  });

  it("explains an undefined correction and a weak kappa when the judge never passes anything", async () => {
    const allFail = jsonl(Object.keys(VERDICTS).map((id) => ({ id, verdict: "fail" })));
    const { dir, io, out } = workspace({ "verdicts.jsonl": allFail });
    expect(await cmdCalibrate([...BASE_ARGS, "--split", "0,0,1"], io)).toBe(0);
    const report = readReport(dir);
    expect(report.correctedPassRate).toBeNull();
    expect(report.warnings).toContain(
      "corrected pass rate not computed: test TPR 0.00 plus TNR 1.00 is not above 1, so the judge's verdicts carry no information to correct with",
    );
    expect(report.warnings).toContain("test kappa is 0.00, below 0.40: agreement with the human labels is weak or no better than chance");
    expect(out.join("")).toContain("Corrected pass rate on 4 unlabelled items: not available (see warnings).");
  });

  it("warns about a perfect score on a small test split", async () => {
    const perfect = jsonl(LABELS.map((l) => ({ id: l.id, verdict: l.label ?? "pass" })));
    const { dir, io } = workspace({ "verdicts.jsonl": perfect });
    expect(await cmdCalibrate([...BASE_ARGS, "--split", "0,0,1"], io)).toBe(0);
    expect(readReport(dir).warnings).toContain(
      "TPR and TNR of 1.00 on 10 test items: check the labels and the verdicts were produced independently",
    );
  });
});

describe("calibrate: input problems exit 2 with clear messages", () => {
  it("lists the dev, test and unlabelled ids that have no verdict", async () => {
    const partial = jsonl([{ id: "p1", verdict: "pass" }]);
    const { io } = workspace({ "verdicts.jsonl": partial });
    const run = cmdCalibrate([...BASE_ARGS, "--split", "0,0,1"], io);
    await expect(run).rejects.toThrow(UsageError);
    await expect(cmdCalibrate([...BASE_ARGS, "--split", "0,0,1"], io)).rejects.toThrow(
      /verdicts\.jsonl has no verdict for 13 dev, test or unlabelled items: .*p2.*u4/,
    );
  });

  it("reports every bad label line with its line number", async () => {
    const lines = [
      JSON.stringify(label("a", "pass")),
      "{not json",
      JSON.stringify({ ...label("b", "fail"), label: "maybe" }),
      JSON.stringify(label("a", "fail")),
      "",
      JSON.stringify({ id: "c", output: "x" }),
    ].join("\n");
    const { io } = workspace({ "labels.jsonl": lines });
    const error = await cmdCalibrate(BASE_ARGS, io).catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(UsageError);
    const message = (error as Error).message;
    expect(message).toContain("labels.jsonl has 4 bad lines:");
    expect(message).toContain("line 2: not valid JSON");
    expect(message).toMatch(/line 3: not a markscheme\.label\/v1 record \(label: /);
    expect(message).toContain('line 4: duplicate id "a" (first on line 1)');
    expect(message).toMatch(/line 6: not a markscheme\.label\/v1 record \(schema: /);
  });

  it("rejects bad verdict lines, an empty rubric, missing files and a file with no labelled items", async () => {
    await expect(cmdCalibrate(BASE_ARGS, workspace({ "verdicts.jsonl": '{"id":"p1","verdict":"yes"}\n' }).io)).rejects.toThrow(
      /verdicts\.jsonl has 1 bad line:\n {2}line 1: not a verdict record/,
    );
    await expect(cmdCalibrate(BASE_ARGS, workspace({ "accuracy.md": " \n" }).io)).rejects.toThrow("rubric file accuracy.md is empty");
    await expect(cmdCalibrate(["--labels", "nope.jsonl", ...BASE_ARGS.slice(2)], workspace().io)).rejects.toThrow("labels file not found: nope.jsonl");
    const unlabelled = jsonl(LABELS.filter((l) => l.label === null));
    await expect(cmdCalibrate(BASE_ARGS, workspace({ "labels.jsonl": unlabelled }).io)).rejects.toThrow(/no labelled items/);
  });

  it("rejects bad usage", async () => {
    const { io } = workspace();
    await expect(cmdCalibrate(["--labels", "labels.jsonl", "--rubric", "accuracy.md"], io)).rejects.toThrow(/exactly one of --judge/);
    await expect(cmdCalibrate([...BASE_ARGS, "--judge", "mock"], io)).rejects.toThrow(/exactly one of --judge/);
    await expect(cmdCalibrate(["--rubric", "accuracy.md", "--verdicts", "v.jsonl"], io)).rejects.toThrow(/needs --labels/);
    await expect(cmdCalibrate([...BASE_ARGS, "--seed", "1.5"], io)).rejects.toThrow(/--seed must be a whole number/);
    await expect(cmdCalibrate([...BASE_ARGS, "--iterations", "0"], io)).rejects.toThrow(/--iterations must be a whole number/);
    await expect(cmdCalibrate([...BASE_ARGS, "--rubric-id", " "], io)).rejects.toThrow(/--rubric-id must not be empty/);
    await expect(cmdCalibrate([...BASE_ARGS, "--bogus"], io)).rejects.toThrow(/bogus/);
  });

  it("prints help", async () => {
    const { io, out } = workspace();
    expect(await cmdCalibrate(["--help"], io)).toBe(0);
    expect(out.join("")).toContain("at most 8, half pass and half fail");
  });
});

describe("calibrate helpers", () => {
  it("parseFractions accepts three fractions that sum to 1 with a non-zero test share", () => {
    expect(parseFractions("0.2,0.4,0.4")).toEqual({ train: 0.2, dev: 0.4, test: 0.4 });
    expect(parseFractions(" 0.5 , 0.25,0.25")).toEqual({ train: 0.5, dev: 0.25, test: 0.25 });
    expect(() => parseFractions("0.5,0.5")).toThrow(/three fractions/);
    expect(() => parseFractions("0.5,,0.5")).toThrow(/three fractions/);
    expect(() => parseFractions("-0.2,0.6,0.6")).toThrow(/three fractions/);
    expect(() => parseFractions("0.3,0.3,0.3")).toThrow(/add up to 1/);
    expect(() => parseFractions("0.5,0.5,0")).toThrow(/test fraction above 0/);
  });

  it("reportTimestamp uses SOURCE_DATE_EPOCH seconds, else now", () => {
    expect(reportTimestamp({ SOURCE_DATE_EPOCH: "0" })).toBe("1970-01-01T00:00:00.000Z");
    expect(reportTimestamp({ SOURCE_DATE_EPOCH: EPOCH })).toBe("2026-12-09T12:00:00.000Z");
    expect(reportTimestamp({}, () => new Date("2026-12-09T08:00:00Z"))).toBe("2026-12-09T08:00:00.000Z");
    expect(() => reportTimestamp({ SOURCE_DATE_EPOCH: "1.5e9" })).toThrow(/whole seconds/);
    expect(() => reportTimestamp({ SOURCE_DATE_EPOCH: "99999999999999999" })).toThrow(/out of range/);
  });

  it("verdictsJudgeId uses the shared judge field, else verdicts-file", () => {
    expect(verdictsJudgeId([{ id: "a", verdict: "pass", judge: "j" }, { id: "b", verdict: "fail", judge: "j" }])).toBe("j");
    expect(verdictsJudgeId([{ id: "a", verdict: "pass", judge: "j" }, { id: "b", verdict: "fail", judge: "k" }])).toBe("verdicts-file");
    expect(verdictsJudgeId([{ id: "a", verdict: "pass", judge: "j" }, { id: "b", verdict: "fail" }])).toBe("verdicts-file");
    expect(verdictsJudgeId([])).toBe("verdicts-file");
  });

  it("readers cap file sizes and hash the trimmed rubric", () => {
    const { dir } = workspace({ "big.md": "x".repeat(1024 * 1024 + 1) });
    expect(() => readRubricFile(join(dir, "big.md"), "big.md")).toThrow("rubric file big.md is larger than 1 MB");
    const rubric = readRubricFile(join(dir, "accuracy.md"), "accuracy.md", "acc");
    expect(rubric).toEqual({ id: "acc", text: "The answer is correct.", sha256: rubricSha256("  The answer is correct.  ") });
    expect(readLabelsFile(join(dir, "labels.jsonl"), "labels.jsonl").records).toHaveLength(14);
    expect(readVerdictsFile(join(dir, "verdicts.jsonl"), "verdicts.jsonl")).toHaveLength(14);
  });
});
