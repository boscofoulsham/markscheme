// The live-judge workflow holds the API key, so it must never run on pull requests, never run agent code, read
// the key only through env, and skip (not fail) when the secret is missing.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
}
interface Workflow {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, { env?: Record<string, string>; steps: Step[] }>;
}

const text = readFileSync(".github/workflows/live-judge.yml", "utf8");
const wf = parse(text) as Workflow;
const job = wf.jobs.calibrate!;

describe("live-judge workflow", () => {
  it("runs only on manual dispatch and pushes to main, never on pull requests", () => {
    expect(Object.keys(wf.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect((wf.on.push as { branches: string[] }).branches).toEqual(["main"]);
    expect(text).not.toMatch(/pull_request/);
  });

  it("has read-only permissions", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
  });

  it("passes the key only through the job env, never into a run script or a with block", () => {
    expect(job.env).toEqual({ ANTHROPIC_API_KEY: "${{ secrets.ANTHROPIC_API_KEY }}" });
    for (const step of job.steps) {
      expect(step.run ?? "").not.toMatch(/\$\{\{/);
      expect(JSON.stringify(step.with ?? {})).not.toMatch(/secrets\./);
    }
  });

  it("skips every later step when the key is missing", () => {
    expect(job.steps[0]!.id).toBe("key");
    for (const step of job.steps.slice(1)) expect(step.if).toBe("steps.key.outputs.present == 'true'");
  });

  it("checks out without persisted credentials and runs only markscheme's own calibrate command", () => {
    const checkout = job.steps.find((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with).toEqual({ "persist-credentials": false });
    const scripts = job.steps.map((s) => s.run ?? "").join("\n");
    expect(scripts).toMatch(/node src\/cli\.ts calibrate/);
    expect(scripts).not.toMatch(/cli\.ts run\b|cli\.ts rejudge|MARKSCHEME_VAR_CMD/);
  });
});
