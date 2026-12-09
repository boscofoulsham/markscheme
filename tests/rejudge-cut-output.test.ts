// rejudge does not judge an output the runner cut at the cap: the rubric check errors, as it did in the run.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import type { RunResult } from "../src/types.ts";

const FIXTURE = resolve("evals/self/fixtures/rubric-pass.json");
const SUITE = `name: cut
threshold: 0.5
cases:
  - id: long
    output: "some answer"
    assert:
      - { type: llm-rubric, name: polite, value: "Is polite." }
`;

describe("rejudge on cut output", () => {
  it("errors instead of judging a cut output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-cut-"));
    writeFileSync(join(dir, "markscheme.yml"), SUITE);
    const io = { cwd: dir, stdout: () => {}, stderr: () => {}, env: {} };
    expect(await main(["run", "--defer-judge", "--out", "eval"], io)).toBe(0);
    const path = join(dir, "eval", "results.json");
    const run = JSON.parse(readFileSync(path, "utf8")) as RunResult;
    run.cases[0]!.outputTruncated = true;
    writeFileSync(path, JSON.stringify(run));
    expect(await main(["rejudge", "--results", "eval/results.json", "--judge", `mock:${FIXTURE}`, "--out", "judged"], io)).toBe(1);
    const judged = JSON.parse(readFileSync(join(dir, "judged", "results.json"), "utf8")) as RunResult;
    const check = judged.cases[0]!.checks[0]!;
    expect(check.status).toBe("error");
    expect(check.message).toMatch(/cut at 10 MB/);
  });
});
