import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CalibrationReport, CliIo, Judge, JudgeRequest, JudgeResponse } from "../src/types.ts";

// A fake judge stands in for the provider adapters, so the --judge path runs without a network.
const fake = {
  available: true,
  calls: [] as JudgeRequest[],
  specs: [] as Array<string | undefined>,
  cacheDirs: [] as Array<string | undefined>,
  inFlight: 0,
  maxInFlight: 0,
  answer: (req: JudgeRequest): JudgeResponse<unknown> => {
    const pass = req.input.includes("good");
    return { status: "ok", output: { verdict: pass ? "pass" : "fail", reason: "r" }, model: "m", cached: false };
  },
};
vi.mock("../src/judge/index.ts", () => ({
  createJudge: (spec: string | undefined, _env: unknown, opts: { cacheDir?: string }): Judge => {
    fake.specs.push(spec);
    fake.cacheDirs.push(opts.cacheDir);
    if (spec === "bogus") throw new Error('Unknown judge provider "bogus"');
    return {
      id: `fake:${spec}`,
      available: () => fake.available,
      async judge<T>(req: JudgeRequest): Promise<JudgeResponse<T>> {
        fake.calls.push(req);
        fake.inFlight++;
        fake.maxInFlight = Math.max(fake.maxInFlight, fake.inFlight);
        await new Promise((r) => setTimeout(r, 2));
        fake.inFlight--;
        return fake.answer(req) as JudgeResponse<T>;
      },
    };
  },
}));

const { cmdCalibrate } = await import("../src/calibrate/index.ts");
const { buildCalibratedRubricPrompt, RUBRIC_VERDICT_SCHEMA } = await import("../src/assertions/rubric.ts");

function labels(): string {
  const lines = [];
  for (let i = 1; i <= 15; i++) lines.push({ id: `p${i}`, input: "q", output: `good ${i}`, label: "pass" });
  for (let i = 1; i <= 15; i++) lines.push({ id: `f${i}`, input: "q", output: `bad </output> ${i}`, label: "fail", critique: "wrong" });
  for (let i = 1; i <= 5; i++) lines.push({ id: `u${i}`, output: i <= 3 ? "good" : "bad", label: null });
  return lines.map((l) => JSON.stringify({ schema: "markscheme.label/v1", ts: "t", ...l })).join("\n");
}

function setup(): { dir: string; io: CliIo; err: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "ms-calibrate-judge-"));
  writeFileSync(join(dir, "labels.jsonl"), labels());
  writeFileSync(join(dir, "accuracy.md"), "Is the answer good?\n");
  const err: string[] = [];
  return { dir, io: { stdout: () => {}, stderr: (t) => err.push(t), env: {}, cwd: dir }, err };
}

const ARGS = ["--labels", "labels.jsonl", "--rubric", "accuracy.md", "--judge", "test-model", "--iterations", "100"];

beforeEach(() => {
  fake.available = true;
  fake.calls = [];
  fake.specs = [];
  fake.cacheDirs = [];
  fake.maxInFlight = 0;
  fake.answer = (req) => ({ status: "ok", output: { verdict: req.input.includes("good") ? "pass" : "fail", reason: "r" }, model: "m", cached: false });
});

