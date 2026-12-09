// Third security review, item (b): the agent must not get the GitHub Actions file commands (GITHUB_ENV, GITHUB_PATH,
// GITHUB_OUTPUT, GITHUB_STATE, GITHUB_STEP_SUMMARY), through which it could change what later steps run.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runSuite } from "../src/runner.ts";
import { agentEnvironment, isHiddenFromAgent, isRunnerFileCommand, secretValues } from "../src/secrets.ts";
import type { SuiteConfig } from "../src/types.ts";

const FILE_COMMANDS = {
  GITHUB_ENV: "/home/runner/work/_temp/_runner_file_commands/set_env_1",
  GITHUB_PATH: "/home/runner/work/_temp/_runner_file_commands/add_path_1",
  GITHUB_OUTPUT: "/home/runner/work/_temp/_runner_file_commands/set_output_1",
  GITHUB_STATE: "/home/runner/work/_temp/_runner_file_commands/save_state_1",
  GITHUB_STEP_SUMMARY: "/home/runner/work/_temp/_runner_file_commands/step_summary_1",
};
const NAMES = Object.keys(FILE_COMMANDS);
const BASE = { PATH: "/usr/bin:/bin", HOME: "/home/runner", RUNNER_TEMP: "/home/runner/work/_temp", GITHUB_ACTIONS: "true", ...FILE_COMMANDS };

describe("GitHub Actions file commands are kept from the agent", () => {
  it("recognises the five file commands in any case, and nothing else", () => {
    for (const name of NAMES) {
      expect(isRunnerFileCommand(name), name).toBe(true);
      expect(isRunnerFileCommand(name.toLowerCase()), name).toBe(true);
      expect(isHiddenFromAgent(name), name).toBe(true);
    }
    for (const name of ["RUNNER_TEMP", "GITHUB_ACTIONS", "GITHUB_WORKSPACE", "GITHUB_SHA", "GITHUB_ENVIRONMENT", "PATH"]) {
      expect(isRunnerFileCommand(name), name).toBe(false);
    }
  });

  it("removes them in inherit mode and keeps RUNNER_TEMP and the other GITHUB_* settings", () => {
    expect(agentEnvironment(BASE, [], "inherit")).toEqual({ PATH: "/usr/bin:/bin", HOME: "/home/runner", RUNNER_TEMP: "/home/runner/work/_temp", GITHUB_ACTIONS: "true" });
  });

  it("removes them in minimal mode, which keeps only its short list", () => {
    expect(agentEnvironment(BASE, [], "minimal")).toEqual({ PATH: "/usr/bin:/bin", HOME: "/home/runner" });
  });

  it("does not let run.env_passthrough bring them back, in either mode", () => {
    for (const mode of ["inherit", "minimal"] as const) {
      const env = agentEnvironment(BASE, [...NAMES, "RUNNER_TEMP"], mode);
      for (const name of NAMES) expect(env[name], `${mode} ${name}`).toBeUndefined();
      expect(env.RUNNER_TEMP).toBe("/home/runner/work/_temp");
    }
  });

  it("does not redact their values: they are paths, not secrets", () => {
    expect(secretValues(FILE_COMMANDS)).toEqual([]);
  });

  it("an agent run with the default env mode does not see them", async () => {
    const config: SuiteConfig = {
      version: 1,
      name: "file-commands",
      threshold: 0,
      run: { command: "env" },
      cases: [{ id: "c", input: "", assert: [{ type: "contains", value: "MARKSCHEME_CASE_ID=c" }] }],
    };
    const run = await runSuite(config, { cwd: mkdtempSync(join(tmpdir(), "ms-r3-env-")), env: { ...BASE, PATH: process.env.PATH } });
    const output = run.cases[0]?.output ?? "";
    expect(run.cases[0]?.checks[0]?.status).toBe("pass");
    for (const name of NAMES) expect(output, name).not.toContain(`${name}=`);
    expect(output).toContain("RUNNER_TEMP=/home/runner/work/_temp");
  });
});
