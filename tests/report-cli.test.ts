import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { UsageError } from "../src/errors.ts";
import { cmdReport } from "../src/report/cli.ts";
import type { CliIo } from "../src/types.ts";
import { baseRun } from "./report-helpers.ts";

let dir: string;
let out: string[];
let io: CliIo;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ms-report-"));
  out = [];
  io = { stdout: (t) => out.push(t), stderr: () => {}, env: {}, cwd: dir };
});

const calibration = {
  schema: "markscheme.calibration/v1",
  createdAt: "2026-12-09T09:00:00.000Z",
  rubric: { id: "polite.md", sha256: "abc" },
  judge: { id: "mock", source: "live" },
  metrics: {
    dev: { n: 1, tp: 1, fp: 0, tn: 0, fn: 0, unknown: 0, tpr: 1, tnr: null, accuracy: 1, kappa: null },
    test: { n: 1, tp: 1, fp: 0, tn: 0, fn: 0, unknown: 0, tpr: 1, tnr: null, accuracy: 1, kappa: null },
  },
  correctedPassRate: null,
  warnings: [],
};

function writeRun(): string {
  const path = join(dir, "results.json");
  writeFileSync(path, JSON.stringify(baseRun()));
  return path;
}

describe("cmdReport", () => {
  it("writes the report and prints its path", async () => {
    writeRun();
    expect(await cmdReport(["--results", "results.json", "--out", "sub/r.html"], io)).toBe(0);
    const target = join(dir, "sub", "r.html");
    expect(out.join("")).toBe(`${target}\n`);
    expect(readFileSync(target, "utf8")).toContain("<h1>demo suite</h1>");
  });

  it("defaults to report.html in the current directory", async () => {
    writeRun();
    await cmdReport(["--results", "results.json"], io);
    expect(existsSync(join(dir, "report.html"))).toBe(true);
  });

  it("reads calibration files and directories", async () => {
    writeRun();
    writeFileSync(join(dir, "c1.json"), JSON.stringify(calibration));
    mkdirSync(join(dir, "cals"));
    writeFileSync(join(dir, "cals", "b.json"), JSON.stringify({ ...calibration, rubric: { id: "second.md", sha256: "d" } }));
    writeFileSync(join(dir, "cals", "ignore.txt"), "x");
    await cmdReport(["--results", "results.json", "--calibration", "c1.json", "--calibration", "cals"], io);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    expect(html).toContain("Rubric polite.md");
    expect(html).toContain("Rubric second.md");
  });

  it("rejects missing arguments and unknown flags", async () => {
    await expect(cmdReport([], io)).rejects.toThrow(UsageError);
    await expect(cmdReport(["--results", "r.json", "--bogus"], io)).rejects.toThrow(UsageError);
  });

  it("rejects an unreadable results file", async () => {
    await expect(cmdReport(["--results", "nope.json"], io)).rejects.toThrow(/Cannot read results file/);
  });

  it("rejects invalid JSON and the wrong schema", async () => {
    writeFileSync(join(dir, "bad.json"), "{not json");
    await expect(cmdReport(["--results", "bad.json"], io)).rejects.toThrow(/not valid JSON/);
    writeFileSync(join(dir, "wrong.json"), JSON.stringify({ ...baseRun(), schema: "other/v1" }));
    await expect(cmdReport(["--results", "wrong.json"], io)).rejects.toThrow(/markscheme\.run\/v1/);
    writeFileSync(join(dir, "partial.json"), JSON.stringify({ schema: "markscheme.run/v1" }));
    await expect(cmdReport(["--results", "partial.json"], io)).rejects.toThrow(/not a valid results file/);
  });

  it("rejects bad calibration input", async () => {
    writeRun();
    writeFileSync(join(dir, "c.json"), JSON.stringify({ schema: "nope" }));
    await expect(cmdReport(["--results", "results.json", "--calibration", "c.json"], io)).rejects.toThrow(/markscheme\.calibration\/v1/);
    await expect(cmdReport(["--results", "results.json", "--calibration", "missing.json"], io)).rejects.toThrow(/Cannot read calibration/);
    mkdirSync(join(dir, "empty"));
    await expect(cmdReport(["--results", "results.json", "--calibration", "empty"], io)).rejects.toThrow(/No \.json calibration files/);
  });

  it("reports an unwritable output path", async () => {
    writeRun();
    writeFileSync(join(dir, "file"), "x");
    await expect(cmdReport(["--results", "results.json", "--out", "file/r.html"], io)).rejects.toThrow(/Cannot write/);
  });
});
