// Review R11 6.2: the runner's note said it stopped a background process that had left the process group with setsid
// and was still running. The runner can only see and stop the command's process group, so a note now says it stopped
// that group, and only when its signal reached a process there. A process that left the group is never claimed.
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BACKGROUND_STOPPED_NOTE, EXIT_GRACE_MS, OUTPUT_HELD_OPEN_NOTE, OUTPUT_LEFT_OPEN_NOTE, RUNNER_NOTES, runCommand, runnerNote, runSuite } from "../src/runner.ts";
import type { SuiteConfig } from "../src/types.ts";

const posix = process.platform !== "win32";
const opts = { cwd: tmpdir(), input: "", env: process.env, timeoutMs: 20_000 };

function sleeping(seconds: string): boolean {
  return spawnSync("pgrep", ["-f", `^sleep ${seconds}$`]).status === 0;
}

describe("runnerNote", () => {
  it("names the note for each outcome, and none when nothing was left in the group", () => {
    expect(runnerNote({ outputHeldOpen: false, backgroundStopped: false })).toBeUndefined();
    expect(runnerNote({ outputHeldOpen: false, backgroundStopped: true })).toBe(BACKGROUND_STOPPED_NOTE);
    expect(runnerNote({ outputHeldOpen: true, backgroundStopped: true })).toBe(OUTPUT_HELD_OPEN_NOTE);
    expect(runnerNote({ outputHeldOpen: true, backgroundStopped: false })).toBe(OUTPUT_LEFT_OPEN_NOTE);
  });

  it("words every note about the process group, never about the process that left it", () => {
    expect(BACKGROUND_STOPPED_NOTE).toBe("the command exited and left a process running in its process group, so markscheme stopped that process group");
    expect(OUTPUT_HELD_OPEN_NOTE).toBe(
      "the command exited, but a process it left running kept its output open, so after 2 s markscheme stopped the command's process group and kept the output printed until then",
    );
    expect(OUTPUT_LEFT_OPEN_NOTE).toBe("the command exited, but a process it left running kept its output open, so after 2 s markscheme stopped reading and kept the output printed until then");
    expect(RUNNER_NOTES).toEqual([OUTPUT_HELD_OPEN_NOTE, OUTPUT_LEFT_OPEN_NOTE, BACKGROUND_STOPPED_NOTE]);
  });
});

describe.skipIf(!posix)("notes for a process that left the group with setsid", () => {
  it("reviewer repro: says nothing about a redirected setsid process, which keeps running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-r12-setsid-"));
    const config: SuiteConfig = {
      version: 1,
      name: "setsid",
      threshold: 1,
      // The pause lets setsid leave the group before the command exits.
      run: { command: "setsid sleep 41.5 > /dev/null 2>&1 < /dev/null & sleep 0.5; echo ok", timeoutMs: 15_000 },
      cases: [{ id: "setsid", input: "", assert: [{ type: "contains", value: "ok" }] }],
    };
    try {
      const run = await runSuite(config, { cwd: dir, outDir: join(dir, "out") });
      expect(run.cases[0]?.checks.map((k) => [k.status, k.details?.note])).toEqual([["pass", undefined]]);
      expect(sleeping("41.5")).toBe(true);
    } finally {
      spawnSync("pkill", ["-f", "^sleep 41.5$"]);
    }
  });

  it("does not claim to stop a setsid process that holds the output open", async () => {
    try {
      const r = await runCommand("setsid sleep 42.5 < /dev/null & sleep 0.5; echo done", opts);
      expect(r).toMatchObject({ stdout: "done\n", exitCode: 0, outputHeldOpen: true, backgroundStopped: false });
      expect(runnerNote(r)).toBe(OUTPUT_LEFT_OPEN_NOTE);
      expect(sleeping("42.5")).toBe(true);
    } finally {
      spawnSync("pkill", ["-f", "^sleep 42.5$"]);
    }
  }, EXIT_GRACE_MS + 10_000);

  it("still notes a process in the group that it stopped", async () => {
    const r = await runCommand("sleep 43.5 > /dev/null 2>&1 & echo started", opts);
    expect(r).toMatchObject({ stdout: "started\n", backgroundStopped: true });
    expect(runnerNote(r)).toBe(BACKGROUND_STOPPED_NOTE);
    expect(sleeping("43.5")).toBe(false);
  });
});
