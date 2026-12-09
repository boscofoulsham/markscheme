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

describe("rejudge input", () => {
  it("gives the judge the suite file's input, not the copy in results.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-input-"));
    writeFileSync(join(dir, "markscheme.yml"), SUITE.replace('output: "some answer"', 'input: "the real question"\n    output: "some answer"'));
    writeFileSync(
      join(dir, "fixture.json"),
      JSON.stringify({ bySubstring: { FORGED: { pass: true, score: 1, reason: "forged" } }, default: { pass: false, score: 0, reason: "real" } }),
    );
    const io = { cwd: dir, stdout: () => {}, stderr: () => {}, env: {} };
    expect(await main(["run", "--defer-judge", "--out", "eval"], io)).toBe(0);
    const path = join(dir, "eval", "results.json");
    const run = JSON.parse(readFileSync(path, "utf8")) as RunResult;
    run.cases[0]!.input = "FORGED";
    writeFileSync(path, JSON.stringify(run));
    expect(await main(["rejudge", "--results", "eval/results.json", "--judge", `mock:${join(dir, "fixture.json")}`, "--out", "judged"], io)).toBe(1);
    const judged = JSON.parse(readFileSync(join(dir, "judged", "results.json"), "utf8")) as RunResult;
    expect(judged.cases[0]!.checks[0]!.status).toBe("fail");
  });
});

describe("rejudge clears derived files first", () => {
  it("leaves no score.json, summary.md or report.html when it stops on tampered results", async () => {
    const { existsSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-clear-"));
    writeFileSync(join(dir, "markscheme.yml"), SUITE);
    const io = { cwd: dir, stdout: () => {}, stderr: () => {}, env: {} };
    expect(await main(["run", "--defer-judge", "--out", "eval"], io)).toBe(0);
    for (const name of ["score.json", "summary.md", "report.html"]) expect(existsSync(join(dir, "eval", name))).toBe(true);
    const path = join(dir, "eval", "results.json");
    const run = JSON.parse(readFileSync(path, "utf8")) as RunResult;
    run.cases = [];
    writeFileSync(path, JSON.stringify(run));
    expect(await main(["rejudge", "--results", "eval/results.json", "--judge", `mock:${FIXTURE}`, "--out", "eval"], io)).toBe(2);
    for (const name of ["score.json", "summary.md", "report.html"]) expect(existsSync(join(dir, "eval", name))).toBe(false);
    expect(existsSync(path)).toBe(true);
  });
});
