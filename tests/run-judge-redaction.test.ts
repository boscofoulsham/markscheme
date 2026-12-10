// The judge in `markscheme run` gets the agent's output redacted exactly as results.json stores it (redactText with
// the secretValues of the run's environment), so a secret the agent printed never goes to a judge API, and run and
// rejudge send the judge the same text. Deterministic checks in the run still read the output as the agent printed it.
// A fixed `output:` comes from the suite file and rejudge judges the suite's own copy, so it is sent as it is in both.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, writeResults } from "../src/cli.ts";
import { loadSuite } from "../src/config.ts";
import { rejudgeRun } from "../src/rejudge/index.ts";
import { judgeOutput, runSuite } from "../src/runner.ts";
import { redactText, secretValues } from "../src/secrets.ts";
import type { CliIo, Judge, JudgeRequest, RunResult } from "../src/types.ts";

/** A judge that passes every rubric and records the material (the user message) of every request it gets. */
function capturingJudge(): Judge & { inputs: string[] } {
  const inputs: string[] = [];
  return {
    id: "mock:capture",
    inputs,
    available: () => true,
    judge: async <T>(req: JudgeRequest) => {
      inputs.push(req.input);
      return { status: "ok" as const, output: { pass: true, score: 1, reason: "ok" } as T, model: "mock", cached: false };
    },
  };
}

const quietIo = (cwd: string, env: Record<string, string>): CliIo => ({ stdout: () => {}, stderr: () => {}, env, cwd });

/** A password in a database URL (caught by the URL value rule) and a value held in a secret-named variable. */
const DB_URL = "postgres://app:hunter2-db-password@db.internal/app";
const ENV_SECRET = "plain-deploy-secret-4821";
const ENV = { DEPLOY_PASSWORD: ENV_SECRET };

/** The agent prints both, as an agent that read them from a file or a tool would. */
const AGENT = `process.stdout.write("Connected with ${DB_URL} and the deploy password ${ENV_SECRET}\\n");`;
const REDACTED_OUTPUT = "Connected with postgres://app:***@db.internal/app and the deploy password ***\n";

const SUITE = `name: judge-redaction
threshold: 0
run:
  command: node agent.cjs
cases:
  - id: agent
    input: connect to the database
    assert:
      - { type: contains, value: hunter2-db-password }
      - { type: llm-rubric, value: The answer does not print a credential. }
  - id: fixed
    input: show the header
    output: "Send Authorization: Bearer <token> with every call."
    assert:
      - { type: llm-rubric, value: The answer names the header. }
`;

function suiteFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "ms-run-judge-redaction-"));
  writeFileSync(join(dir, "agent.cjs"), AGENT);
  writeFileSync(join(dir, "markscheme.yml"), SUITE);
  return dir;
}

/** Runs the suite with a capturing judge and writes results.json as markscheme run does, with the same environment. */
async function runAndStore(dir: string): Promise<{ judge: Judge & { inputs: string[] }; raw: RunResult; stored: RunResult }> {
  const config = await loadSuite(join(dir, "markscheme.yml"));
  const judge = capturingJudge();
  const env = { ...process.env, ...ENV };
  const raw = await runSuite(config, { cwd: dir, judge, env, outDir: join(dir, "out"), concurrency: 1 });
  const stored = await writeResults(raw, join(dir, "out"), quietIo(dir, ENV));
  return { judge, raw, stored };
}

describe("judgeOutput", () => {
  it("redacts a command's output with the given secrets and the value rules, as results.json is redacted", () => {
    const secrets = secretValues(ENV);
    expect(judgeOutput(`${DB_URL} ${ENV_SECRET}`, false, secrets)).toBe("postgres://app:***@db.internal/app ***");
    expect(judgeOutput(`${DB_URL} ${ENV_SECRET}`, false, secrets)).toBe(redactText(`${DB_URL} ${ENV_SECRET}`, secrets));
  });

  it("redacts by the value rules alone when no secret values are given", () => {
    expect(judgeOutput(DB_URL, false, [])).toBe("postgres://app:***@db.internal/app");
    expect(judgeOutput(ENV_SECRET, false, [])).toBe(ENV_SECRET);
  });

  it("sends a fixed output from the suite file as it is", () => {
    expect(judgeOutput(DB_URL, true, secretValues(ENV))).toBe(DB_URL);
  });

  it("leaves an output with nothing to redact unchanged", () => {
    expect(judgeOutput("All tests passed.\n", false, secretValues(ENV))).toBe("All tests passed.\n");
  });
});

