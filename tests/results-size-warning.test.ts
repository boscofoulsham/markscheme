// Round 8 review, 1.4: run wrote results files over the 50 MB that rejudge and compare read, with no word about it, so
// the judge job of the three-job flow failed on an honest but verbose agent. writeResults now warns on stderr.
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { warnIfTooLargeToRead, writeResults } from "../src/cli.ts";
import { MAX_RESULTS_BYTES } from "../src/compare/load.ts";
import type { CliIo } from "../src/types.ts";
import { baseRun } from "./report-helpers.ts";

function capture(cwd: string): { io: CliIo; err: () => string } {
  const err: string[] = [];
  return { io: { stdout: () => {}, stderr: (t: string) => void err.push(t), env: {}, cwd }, err: () => err.join("") };
}

describe("warnIfTooLargeToRead", () => {
  it("says nothing at the cap or below it", () => {
    const c = capture("/work");
    warnIfTooLargeToRead(MAX_RESULTS_BYTES, "/work/out/results.json", c.io);
    warnIfTooLargeToRead(0, "/work/out/results.json", c.io);
    expect(c.err()).toBe("");
  });

  it("names the file, its size, the cap, the commands that refuse it and the likely cause", () => {
    const c = capture("/work");
    warnIfTooLargeToRead(54_002_746, "/work/out/results.json", c.io);
    expect(c.err()).toBe(
      "markscheme: warning: out/results.json is 51.5 MB, over the 50 MB that markscheme rejudge and markscheme compare read, so they will refuse it. " +
        "Very long agent outputs are the likely cause (up to 10 MB of each attempt's output is kept): cap what the agent prints, or run fewer cases or attempts per suite.\n",
    );
  });
});

describe("writeResults", () => {
  it("warns when the results.json it writes is over the cap, and still writes it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-big-results-"));
    const c = capture(dir);
    const run = baseRun();
    const big = "word ".repeat(Math.ceil(MAX_RESULTS_BYTES / 5) + 1000);
    run.cases = [{ ...run.cases[0]!, output: big }];
    await writeResults(run, join(dir, "out"), c.io);
    expect(statSync(join(dir, "out/results.json")).size).toBeGreaterThan(MAX_RESULTS_BYTES);
    expect(c.err()).toMatch(/^markscheme: warning: out\/results\.json is 50\.\d MB, over the 50 MB that markscheme rejudge and markscheme compare read/);
  });

  it("does not warn for an ordinary run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-small-results-"));
    const c = capture(dir);
    await writeResults(baseRun(), join(dir, "out"), c.io);
    expect(c.err()).toBe("");
  });
});
