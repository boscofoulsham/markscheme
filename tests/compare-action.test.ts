import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Action {
  inputs: Record<string, { default?: string; description?: string }>;
  outputs: Record<string, { value: string }>;
  runs: { steps: { name?: string; id?: string; run?: string; shell?: string; if?: string; env?: Record<string, string>; with?: Record<string, string> }[] };
}

const action = parse(readFileSync(new URL("../action.yml", import.meta.url), "utf8")) as Action;

// The v1 contract: these must keep their names and defaults, so @v2 users with v1-style workflows see the same behaviour.
const V1_INPUTS: Record<string, string> = {
  config: "markscheme.yml",
  "working-directory": ".",
  judge: "",
  "require-judge": "false",
  "publish-badge": "false",
  "badge-branch": "badges",
  "node-version": "22",
  "artifact-name": "markscheme-results",
  "github-token": "${{ github.token }}",
};

describe("action.yml", () => {
  it.each(Object.entries(V1_INPUTS))("keeps the v1 input %s with its default", (name, def) => {
    expect(action.inputs[name]?.default).toBe(def);
  });

  it("keeps the v1 outputs", () => {
    expect(action.outputs.score?.value).toBe("${{ steps.run.outputs.score }}");
    expect(action.outputs.passed?.value).toBe("${{ steps.run.outputs.passed }}");
    expect(action.outputs["judge-skipped"]?.value).toBe("${{ steps.run.outputs.judge-skipped }}");
  });

  it("adds the v2 inputs and outputs with safe defaults", () => {
    expect(action.inputs.repeat?.default).toBe("");
    expect(action.inputs["compare-to"]?.default).toBe("");
    expect(action.inputs["fail-on-regression"]?.default).toBe("none");
    expect(action.outputs["pass-hat-k"]?.value).toBe("${{ steps.run.outputs.pass-hat-k }}");
    expect(action.outputs["comparison-verdict"]?.value).toBe("${{ steps.compare.outputs.verdict }}");
  });

  it("never interpolates inputs or other expressions inside a run script", () => {
    const scripts = action.runs.steps.filter((s) => s.run !== undefined);
    expect(scripts.length).toBeGreaterThan(3);
    for (const step of scripts) expect(step.run, step.name).not.toMatch(/\$\{\{/);
  });

  it("passes inputs to scripts only through env", () => {
    const run = action.runs.steps.find((s) => s.id === "run");
    expect(run?.env?.MS_REPEAT).toBe("${{ inputs.repeat }}");
    const compare = action.runs.steps.find((s) => s.id === "compare");
    expect(compare?.env?.MS_COMPARE_TO).toBe("${{ inputs.compare-to }}");
    expect(compare?.env?.MS_FAIL_POLICY).toBe("${{ inputs.fail-on-regression }}");
  });

  it("uploads the report and comparison, and publishes results.json beside the badge", () => {
    const upload = action.runs.steps.find((s) => s.name === "Upload results");
    expect(upload?.with?.path).toContain(".markscheme/report.html");
    expect(upload?.with?.path).toContain(".markscheme/comparison.md");
    const publish = action.runs.steps.find((s) => s.name === "Publish badge");
    expect(publish?.run).toContain("results.json");
  });

  it("runs the comparison before the upload and the final failure check", () => {
    const names = action.runs.steps.map((s) => s.name);
    const at = (n: string) => names.indexOf(n);
    expect(at("Compare with baseline")).toBeGreaterThan(at("Run suite"));
    expect(at("Compare with baseline")).toBeLessThan(at("Upload results"));
    expect(at("Upload results")).toBeLessThan(at("Fail if the suite did not pass"));
  });

  it("has shell scripts that parse", () => {
    for (const step of action.runs.steps.filter((s) => s.run !== undefined && s.shell === "bash")) {
      expect(() => execFileSync("bash", ["-n"], { input: step.run }), step.name).not.toThrow();
    }
  });
});

describe("examples/workflows/agent-repo-v2.yml", () => {
  const wf = parse(readFileSync(new URL("../examples/workflows/agent-repo-v2.yml", import.meta.url), "utf8")) as {
    permissions: Record<string, string>;
    jobs: Record<string, { permissions?: Record<string, string>; steps: { uses?: string; with?: Record<string, string> }[] }>;
  };
  it("is read-only by default and writes only in the publish job", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(wf.jobs.eval?.permissions).toEqual({ contents: "read" });
    expect(wf.jobs.judge?.permissions).toEqual({ contents: "read" });
    expect(wf.jobs.publish?.permissions).toEqual({ contents: "write" });
  });
  it("uses the v2 action with repeat, badge comparison and a significance gate", () => {
    const run = wf.jobs.eval?.steps.find((s) => s.uses?.startsWith("boscofoulsham/markscheme@v2"));
    expect(run?.with).toMatchObject({ repeat: "3", "defer-judge": "true" });
    const judge = wf.jobs.judge?.steps.find((s) => s.uses?.startsWith("boscofoulsham/markscheme@v2"));
    expect(judge?.with).toMatchObject({ mode: "rejudge", "compare-to": "${{ github.event_name == 'pull_request' && 'badge-branch' || '' }}", "fail-on-regression": "significant" });
    expect(judge?.with?.["require-judge"]).toBe("${{ github.event_name == 'push' }}");
  });
});

describe("examples/compare", () => {
  it("the shipped files match what the generator writes", () => {
    const before = ["baseline", "candidate", "candidate-bad"].map((n) => readFileSync(new URL(`../examples/compare/${n}.json`, import.meta.url), "utf8"));
    execFileSync("node", [new URL("../examples/compare/make-examples.mjs", import.meta.url).pathname]);
    const after = ["baseline", "candidate", "candidate-bad"].map((n) => readFileSync(new URL(`../examples/compare/${n}.json`, import.meta.url), "utf8"));
    expect(after).toEqual(before);
  });
});