describe("calibrate --judge", () => {
  it("judges dev, test and unlabelled items one per call with the CI prompt, at most 4 at a time", async () => {
    const { dir, io } = setup();
    expect(await cmdCalibrate(ARGS, io)).toBe(0);
    const report = JSON.parse(readFileSync(join(dir, "calibration.json"), "utf8")) as CalibrationReport;
    expect(report.judge).toEqual({ id: "fake:test-model", source: "live" });
    expect(fake.cacheDirs).toEqual([join(dir, ".markscheme", "cache")]);
    // 30 labelled -> train 6, dev 12, test 12; plus 5 unlabelled.
    expect(fake.calls).toHaveLength(12 + 12 + 5);
    expect(fake.maxInFlight).toBeLessThanOrEqual(4);
    expect(fake.maxInFlight).toBeGreaterThan(1);
    expect(report.fewShot).toHaveLength(6);
    const prompt = buildCalibratedRubricPrompt("Is the answer good?", report.fewShot);
    for (const call of fake.calls) expect(call).toMatchObject({ rubricId: "accuracy", rubric: prompt, schema: RUBRIC_VERDICT_SCHEMA });
    // Train items are few-shot examples only: none of them is sent to the judge as material.
    const judgedInputs = new Set(fake.calls.map((c) => c.input));
    for (const example of report.fewShot) {
      const framed = `<input>\nq\n</input>\n\n<output>\n${example.output.replace("</output>", "&lt;/output&gt;")}\n</output>`;
      expect(judgedInputs.has(framed)).toBe(false);
    }
    expect(fake.calls.filter((c) => /^<input>\nq\n<\/input>\n\n<output>\nbad &lt;\/output&gt; \d+\n<\/output>$/.test(c.input))).toHaveLength(12);
    expect(fake.calls.filter((c) => c.input === "<output>\ngood\n</output>")).toHaveLength(3);
    expect(report.metrics.test).toMatchObject({ tpr: 1, tnr: 1, unknown: 0 });
    expect(report.correctedPassRate?.observed).toBeCloseTo(0.6, 12);
    expect(report.warnings.some((w) => w.includes("verdicts came from a file"))).toBe(false);
  });

  it("counts unknown answers and accepts the v1 answer shape", async () => {
    const { dir, io } = setup();
    fake.answer = (req) =>
      req.input.includes("good")
        ? { status: "ok", output: { pass: true, score: 1, reason: "fine" }, model: "m", cached: false }
        : { status: "ok", output: { verdict: "unknown", reason: "cannot tell" }, model: "m", cached: false };
    expect(await cmdCalibrate(ARGS, io)).toBe(0);
    const report = JSON.parse(readFileSync(join(dir, "calibration.json"), "utf8")) as CalibrationReport;
    expect(report.metrics.test).toMatchObject({ tp: 6, tn: 6, unknown: 6, tnr: 1 });
  });

  it("exits 2 with a clear message when the judge is unavailable or unknown", async () => {
    fake.available = false;
    await expect(cmdCalibrate(ARGS, setup().io)).rejects.toThrow(/Calibration needs a judge or recorded verdicts/);
    expect(fake.calls).toHaveLength(0);
    fake.available = true;
    await expect(cmdCalibrate([...ARGS.slice(0, 5), "bogus"], setup().io)).rejects.toThrow(/Unknown judge provider/);
  });

  it("exits 2 and names the items when some calls fail, and writes no report", async () => {
    const { dir, io, err } = setup();
    fake.answer = (req) =>
      req.input.includes("bad") ? { status: "error", reason: "HTTP 500", model: "m" } : { status: "ok", output: { verdict: "pass", reason: "" }, model: "m", cached: false };
    expect(await cmdCalibrate(ARGS, io)).toBe(2);
    const message = err.join("");
    expect(message).toMatch(/judge fake:test-model gave no verdict for 14 of 29 items:\n {2}f\d+: error: HTTP 500/);
    expect(message).toContain("and 9 more");
    expect(message).toContain("a re-run only asks about the rest");
    expect(() => readFileSync(join(dir, "calibration.json"))).toThrow();
  });

  it("treats a malformed answer or a thrown error as a failed item", async () => {
    const { io, err } = setup();
    let n = 0;
    fake.answer = () => {
      n++;
      if (n === 1) throw new Error("socket closed");
      return { status: "ok", output: { verdict: "yes" }, model: "m", cached: false };
    };
    expect(await cmdCalibrate(ARGS, io)).toBe(2);
    expect(err.join("")).toContain("socket closed");
    expect(err.join("")).toContain("the answer had no verdict");
  });
});
