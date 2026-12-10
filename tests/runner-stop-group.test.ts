// Round 8 review, 1.1 and 1.2: a process the command started in the background and that did not hold the output
// (a server with its output redirected) outlived the attempt and the run, so the next attempt of the same case ran
// beside it. The runner now stops the command's process group once the command exits. A held-open attempt's duration
// also stops at the command's exit, not after the grace period.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BACKGROUND_STOPPED_NOTE, EXIT_GRACE_MS, runCommand, runSuite } from "../src/runner.ts";
import type { SuiteConfig } from "../src/types.ts";
import { groupRunning, parseProcStat, STOP_GRACE_MS, stopProcessGroup } from "../src/util/process-group.ts";

const cwd = tmpdir();
const opts = (timeoutMs: number) => ({ cwd, input: "", env: process.env, timeoutMs });
const posix = process.platform !== "win32";

/** True while some process still runs `sleep <seconds>` with this exact argument. */
function sleeping(seconds: string): boolean {
  return spawnSync("pgrep", ["-f", `^sleep ${seconds}$`]).status === 0;
}

/** A TCP port that was free a moment ago on 127.0.0.1. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  await new Promise((done) => server.close(done));
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

/** True when nothing listens on the port, so it can be bound again. */
async function portFree(port: number): Promise<boolean> {
  const server = createServer();
  return new Promise((done) => {
    server.once("error", () => done(false));
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });
}

describe("parseProcStat", () => {
  it("reads the state and process group after the bracketed command name", () => {
    expect(parseProcStat("4242 (sleep) S 4200 4199 4199 0 -1 4194560")).toEqual({ state: "S", pgrp: 4199 });
  });

  it("reads past a command name that holds spaces and brackets", () => {
    expect(parseProcStat("77 (my (odd) name) Z 1 70 70 0")).toEqual({ state: "Z", pgrp: 70 });
  });

  it("returns undefined for text it cannot read", () => {
    expect(parseProcStat("")).toBeUndefined();
    expect(parseProcStat("12 (x)")).toBeUndefined();
    expect(parseProcStat("12 (x) S 1 notanumber")).toBeUndefined();
  });
});

describe.skipIf(!posix)("stopProcessGroup", () => {
  it("returns false for a group that does not exist, or no group at all", async () => {
    expect(await stopProcessGroup(undefined)).toBe(false);
    // Process ids are below 2^22 on Linux and far below 2^30 elsewhere, so this group cannot exist.
    expect(groupRunning(2 ** 30)).toBe(false);
    expect(await stopProcessGroup(2 ** 30)).toBe(false);
  });

  it("stops a process that ignores SIGTERM with SIGKILL after the grace period", async () => {
    const started = performance.now();
    const r = await runCommand(`sh -c 'trap "" TERM; exec sleep 36.5' >/dev/null 2>&1 & echo done`, opts(20_000));
    const took = performance.now() - started;
    expect(r).toMatchObject({ stdout: "done\n", exitCode: 0, backgroundStopped: true, outputHeldOpen: false });
    expect(took).toBeGreaterThanOrEqual(STOP_GRACE_MS - 50);
    expect(sleeping("36.5")).toBe(false);
  });
});

describe.skipIf(!posix)("runCommand stops what the command left running", () => {
  it("reports nothing stopped when the command left nothing running", async () => {
    const r = await runCommand("echo hi", opts(20_000));
    expect(r).toMatchObject({ stdout: "hi\n", exitCode: 0, backgroundStopped: false, outputHeldOpen: false });
  });

  it("stops a background process started with nohup", async () => {
    const r = await runCommand("nohup sleep 37.5 >/dev/null 2>&1 & echo started", opts(20_000));
    expect(r).toMatchObject({ stdout: "started\n", backgroundStopped: true });
    expect(sleeping("37.5")).toBe(false);
  });

  it("does not stop a process that left the group with setsid, as documented", async () => {
    try {
      // The pause lets setsid leave the group before the command exits and the group is stopped.
      const r = await runCommand("setsid sleep 38.5 >/dev/null 2>&1 < /dev/null & sleep 0.5; echo started", opts(20_000));
      expect(r.stdout).toBe("started\n");
      expect(sleeping("38.5")).toBe(true);
    } finally {
      spawnSync("pkill", ["-f", "^sleep 38.5$"]);
    }
  });

  it("times a held-open attempt to the command's exit, not to the end of the grace period", async () => {
    const started = performance.now();
    const r = await runCommand("sh -c 'sleep 39.5 & echo done; exit 3'", opts(20_000));
    expect(performance.now() - started).toBeGreaterThanOrEqual(EXIT_GRACE_MS - 50);
    expect(r).toMatchObject({ exitCode: 3, outputHeldOpen: true, backgroundStopped: true });
    expect(r.durationMs).toBeLessThan(EXIT_GRACE_MS / 2);
  });
});

describe.skipIf(!posix)("runSuite with an agent that starts a helper server", () => {
  it("passes every attempt, notes the stopped server, and leaves the port free after the run", async () => {
    const port = await freePort();
    const dir = mkdtempSync(join(tmpdir(), "ms-server-"));
    // The server reports whether it could listen in a status file, so the agent's answer does not depend on timing.
    writeFileSync(
      join(dir, "server.js"),
      `const fs = require("node:fs");
const server = require("node:http").createServer();
server.on("error", (e) => fs.writeFileSync(process.argv[3], "busy " + e.code));
server.listen(Number(process.argv[2]), "127.0.0.1", () => fs.writeFileSync(process.argv[3], "listening"));
`,
    );
    const status = "status-$MARKSCHEME_ATTEMPT";
    const config: SuiteConfig = {
      version: 1,
      name: "server",
      threshold: 1,
      repeat: 3,
      run: { command: `node server.js ${port} ${status} >/dev/null 2>&1 & while [ ! -s ${status} ]; do sleep 0.05; done; cat ${status}`, timeoutMs: 15_000 },
      cases: [{ id: "a", input: "", assert: [{ type: "equals", value: "listening" }] }],
    };
    const run = await runSuite(config, { cwd: dir, outDir: join(dir, "out") });
    expect(run.cases[0]?.attempts?.map((a) => [a.output, a.passed])).toEqual([
      ["listening", true],
      ["listening", true],
      ["listening", true],
    ]);
    expect(run.reliability?.passHatK).toBe(1);
    expect(run.cases[0]?.checks.map((k) => k.details?.note)).toEqual([BACKGROUND_STOPPED_NOTE, BACKGROUND_STOPPED_NOTE, BACKGROUND_STOPPED_NOTE]);
    expect(await portFree(port)).toBe(true);
  });
});
