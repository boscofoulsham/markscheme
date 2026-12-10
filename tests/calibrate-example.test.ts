import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cmdCalibrate } from "../src/calibrate/index.ts";
import { main } from "../src/cli.ts";
import type { CliIo, RunResult } from "../src/types.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXAMPLE = "examples/calibration";

function io(env: Record<string, string> = {}): CliIo & { text: () => string } {
  const out: string[] = [];
  return { stdout: (t) => out.push(t), stderr: (t) => out.push(t), env, cwd: ROOT, text: () => out.join("") };
}

describe("bundled calibration example", () => {
  // The committed reports must regenerate byte for byte, so CI can check they match the data beside them.
  for (const [rubric, verdicts, committed] of [
    ["rubric.md", "verdicts.jsonl", "calibration.json"],
    ["rubric-ungrounded.md", "verdicts-ungrounded.jsonl", "calibration-ungrounded.json"],
  ] as const) {
    it(`regenerates ${committed} byte for byte`, async () => {
      const out = join(mkdtempSync(join(tmpdir(), "ms-example-")), committed);
      const args = ["--labels", `${EXAMPLE}/labels.jsonl`, "--rubric", `${EXAMPLE}/${rubric}`, "--verdicts", `${EXAMPLE}/${verdicts}`, "--out", out];
      expect(await cmdCalibrate(args, io({ SOURCE_DATE_EPOCH: "1796817600" }))).toBe(0);
      expect(readFileSync(out, "utf8")).toBe(readFileSync(join(ROOT, EXAMPLE, committed), "utf8"));
    });
  }

  it("gated.yml refuses both judged checks without calling a judge, so the run fails", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "ms-gated-"));
    const cli = io();
    expect(await main(["run", "--config", `${EXAMPLE}/gated.yml`, "--out", outDir], cli)).toBe(1);
    const run = JSON.parse(readFileSync(join(outDir, "results.json"), "utf8")) as RunResult;
    const judged = run.cases.flatMap((c) => c.checks).filter((c) => c.judged);
    expect(judged.map((c) => [c.status, c.message])).toEqual([
      ["error", "rubric: stale: calibrated with judge claude-haiku-5-5 (agent session, isolated batches), but this run uses judge mock"],
      ["error", "rubric-ungrounded: no calibration for this rubric"],
    ]);
    expect(run.summary.deterministic).toBe(1);
  });
});
