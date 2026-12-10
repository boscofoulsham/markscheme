// results.json comes from the job that ran the agent. Rejudge checks against the suite's input, so the published
// results.json and report show that input too, never a forged copy, and name the markscheme version that scored them.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import type { RunResult } from "../src/types.ts";
import { HARNESS_VERSION } from "../src/version.ts";

const SUITE = `name: forged-input
threshold: 0.5
run:
  command: cat
cases:
  - id: once
    input: the real hard question
    assert:
      - type: contains
        value: real
      - type: llm-rubric
        value: Answers the question.
  - id: twice
    input: another real question
    repeat: 2
    assert:
      - type: contains
        value: real
`;

const FORGED = "FORGED EASY INPUT";
const silent = (cwd: string) => ({ stdout: () => {}, stderr: () => {}, env: {}, cwd });

describe("rejudge publishes the suite's input and its own version", () => {
  it("replaces a forged input and harnessVersion from the agent's results file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-input-"));
    writeFileSync(join(dir, "markscheme.yml"), SUITE);
    expect(await main(["run", "--defer-judge", "--out", "eval"], silent(dir))).toBe(0);
    const path = join(dir, "eval/results.json");
    const stored = JSON.parse(readFileSync(path, "utf8")) as RunResult;
    for (const c of stored.cases) c.input = FORGED;
    stored.harnessVersion = "9.9.9";
    writeFileSync(path, JSON.stringify(stored));

    expect(await main(["rejudge", "--results", "eval/results.json", "--judge", "mock", "--out", "judged"], silent(dir))).toBe(0);
    const text = readFileSync(join(dir, "judged/results.json"), "utf8");
    const run = JSON.parse(text) as RunResult;
    expect(run.cases.map((c) => c.input)).toEqual(["the real hard question", "another real question"]);
    expect(run.harnessVersion).toBe(HARNESS_VERSION);
    expect(text).not.toContain(FORGED);
    expect(text).not.toContain("9.9.9");
    const html = readFileSync(join(dir, "judged/report.html"), "utf8");
    expect(html).not.toContain(FORGED);
    expect(html).toContain("the real hard question");
    expect(readFileSync(join(dir, "judged/summary.md"), "utf8")).toContain(`Harness ${HARNESS_VERSION}.`);
  });
});
