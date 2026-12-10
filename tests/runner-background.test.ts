// Round 7 review, 1.1: a command that exits at once but leaves a background process holding stdout was reported as
// "timed out", because the runner waited for the pipes to close. It now ends the attempt EXIT_GRACE_MS after the
// command exits, with the command's own exit code, notes why, and stops the process group as on a timeout.
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EXIT_GRACE_MS, OUTPUT_HELD_OPEN_NOTE, runCommand, runSuite } from "../src/runner.ts";
import type { SuiteConfig } from "../src/types.ts";

const cwd = tmpdir();
const opts = (timeoutMs: number) => ({ cwd, input: "", env: process.env, timeoutMs });

/** True while some process still runs `sleep <seconds>` with this exact argument. */
function sleeping(seconds: string): boolean {
  return spawnSync("pgrep", ["-f", `^sleep ${seconds}$`]).status === 0;
}

describe.skipIf(process.platform === "win32")("runCommand with a background process that holds stdout", () => {
  it("ends after the grace period with the real exit code and output, and stops the background process", async () => {
    const started = performance.now();
    const r = await runCommand("sh -c 'sleep 31.5 & echo done'", opts(20_000));
    const took = performance.now() - started;
    expect(r).toMatchObject({ stdout: "done\n", exitCode: 0, timedOut: false, outputHeldOpen: true });
    expect(took).toBeGreaterThanOrEqual(EXIT_GRACE_MS - 50);
    expect(took).toBeLessThan(EXIT_GRACE_MS + 3000);
    await new Promise((done) => setTimeout(done, 200));
    expect(sleeping("31.5")).toBe(false);
  });

  it("is not a timeout even when the timeout is shorter than the grace period", async () => {
    const r = await runCommand("sh -c 'sleep 32.5 & echo done; exit 3'", opts(500));
    expect(r).toMatchObject({ stdout: "done\n", exitCode: 3, timedOut: false, outputHeldOpen: true });
  });

  it("does not wait for a background process that does not hold the output, and stops it", async () => {
    const started = performance.now();
    const r = await runCommand("sh -c 'sleep 33.5 >/dev/null 2>&1 & echo done'", opts(20_000));
    expect(r).toMatchObject({ stdout: "done\n", exitCode: 0, outputHeldOpen: false, backgroundStopped: true });
    expect(performance.now() - started).toBeLessThan(EXIT_GRACE_MS);
    expect(sleeping("33.5")).toBe(false);
  });

  it("still times out a command that does not exit", async () => {
    const r = await runCommand("sleep 34.5", opts(300));
    expect(r).toMatchObject({ timedOut: true, exitCode: null, outputHeldOpen: false });
  });
});

describe.skipIf(process.platform === "win32")("runSuite with a background process that holds stdout", () => {
  it("scores the case on its output and notes the background process on each check", async () => {
    const config: SuiteConfig = {
      version: 1,
      name: "bg",
      threshold: 1,
      run: { command: "sh -c 'sleep 35.5 & echo done'", timeoutMs: 3000 },
      cases: [{ id: "a", input: "", assert: [{ type: "contains", value: "done" }, { type: "exit-code" }] }],
    };
    const run = await runSuite(config, { cwd, outDir: mkdtempSync(join(tmpdir(), "ms-bg-")) });
    expect(run.passed).toBe(true);
    expect(run.cases[0]?.checks.map((k) => [k.status, k.details?.note])).toEqual([
      ["pass", OUTPUT_HELD_OPEN_NOTE],
      ["pass", OUTPUT_HELD_OPEN_NOTE],
    ]);
    expect(JSON.stringify(run)).not.toContain("timed out");
    await new Promise((done) => setTimeout(done, 200));
    expect(sleeping("35.5")).toBe(false);
  });
});
