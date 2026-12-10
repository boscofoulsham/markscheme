// The three-job template (examples/workflows/agent-repo-v2.yml) end to end, as the action runs it, on a suite whose
// agent writes its own trace files (examples/traces-agent). The eval job runs the action's "Run suite" script in mode
// run with defer-judge. Only the files on the action's upload list are copied into a fresh copy of the suite folder,
// as the judge job's checkout and download would leave them. Then the same script runs in mode rejudge there.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { RunResult } from "../src/types.ts";

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}
interface Job {
  needs?: string;
  permissions?: Record<string, string>;
  steps: Step[];
}

const ROOT = new URL("../", import.meta.url).pathname;
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const action = parse(read("action.yml")) as { runs: { steps: Step[] } };
const step = (name: string) => action.runs.steps.find((s) => s.name === name) as Step;
const EXAMPLE = join(ROOT, "examples/traces-agent");
const FIXTURE_JUDGE = `mock:${join(ROOT, "evals/self/fixtures/rubric-pass.json")}`;
const WORKDIR_PREFIX = "${{ inputs.working-directory }}/";

/** A path line that only one mode uploads: ${{ inputs.mode == '<mode>' && format('{0}/<path>', inputs.working-directory) || '' }}. */
const MODE_ONLY_LINE = /^\$\{\{ inputs\.mode == '(\w+)' && format\('\{0\}\/([^']+)', inputs\.working-directory\) \|\| '' \}\}$/;

/**
 * The paths the action uploads in `mode`, relative to its working-directory, in the order action.yml lists them. A
 * line for another mode evaluates to an empty line, which the upload ignores.
 */
function uploadList(mode: "run" | "rejudge" = "run"): string[] {
  const lines = (step("Upload results").with?.path ?? "").split("\n").filter((l) => l.trim() !== "");
  return lines.flatMap((l) => {
    const modeOnly = MODE_ONLY_LINE.exec(l.trim());
    if (modeOnly !== null) return modeOnly[1] === mode ? [modeOnly[2] as string] : [];
    expect(l.startsWith(WORKDIR_PREFIX), l).toBe(true);
    return [l.slice(WORKDIR_PREFIX.length)];
  });
}

/** Copies what the artefact would carry from one working directory to another (missing files are ignored, as the action's if-no-files-found: ignore does). */
function carryArtefact(from: string, to: string, paths: string[]): void {
  for (const rel of paths) {
    const source = join(from, rel);
    if (!existsSync(source)) continue;
    mkdirSync(dirname(join(to, rel)), { recursive: true });
    cpSync(source, join(to, rel), { recursive: statSync(source).isDirectory() });
  }
}

/**
 * Runs the action's "Run suite" script with the real CLI, as the composite action would in `workdir`. The script
 * always ends with 0, so the later steps still run; markscheme's own exit code is the exit-code output.
 */
function runSuiteStep(workdir: string, env: Record<string, string>): { exitCode: string | undefined; stdout: string; outputs: string } {
  const out = join(workdir, "..", `github-output-${env.MS_MODE}`);
  writeFileSync(out, "");
  const base = { MS_CONFIG: "markscheme.yml", MS_JUDGE: "", MS_REQUIRE_JUDGE: "false", MS_DEFER_JUDGE: "false", MS_REPEAT: "", MS_ACTION_PATH: ROOT };
  const r = spawnSync("bash", ["-c", step("Run suite").run as string], {
    cwd: workdir,
    env: { PATH: process.env.PATH, HOME: workdir, GITHUB_OUTPUT: out, ...base, ...env },
    encoding: "utf8",
  });
  expect(r.status, r.stderr).toBe(0);
  const outputs = readFileSync(out, "utf8");
  return { exitCode: /^exit-code=(\d+)$/m.exec(outputs)?.[1], stdout: r.stdout, outputs };
}

/** A fresh copy of the example suite, as a checkout would give it, with the suite file at `suitePath`. */
function checkout(parent: string, name: string, suitePath: string): string {
  const workdir = join(parent, name);
  const suiteDir = dirname(join(workdir, suitePath));
  mkdirSync(suiteDir, { recursive: true });
  for (const file of ["agent.mjs", "markscheme.yml"]) cpSync(join(EXAMPLE, file), join(suiteDir, file));
  return workdir;
}

/** Runs the eval job, carries the given artefact list to a fresh judge folder, and rejudges there. */
function templateFlow(paths: string[], suitePath = "markscheme.yml") {
  const parent = mkdtempSync(join(tmpdir(), "ms-template-flow-"));
  const evalDir = checkout(parent, "eval", suitePath);
  const evalRun = runSuiteStep(evalDir, { MS_MODE: "run", MS_CONFIG: suitePath, MS_DEFER_JUDGE: "true", MS_REPEAT: "2" });
  const judgeDir = checkout(parent, "judge", suitePath);
  carryArtefact(evalDir, judgeDir, paths);
  const rejudge = runSuiteStep(judgeDir, { MS_MODE: "rejudge", MS_CONFIG: suitePath, MS_JUDGE: FIXTURE_JUDGE, MS_REQUIRE_JUDGE: "true", MS_REPEAT: "2" });
  const results = JSON.parse(readFileSync(join(judgeDir, ".markscheme/results.json"), "utf8")) as RunResult;
  const trajectory = results.cases.flatMap((c) => c.checks).filter((ch) => ch.kind.startsWith("tool-"));
  return { evalDir, evalRun, rejudge, results, trajectory };
}

describe("action.yml upload list", () => {
  it("carries the trace folder, keeps every path under .markscheme and includes hidden files", () => {
    const paths = uploadList();
    expect(paths).toContain(".markscheme/traces/");
    for (const p of [...paths, ...uploadList("rejudge")]) expect(p.startsWith(".markscheme/"), p).toBe(true);
    expect(step("Upload results").with?.["include-hidden-files"]).toBe(true);
    expect(step("Upload results").with?.["if-no-files-found"]).toBe("ignore");
  });

  it("uploads the trace folder only in mode run, which the judge job needs it from", () => {
    expect(uploadList("rejudge")).not.toContain(".markscheme/traces/");
    expect(uploadList("rejudge")).toEqual(uploadList("run").filter((p) => p !== ".markscheme/traces/"));
    expect(step("Upload results").if).toBe("always() && inputs.mode != 'publish'");
  });
});

describe("three-job flow with traces the agent wrote", () => {
  it("rejudge in a fresh folder reads every trace file again from the artefact and passes", () => {
    const { evalDir, evalRun, rejudge, results, trajectory } = templateFlow(uploadList());
    expect(evalRun.exitCode, evalRun.stdout).toBe("0");
    expect(evalRun.stdout).toContain("DEFERRED (not judged yet)");
    expect(existsSync(join(evalDir, ".markscheme/traces"))).toBe(true);
    expect(rejudge.exitCode, rejudge.stdout).toBe("0");
    expect(rejudge.stdout).toContain("checked 12 other checks again on the stored outputs\n");
    expect(rejudge.stdout).not.toContain("could not be checked again");
    expect(rejudge.outputs).toContain("passed=true\n");
    expect(rejudge.outputs).toContain("judge-skipped=0\n");
    expect(results.summary.counts).toEqual({ pass: 14, fail: 0, skipped: 0, error: 0 });
    // 2 cases x 2 trajectory checks x 2 attempts, each evaluated again on the agent's own trace file.
    expect(trajectory).toHaveLength(8);
    expect(trajectory.every((ch) => ch.status === "pass")).toBe(true);
    expect(results.cases.map((c) => c.traceFiles)).toEqual([
      [".markscheme/traces/track-2bb8bf7259c4/1/agent.jsonl", ".markscheme/traces/track-2bb8bf7259c4/2/agent.jsonl"],
      [".markscheme/traces/redirect-093452239d0e/1/agent.jsonl", ".markscheme/traces/redirect-093452239d0e/2/agent.jsonl"],
    ]);
  });

  it("also works with the suite file in a subfolder, where trace paths are stored relative to .markscheme", () => {
    const { rejudge, results, trajectory } = templateFlow(uploadList(), "evals/markscheme.yml");
    expect(rejudge.exitCode, rejudge.stdout).toBe("0");
    expect(results.cases[0]?.traceFiles?.[0]).toBe("traces/track-2bb8bf7259c4/1/agent.jsonl");
    expect(trajectory.every((ch) => ch.status === "pass")).toBe(true);
  });

  it("without the trace folder in the artefact, every trajectory check is an error and the job fails", () => {
    const { rejudge, trajectory } = templateFlow(uploadList().filter((p) => p !== ".markscheme/traces/"));
    expect(rejudge.exitCode).toBe("1");
    expect(rejudge.stdout).toContain("8 could not be checked again");
    expect(trajectory).toHaveLength(8);
    expect(trajectory.every((ch) => ch.status === "error")).toBe(true);
  });

  it("rejudge does not read a trace file the artefact placed outside the suite and results folders", () => {
    const parent = mkdtempSync(join(tmpdir(), "ms-template-outside-"));
    const evalDir = checkout(parent, "eval", "markscheme.yml");
    expect(runSuiteStep(evalDir, { MS_MODE: "run", MS_DEFER_JUDGE: "true" }).exitCode).toBe("0");
    const judgeDir = checkout(parent, "judge", "markscheme.yml");
    carryArtefact(evalDir, judgeDir, uploadList());
    // A forged results.json points a trace at a file beside the checkout, which the agent cannot have been allowed to name.
    writeFileSync(join(parent, "elsewhere.jsonl"), readFileSync(join(evalDir, ".markscheme/traces/track-2bb8bf7259c4/1/agent.jsonl")));
    const resultsPath = join(judgeDir, ".markscheme/results.json");
    writeFileSync(resultsPath, readFileSync(resultsPath, "utf8").replaceAll(".markscheme/traces/track-2bb8bf7259c4/1/agent.jsonl", "../elsewhere.jsonl"));
    const rejudge = runSuiteStep(judgeDir, { MS_MODE: "rejudge", MS_JUDGE: FIXTURE_JUDGE });
    expect(rejudge.exitCode).toBe("1");
    expect(rejudge.stdout).toContain('the stored trace file "../elsewhere.jsonl" is not a trace file inside the suite folder or the results folder');
  });
});

describe("the template and the CI job download the artefact where rejudge reads it", () => {
  const markscheme = (job: Job) => job.steps.filter((s) => s.uses?.startsWith("boscofoulsham/markscheme@") || s.uses === "./");
  const download = (job: Job) => job.steps.find((s) => s.uses?.startsWith("actions/download-artifact"))?.with;
  const workdir = (s: Step | undefined) => s?.with?.["working-directory"] ?? ".";

  it("examples/workflows/agent-repo-v2.yml: the judge job downloads to .markscheme under the eval job's working-directory", () => {
    const wf = parse(read("examples/workflows/agent-repo-v2.yml")) as { jobs: Record<string, Job> };
    const evalStep = markscheme(wf.jobs.eval as Job)[0];
    const rejudgeStep = markscheme(wf.jobs.judge as Job)[0];
    expect(workdir(evalStep)).toBe(workdir(rejudgeStep));
    expect(download(wf.jobs.judge as Job)).toEqual({ name: evalStep?.with?.["artifact-name"], path: join(workdir(rejudgeStep), ".markscheme") });
  });

  it(".github/workflows/ci.yml runs the flow in two jobs, with a fresh checkout and no key", () => {
    const ci = parse(read(".github/workflows/ci.yml")) as { jobs: Record<string, Job> };
    const evalJob = ci.jobs["template-eval"] as Job;
    const judgeJob = ci.jobs["template-judge"] as Job;
    expect(judgeJob.needs).toBe("template-eval");
    const [evalStep] = markscheme(evalJob);
    const [rejudgeStep] = markscheme(judgeJob);
    expect(evalStep?.with).toMatchObject({ mode: "run", "working-directory": "examples/traces-agent", "defer-judge": "true" });
    expect(rejudgeStep?.with).toMatchObject({ mode: "rejudge", "working-directory": "examples/traces-agent", "require-judge": "true" });
    expect(rejudgeStep?.with?.judge?.startsWith("mock:")).toBe(true);
    expect(download(judgeJob)).toEqual({ name: evalStep?.with?.["artifact-name"], path: "examples/traces-agent/.markscheme" });
    for (const job of [evalJob, judgeJob]) {
      expect(JSON.stringify(job)).not.toContain("secrets.");
      expect(job.permissions).toEqual({ contents: "read" });
      expect(job.steps[0]?.uses?.startsWith("actions/checkout")).toBe(true);
      expect(job.steps[0]?.with?.["persist-credentials"]).toBe(false);
    }
    // The judge job's checkout must not already hold results: they can only come from the artefact.
    expect(judgeJob.steps[1]?.run).toBe("test ! -e examples/traces-agent/.markscheme");
  });

  it("the example agent writes its trace where markscheme tells it to", () => {
    expect(read("examples/traces-agent/agent.mjs")).toContain("process.env.MARKSCHEME_TRACES_DIR");
    expect(read("src/runner.ts")).toContain("env.MARKSCHEME_TRACES_DIR = traceDir;");
    expect(() => execFileSync("node", ["--check", join(EXAMPLE, "agent.mjs")])).not.toThrow();
  });
});
