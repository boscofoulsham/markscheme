// The action in mode rejudge: the repeat input reaches markscheme rejudge, an exit code of 2 (results refused or a
// setting wrong) gets its own error line, and the input and output descriptions say what the code does. Also the
// self-eval workflow, which publishes only once the eval job wrote its results.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}
interface Job {
  needs?: string;
  if?: string;
  outputs?: Record<string, string>;
  steps: Step[];
}

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const action = parse(read("action.yml")) as {
  inputs: Record<string, { description: string }>;
  outputs: Record<string, { description: string }>;
  runs: { steps: Step[] };
};
const step = (name: string) => action.runs.steps.find((s) => s.name === name) as Step;

/** Runs the "Run suite" script with a fake node that records its arguments. */
function runSuite(env: Record<string, string>): { args: string[]; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), "ms-action-rejudge-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin/node"), `#!/usr/bin/env bash\nshift\nprintf '%s\\n' "$@" > "${join(dir, "args")}"\n`);
  chmodSync(join(dir, "bin/node"), 0o755);
  writeFileSync(join(dir, "out"), "");
  const base = { MS_MODE: "rejudge", MS_CONFIG: "markscheme.yml", MS_JUDGE: "", MS_REQUIRE_JUDGE: "false", MS_DEFER_JUDGE: "false", MS_REPEAT: "", MS_ACTION_PATH: "/action" };
  const stdout = execFileSync("bash", ["-c", step("Run suite").run as string], {
    cwd: dir,
    env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, GITHUB_OUTPUT: join(dir, "out"), ...base, ...env },
    encoding: "utf8",
  });
  return { args: readFileSync(join(dir, "args"), "utf8").trim().split("\n"), stdout };
}

/** Runs the final "Fail if the suite did not pass" script. */
function failStep(env: Record<string, string>): { status: number | null; stdout: string } {
  const base = { MS_MODE: "run", MS_EXIT_CODE: "0", MS_COMPARE_EXIT: "", MS_FAIL_POLICY: "none" };
  const r = spawnSync("bash", ["-c", step("Fail if the suite did not pass").run as string], { env: { PATH: process.env.PATH, ...base, ...env }, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout };
}

describe("mode rejudge and repeat", () => {
  it("passes the repeat input to markscheme rejudge as --repeat", () => {
    const { args, stdout } = runSuite({ MS_REPEAT: "5" });
    expect(args).toEqual(["rejudge", "--results", ".markscheme/results.json", "--config", "markscheme.yml", "--out", ".markscheme", "--repeat", "5"]);
    expect(stdout).toBe("");
  });

  it("passes no --repeat when the input is empty", () => {
    expect(runSuite({}).args).not.toContain("--repeat");
  });

  it("hands the value over as one argument, never as shell text", () => {
    expect(runSuite({ MS_REPEAT: "3; touch pwned" }).args.slice(-2)).toEqual(["--repeat", "3; touch pwned"]);
  });

  it("reaches the script only through env", () => {
    expect(step("Run suite").env?.MS_REPEAT).toBe("${{ inputs.repeat }}");
    expect(action.inputs.repeat?.description).toContain("In mode rejudge it is passed to markscheme rejudge, which refuses results from a run with a different repeat.");
  });
});

describe("the final step's message", () => {
  it("says that rejudge refused the results when it exits 2", () => {
    const r = failStep({ MS_MODE: "rejudge", MS_EXIT_CODE: "2" });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe(
      "::error::markscheme rejudge refused the results (exit code 2). results.json did not match the suite file or was refused, or a setting is wrong. No judged results were written: the Run suite step log says why.\n",
    );
    expect(step("Fail if the suite did not pass").env?.MS_MODE).toBe("${{ inputs.mode }}");
  });

  it("keeps the general message for a failed rejudge gate and for mode run", () => {
    for (const [mode, code] of [["rejudge", "1"], ["run", "2"], ["run", "1"]]) {
      const r = failStep({ MS_MODE: mode as string, MS_EXIT_CODE: code as string });
      expect(r.status, `${mode} ${code}`).toBe(1);
      expect(r.stdout, `${mode} ${code}`).toBe(`::error::markscheme did not pass (exit code ${code}). See the job summary.\n`);
    }
  });

  it("passes when markscheme passed", () => {
    expect(failStep({ MS_MODE: "rejudge", MS_EXIT_CODE: "0" })).toEqual({ status: 0, stdout: "" });
  });
});

describe("descriptions match the code", () => {
  it("mode rejudge says it checks other checks again and reads trace and calibration files", () => {
    for (const text of [action.inputs.mode?.description, read("action.yml").split("\nauthor:")[0]]) {
      expect(text).toContain("checks every other check again on the stored outputs");
      expect(text).toContain(".markscheme/traces/");
      expect(text).toContain("calibration file");
    }
    expect(read("action.yml")).not.toContain("the suite file is only read, for the rubric text and the threshold");
  });

  it("compare-to says to set it only in mode rejudge for an agent you do not trust, and what fails the step", () => {
    const text = action.inputs["compare-to"]?.description;
    expect(text).toContain("For an agent you do not trust, set compare-to only in mode rejudge");
    expect(text).toContain("An invalid badge-branch name is a warning too.");
    expect(text).toContain('Under fail-on-regression "significant" or "any", a badge branch that exists but cannot be read, or an invalid name, fails the step instead.');
  });

  it("pass-hat-k says when it is the share of cases that passed on every attempt", () => {
    expect(action.outputs["pass-hat-k"]?.description).toContain("when every case has the same number of scored attempts");
  });
});

describe(".github/workflows/self-eval.yml", () => {
  const wf = parse(read(".github/workflows/self-eval.yml")) as { jobs: Record<string, Job> };

  it("publishes only when the eval job wrote its results, as the template does", () => {
    const evalJob = wf.jobs.eval as Job;
    expect(evalJob.steps.find((s) => s.uses === "./")?.id).toBe("eval");
    expect(evalJob.outputs).toEqual({ "results-written": "${{ steps.eval.outputs.judge-skipped != '' }}" });
    expect(wf.jobs.publish?.if).toBe("${{ !cancelled() && needs.eval.outputs.results-written == 'true' }}");
  });
});
