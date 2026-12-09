// A repeated case whose attempts fail before their checks run (here: the command times out) still gets
// unique, attempt-tagged check ids, like attempts that ran normally.
import { describe, expect, it } from "vitest";
import { runSuite } from "../src/runner.ts";
import type { SuiteConfig } from "../src/types.ts";

describe("check ids of failed attempts", () => {
  it("carries @<attempt> and details.attempt when the command times out", async () => {
    const config: SuiteConfig = {
      version: 1,
      name: "t",
      threshold: 0.5,
      repeat: 2,
      run: { command: `node -e "setTimeout(() => {}, 10000)"`, timeoutMs: 200 },
      cases: [{ id: "slow", input: "", assert: [{ type: "contains", value: "x" }] }],
    };
    const r = await runSuite(config, { cwd: process.cwd(), outDir: ".markscheme/test-attempt-ids" });
    const checks = r.cases[0]!.checks;
    expect(checks.map((c) => c.id)).toEqual(["case:slow/contains#0@1", "case:slow/contains#0@2"]);
    expect(checks.map((c) => c.details?.attempt)).toEqual([1, 2]);
    expect(checks.every((c) => c.status === "error")).toBe(true);
  }, 20_000);
});
