// In mode rejudge, the judge job downloads the eval job's artefact into .markscheme, and the agent could have written
// comparison.md and comparison.json there. The Run suite step removes both before rejudge, so the judge job's
// artefact never carries a comparison it did not make, even when the Compare step stops early or does not run.
// The step scripts run with a fake node, as in the other action tests.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  name?: string;
  id?: string;
  run?: string;
}
const action = parse(readFileSync(new URL("../action.yml", import.meta.url), "utf8")) as { runs: { steps: Step[] } };
const runStep = action.runs.steps.find((s) => s.id === "run") as Step;
const compareStep = action.runs.steps.find((s) => s.id === "compare") as Step;

const FORGED_JSON = JSON.stringify({ verdict: "improvement", note: "written by the agent" });
const FORGED_MD = "## Comparison\n\nImprovement (written by the agent)\n";
const RESULTS = JSON.stringify({ schema: "markscheme.run/v1", note: "from the eval job" });

/** A job folder holding the eval job's artefact, with the agent's comparison files in it, and a fake node. */
function job(nodeExit: number) {
  const dir = mkdtempSync(join(tmpdir(), "ms-stale-comparison-"));
  const cwd = join(dir, "job");
  mkdirSync(join(cwd, ".markscheme"), { recursive: true });
  writeFileSync(join(cwd, ".markscheme/results.json"), RESULTS);
  writeFileSync(join(cwd, ".markscheme/comparison.json"), FORGED_JSON);
  writeFileSync(join(cwd, ".markscheme/comparison.md"), FORGED_MD);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // The fake node records its arguments and exits with the given code, writing nothing, as a refused rejudge does.
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >> "${join(dir, "args")}"\nexit ${nodeExit}\n`);
  chmodSync(join(bin, "node"), 0o755);
  const out = join(dir, "out");
  writeFileSync(out, "");
  const env = { PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: out, MS_ACTION_PATH: "/action" };
  const step = (script: string, extra: Record<string, string>) => spawnSync("bash", ["-c", script], { cwd, encoding: "utf8", env: { ...env, ...extra } });
  const has = (name: string) => existsSync(join(cwd, ".markscheme", name));
  return { cwd, dir, step, has, outputs: () => readFileSync(out, "utf8") };
}

const RUN_ENV = { MS_CONFIG: "markscheme.yml", MS_JUDGE: "", MS_REQUIRE_JUDGE: "false", MS_DEFER_JUDGE: "false", MS_REPEAT: "" };
const COMPARE_ENV = { MS_COMPARE_TO: "baseline.json", MS_FAIL_POLICY: "none", MS_ALLOW_MISSING: "false", MS_ALLOW_SKIPPED: "false", MS_BADGE_BRANCH: "badges", MS_TOKEN: "unused" };

describe("mode rejudge removes comparison files from the eval job's artefact", () => {
  it("removes them before rejudge runs, and leaves results.json for rejudge to read", () => {
    const j = job(0);
    const r = j.step(runStep.run as string, { ...RUN_ENV, MS_MODE: "rejudge" });
    expect(r.status, r.stderr).toBe(0);
    expect(j.has("comparison.json")).toBe(false);
    expect(j.has("comparison.md")).toBe(false);
    expect(readFileSync(join(j.cwd, ".markscheme/results.json"), "utf8")).toBe(RESULTS);
    expect(readFileSync(join(j.dir, "args"), "utf8")).toContain("rejudge\n");
  });

  it("leaves none when rejudge refuses the results and the Compare step stops early", () => {
    const j = job(2);
    j.step(runStep.run as string, { ...RUN_ENV, MS_MODE: "rejudge" });
    expect(j.outputs()).toContain("exit-code=2\n");
    const compared = j.step(compareStep.run as string, { ...COMPARE_ENV, MS_MODE: "rejudge", MS_RUN_EXIT: "2" });
    expect(compared.status).toBe(0);
    expect(compared.stdout).toContain("::warning::markscheme rejudge wrote no judged results (exit code 2), so the comparison was skipped.");
    expect(j.has("comparison.json")).toBe(false);
    expect(j.has("comparison.md")).toBe(false);
  });

  it("leaves none when the Compare step skips for want of a baseline (the first run)", () => {
    const j = job(0);
    j.step(runStep.run as string, { ...RUN_ENV, MS_MODE: "rejudge" });
    const compared = j.step(compareStep.run as string, { ...COMPARE_ENV, MS_MODE: "rejudge", MS_RUN_EXIT: "0" });
    expect(compared.stdout).toContain("::warning::Baseline file baseline.json was not found, so the comparison was skipped.");
    expect(j.has("comparison.json")).toBe(false);
    expect(j.has("comparison.md")).toBe(false);
  });

  it("takes the files out of .markscheme only, and only these two", () => {
    expect(runStep.run).toContain("rm -f .markscheme/comparison.md .markscheme/comparison.json\n");
    expect((runStep.run as string).match(/rm /g)).toHaveLength(1);
  });
});