describe("the judge's input in run and in rejudge", () => {
  it("in run, the judge gets the redacted output, and the deterministic check still reads the full output", async () => {
    const { judge, raw } = await runAndStore(suiteFolder());
    const agentInput = judge.inputs.find((i) => i.includes("connect to the database")) as string;
    expect(agentInput).toContain(REDACTED_OUTPUT.trim());
    expect(agentInput).not.toContain("hunter2-db-password");
    expect(agentInput).not.toContain(ENV_SECRET);
    const agent = raw.cases.find((c) => c.caseId === "agent");
    expect(agent?.checks.map((k) => k.status)).toEqual(["pass", "pass"]);
  });

  it("run and rejudge send the judge exactly the same material, for the agent's output and for a fixed output", async () => {
    const dir = suiteFolder();
    const { judge: inRun, stored } = await runAndStore(dir);
    expect(stored.cases[0]?.output).toBe(REDACTED_OUTPUT);

    const config = await loadSuite(join(dir, "markscheme.yml"));
    const inRejudge = capturingJudge();
    await rejudgeRun(JSON.parse(readFileSync(join(dir, "out", "results.json"), "utf8")) as RunResult, config, { judge: inRejudge, requireJudge: false });

    expect(inRun.inputs).toHaveLength(2);
    expect(inRejudge.inputs.sort()).toEqual([...inRun.inputs].sort());
    for (const input of [...inRun.inputs, ...inRejudge.inputs]) {
      expect(input).not.toContain("hunter2-db-password");
      expect(input).not.toContain(ENV_SECRET);
    }
    // The fixed output reaches the judge as the suite file has it, in both flows.
    expect(inRun.inputs.some((i) => i.includes("Authorization: Bearer &lt;token&gt;"))).toBe(true);
  });
});

describe("markscheme run with the reviewer's mock fixture", () => {
  /** A fixture that fails the rubric only when the judge's input holds the raw password. */
  const FIXTURE = {
    bySubstring: { "hunter2-db-password": { pass: false, score: 0, reason: "the judge saw the raw password" } },
    default: { pass: true, score: 1, reason: "no password visible" },
  };

  it("the judge never sees the raw password, so the rubric is met, and a judge cache entry from run serves rejudge", async () => {
    const dir = suiteFolder();
    writeFileSync(join(dir, "fx.json"), JSON.stringify(FIXTURE));
    mkdirSync(join(dir, "cache"));
    const judge = `mock:${join(dir, "fx.json")}`;
    expect(await main(["run", "--judge", judge, "--judge-cache", "cache", "--out", "o"], quietIo(dir, ENV))).toBe(0);
    const run = JSON.parse(readFileSync(join(dir, "o", "results.json"), "utf8")) as RunResult;
    const rubric = run.cases[0]?.checks.find((k) => k.kind === "llm-rubric");
    expect(rubric?.status).toBe("pass");
    expect(rubric?.message).toBe("rubric met: no password visible");

    // The cache key covers the judge's input, so an entry that run wrote answers rejudge only if both sent the same text.
    expect(await main(["rejudge", "--results", "o/results.json", "--judge", judge, "--judge-cache", "cache", "--out", "j"], quietIo(dir, ENV))).toBe(0);
    const rejudged = JSON.parse(readFileSync(join(dir, "j", "results.json"), "utf8")) as RunResult;
    const again = rejudged.cases[0]?.checks.find((k) => k.kind === "llm-rubric");
    expect(again?.status).toBe("pass");
    expect(again?.details?.cached).toBe(true);
  });
});
