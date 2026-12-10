// pass^k leaves out a case that ran once or has no scored attempt. So the pass-hat-k action output is written only
// when pass^k covers every case, and is empty with a warning otherwise: a workflow that gates on it must not pass a
// suite whose single-run case always fails. The console reliability line says how many cases pass^k covers.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { main } from "../src/cli.ts";
import { passHatKFallback, passHatKGap, reliabilityLines } from "../src/score.ts";
import type { RunResult } from "../src/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The reviewer's repro: `good` passes on all 3 attempts, `bad` ran once and fails. */
const PARTIAL = `name: phk
threshold: 0
repeat: 3
run:
  command: "cat"
cases:
  - id: good
    input: "yes"
    assert: [{ type: contains, value: "yes" }]
  - id: bad
    input: "no"
    repeat: 1
    assert: [{ type: contains, value: "yes" }]
`;

/** Both cases ran 3 times; `bad` fails every attempt. */
const COVERED = PARTIAL.replace("    repeat: 1\n", "");

const GAP = "pass^3 covers only 1 of 2 cases (the others ran once or have no scored attempt)";
const WARNING = `markscheme: warning: the pass-hat-k output is empty: ${GAP}. Set repeat on the suite, not on single cases, to set it\n`;

function project(suite: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ms-phk-"));
  writeFileSync(join(dir, "markscheme.yml"), suite);
  writeFileSync(join(dir, "gho"), "");
  return dir;
}

/** Runs markscheme run in-process with GITHUB_OUTPUT set; returns the outputs file, stdout and stderr. */
async function runWithOutputs(suite: string): Promise<{ outputs: string; stdout: string; stderr: string; run: RunResult }> {
  const dir = project(suite);
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: { GITHUB_OUTPUT: join(dir, "gho") }, cwd: dir };
  await main(["run", "--out", "out"], io);
  const run = JSON.parse(readFileSync(join(dir, "out/results.json"), "utf8")) as RunResult;
  return { outputs: readFileSync(join(dir, "gho"), "utf8"), stdout: out.join(""), stderr: err.join(""), run };
}

describe("the pass-hat-k output", () => {
  it("is empty, with a warning, when a case ran once (the reviewer's repro)", async () => {
    const { outputs, stderr, run } = await runWithOutputs(PARTIAL);
    expect(run.reliability).toMatchObject({ k: 3, cases: 1, passHatK: 1 });
    expect(outputs).toContain("\npass-hat-k=\nrepeat=3\n");
    expect(outputs).not.toMatch(/pass-hat-k=\d/);
    expect(stderr).toContain(WARNING);
  });

  it("is pass^k, with no warning, when it covers every case", async () => {
    const { outputs, stderr } = await runWithOutputs(COVERED);
    expect(outputs).toContain("\npass-hat-k=0.5\nrepeat=3\n");
    expect(stderr).not.toContain("pass-hat-k");
  });

  it("is not written, and nothing is said, for a run with no repeat", async () => {
    const { outputs, stderr } = await runWithOutputs(PARTIAL.replace("repeat: 3\n", ""));
    expect(outputs).not.toContain("pass-hat-k");
    expect(stderr).not.toContain("pass-hat-k");
  });

  it("reaches the action's outputs through the Run suite step (fake node that runs the real CLI)", () => {
    const action = parse(readFileSync(join(ROOT, "action.yml"), "utf8")) as { runs: { steps: Array<{ name?: string; run?: string }> } };
    const script = action.runs.steps.find((s) => s.name === "Run suite")?.run as string;
    const dir = project(PARTIAL);
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin/node"), `#!/usr/bin/env bash\nexec "${process.execPath}" "$@"\n`);
    chmodSync(join(dir, "bin/node"), 0o755);
    const env = {
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      GITHUB_OUTPUT: join(dir, "gho"),
      MS_MODE: "run",
      MS_CONFIG: "markscheme.yml",
      MS_JUDGE: "",
      MS_REQUIRE_JUDGE: "false",
      MS_DEFER_JUDGE: "false",
      MS_REPEAT: "",
      MS_ACTION_PATH: ROOT,
    };
    const r = spawnSync("bash", ["-c", script], { cwd: dir, env, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain(WARNING);
    const outputs = readFileSync(join(dir, "gho"), "utf8");
    expect(outputs).toContain("score=0.75\npassed=true\njudge-skipped=0\npass-hat-k=\nrepeat=3\nexit-code=0\n");
  });
});

describe("passHatKGap and the console line", () => {
  it("says how many cases pass^k covers, and is null when it covers all or there is no pass^k", async () => {
    const partial = (await runWithOutputs(PARTIAL)).run;
    expect(passHatKGap(partial)).toBe(GAP);
    expect(passHatKGap((await runWithOutputs(COVERED)).run)).toBeNull();
    expect(passHatKGap((await runWithOutputs(PARTIAL.replace("repeat: 3\n", ""))).run)).toBeNull();
    expect(passHatKFallback({ ...partial, badgeMetric: "pass_hat_k" })).toBe(
      `badge: pass_hat_k, but ${GAP}, so the badge shows the overall score. Set repeat on the suite to show pass^k`,
    );
  });

  it("adds the coverage to the reliability line only when pass^k leaves a case out", async () => {
    const { stdout, run } = await runWithOutputs(PARTIAL);
    const line = "pass@3 100%, pass^3 100% (over 1 of 2 cases; the others ran once or have no scored attempt); pass rate";
    expect(reliabilityLines(run)[0]).toContain(line);
    expect(stdout).toContain(line);
    expect(reliabilityLines((await runWithOutputs(COVERED)).run)[0]).toContain("pass@3 50%, pass^3 50%; pass rate");
  });
});
