// A run has no score when no check ran or when every check that ran has weight 0. The failure reason says which, so a
// suite of weight-0 checks does not claim that nothing ran.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { runSuite } from "../src/runner.ts";
import { noScoreReason, summarise } from "../src/score.ts";
import type { CheckResult, SuiteConfig } from "../src/types.ts";

const NOTHING_RAN = "no checks ran, so there is no score";
const ALL_WEIGHT_ZERO = "every check that ran has weight 0, so there is no score";

const check = (status: CheckResult["status"], weight: number): CheckResult => ({ id: `c-${status}-${weight}`, kind: "contains", status, score: status === "pass" ? 1 : 0, weight, judged: false, message: "" });

describe("noScoreReason", () => {
  it("says no checks ran when there were none", () => {
    expect(noScoreReason(summarise([]))).toBe(NOTHING_RAN);
  });

  it("says no checks ran when every check was skipped, whatever its weight", () => {
    expect(noScoreReason(summarise([check("skipped", 1), check("skipped", 0)]))).toBe(NOTHING_RAN);
  });

  it("says every check that ran has weight 0 when checks passed, failed or errored with weight 0", () => {
    for (const status of ["pass", "fail", "error"] as const) {
      expect(noScoreReason(summarise([check(status, 0)])), status).toBe(ALL_WEIGHT_ZERO);
    }
  });

  it("says so too when the only weighted checks were skipped", () => {
    expect(noScoreReason(summarise([check("pass", 0), check("skipped", 2)]))).toBe(ALL_WEIGHT_ZERO);
  });
});

describe("runSuite with every check at weight 0", () => {
  const config: SuiteConfig = {
    version: 1,
    name: "core",
    threshold: 0.5,
    cases: [{ id: "a", input: "", output: "hello", assert: [{ type: "contains", value: "hello", weight: 0 }, { type: "contains", value: "bye", weight: 0 }] }],
  };

  it("fails with no score, and says that the checks ran with weight 0", async () => {
    const r = await runSuite(config, { cwd: tmpdir() });
    expect(r.summary.overall).toBeNull();
    expect(r.summary.counts).toEqual({ pass: 1, fail: 1, skipped: 0, error: 0 });
    expect(r.passed).toBe(false);
    expect(r.failureReasons).toEqual([ALL_WEIGHT_ZERO]);
  });

  it("prints the reason in the console summary of markscheme run (the reviewer's repro)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-weight-zero-"));
    writeFileSync(
      join(dir, "markscheme.yml"),
      "name: core\nthreshold: 0.5\ncases:\n  - id: a\n    input: hi\n    output: hello\n    assert:\n      - { type: contains, value: hello, weight: 0 }\n      - { type: contains, value: bye, weight: 0 }\n",
    );
    const out: string[] = [];
    const code = await main(["run", "--out", "o"], { stdout: (t) => void out.push(t), stderr: () => {}, env: {}, cwd: dir });
    expect(code).toBe(1);
    expect(out.join("")).toContain(`  - ${ALL_WEIGHT_ZERO}\n`);
    expect(out.join("")).not.toContain(NOTHING_RAN);
  });
});
