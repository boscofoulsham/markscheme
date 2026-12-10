// Round 6 review, 1.1/9.2 and 9.1.
// - The line rejudge prints about the checks it does not judge adds up: every such check is counted once, as checked
//   again (with how many of those could not be confirmed), taken from results.json, not checked again, or kept
//   because the agent's attempt failed.
// - A mistyped rejudge leaves --out as it was. rejudge checks its arguments, and that the results cover the suite,
//   before it removes the score, summary and report in --out. The one exception is a refused results file that is the
//   results.json in --out itself: the files made from it are removed, so a results.json the agent's job broke or
//   tampered with leaves no score behind that a later step could publish as judged.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { parseSuite } from "../src/config.ts";
import { createMockJudge } from "../src/judge/index.ts";
import { otherChecksLine, rejudgeRun } from "../src/rejudge/index.ts";
import { runSuite } from "../src/runner.ts";
import type { CheckResult, RunResult } from "../src/types.ts";

function capture(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: {}, cwd },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

const NONE = { recomputed: 0, unconfirmed: 0, fromResults: 0, notCheckedAgain: 0, otherKept: 0 };

describe("otherChecksLine", () => {
  it("says how many other checks were checked again when that is all of them", () => {
    expect(otherChecksLine({ ...NONE, recomputed: 21 })).toBe("markscheme: checked 21 other checks again on the stored outputs\n");
    expect(otherChecksLine({ ...NONE, recomputed: 1 })).toBe("markscheme: checked 1 other check again on the stored outputs\n");
    expect(otherChecksLine(NONE)).toBe("markscheme: checked 0 other checks again on the stored outputs\n");
  });

  it("counts the checks that could not be confirmed among those checked again", () => {
    // Round 6 review 1.1: two checks evaluated again, both unconfirmed, used to read "checked 0 other checks again".
    expect(otherChecksLine({ ...NONE, unconfirmed: 2 })).toBe("markscheme: checked 2 other checks again on the stored outputs (2 of them could not be confirmed)\n");
    expect(otherChecksLine({ ...NONE, recomputed: 3, unconfirmed: 1 })).toBe(
      "markscheme: checked 4 other checks again on the stored outputs (1 of them could not be confirmed)\n",
    );
  });

  it("gives the total when some were not checked again, and every part, so the parts add up", () => {
    expect(otherChecksLine({ recomputed: 3, unconfirmed: 1, fromResults: 2, notCheckedAgain: 4, otherKept: 1 })).toBe(
      "markscheme: checked 4 of 11 other checks again on the stored outputs (1 of them could not be confirmed); 2 taken from results.json; " +
        "4 could not be checked again; 1 kept as an error because the agent's attempt failed\n",
    );
    expect(otherChecksLine({ ...NONE, otherKept: 2 })).toBe("markscheme: checked 0 of 2 other checks again on the stored outputs; 2 kept as errors because the agent's attempt failed\n");
    expect(otherChecksLine({ ...NONE, notCheckedAgain: 1 })).toBe("markscheme: checked 0 of 1 other check again on the stored outputs; 1 could not be checked again\n");
  });
});

describe("rejudgeRun counts the other checks of an attempt that failed", () => {
  it("as kept, and the line adds up", async () => {
    const suite = `name: failed\nthreshold: 1\nrun:\n  command: node agent.cjs\ncases:\n  - id: a\n    input: x\n    assert:\n      - { type: contains, value: ok }\n      - { type: llm-rubric, value: Is fine. }\n  - id: b\n    input: x\n    assert:\n      - { type: contains, value: ok }\n`;
    const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-out-failed-"));
    writeFileSync(join(dir, "agent.cjs"), `process.stdout.write("ok");`);
    const config = parseSuite(suite, dir);
    const judge = createMockJudge({ default: { pass: true, score: 1, reason: "ok" } }, "mock:test");
    const before = await runSuite(config, { cwd: dir, judge });
    // As the runner writes an attempt that timed out: every check an error with no details.
    for (const k of before.cases[0]?.checks ?? []) {
      Object.assign(k, { status: "error", score: 0, message: "timed out" });
      delete k.details;
    }
    const outcome = await rejudgeRun(before, config, { judge, requireJudge: false });
    expect([outcome.kept, outcome.otherKept, outcome.recomputed, outcome.rejudged]).toEqual([1, 1, 1, 0]);
    expect(outcome.run.cases[0]?.checks.map((k: CheckResult) => k.status)).toEqual(["error", "error"]);
    expect(otherChecksLine(outcome)).toBe("markscheme: checked 1 of 2 other checks again on the stored outputs; 1 kept as an error because the agent's attempt failed\n");
  });
});

const SUITE = `name: out-folder
threshold: 1
cases:
  - id: a
    input: x
    output: hello
    assert:
      - { type: contains, value: hello }
`;

const DERIVED = ["score.json", "summary.md", "report.html"];

/** A folder with the suite and a finished run in .markscheme, as the review's repro has it. */
async function finishedRun(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-out-"));
  writeFileSync(join(dir, "markscheme.yml"), SUITE);
  expect(await main(["run"], capture(dir).io)).toBe(0);
  for (const name of DERIVED) expect(existsSync(join(dir, ".markscheme", name)), name).toBe(true);
  return dir;
}

async function rejudge(dir: string, args: string[]): Promise<{ code: number; err: string }> {
  const c = capture(dir);
  const code = await main(["rejudge", ...args], c.io);
  return { code, err: c.err() };
}

const derivedLeft = (dir: string, out = ".markscheme") => DERIVED.filter((name) => existsSync(join(dir, out, name)));

describe("a rejudge that is refused leaves --out as it was", () => {
  it("reviewer repro: a mistyped --results path", async () => {
    const dir = await finishedRun();
    const { code, err } = await rejudge(dir, ["--results", ".markscheme/results.jsn"]);
    expect(code).toBe(2);
    expect(err).toContain("cannot read .markscheme/results.jsn");
    expect(derivedLeft(dir)).toEqual(DERIVED);
  });

  it("reviewer repro: a missing suite file", async () => {
    const dir = await finishedRun();
    const { code, err } = await rejudge(dir, ["--results", ".markscheme/results.json", "--config", "nope.yml"]);
    expect(code).toBe(2);
    expect(err).toContain("nope.yml does not exist");
    expect(derivedLeft(dir)).toEqual(DERIVED);
  });

  it("a bad --repeat or --judge", async () => {
    const dir = await finishedRun();
    expect((await rejudge(dir, ["--results", ".markscheme/results.json", "--repeat", "0"])).code).toBe(2);
    expect((await rejudge(dir, ["--results", ".markscheme/results.json", "--judge", "nosuchprovider:x"])).code).toBe(2);
    expect(derivedLeft(dir)).toEqual(DERIVED);
  });

  it("results elsewhere that do not match the suite", async () => {
    const dir = await finishedRun();
    const other = JSON.parse(readFileSync(join(dir, ".markscheme/results.json"), "utf8")) as RunResult;
    other.cases = [];
    writeFileSync(join(dir, "other.json"), JSON.stringify(other));
    const { code, err } = await rejudge(dir, ["--results", "other.json"]);
    expect(code).toBe(2);
    expect(err).toContain(`case "a" of the suite file is missing from the results`);
    expect(derivedLeft(dir)).toEqual(DERIVED);
  });
});

describe("a refused results.json in --out takes the files made from it with it", () => {
  it("when it does not match the suite", async () => {
    const dir = await finishedRun();
    const path = join(dir, ".markscheme/results.json");
    const stored = JSON.parse(readFileSync(path, "utf8")) as RunResult;
    stored.cases = [];
    writeFileSync(path, JSON.stringify(stored));
    expect((await rejudge(dir, ["--results", ".markscheme/results.json"])).code).toBe(2);
    expect(derivedLeft(dir)).toEqual([]);
  });

  it("when it is not a results file, or is missing", async () => {
    const dir = await finishedRun();
    writeFileSync(join(dir, ".markscheme/results.json"), "{ not json");
    expect((await rejudge(dir, ["--results", ".markscheme/results.json"])).code).toBe(2);
    expect(derivedLeft(dir)).toEqual([]);

    const again = await finishedRun();
    rmSync(join(again, ".markscheme/results.json"));
    expect((await rejudge(again, ["--results", ".markscheme/results.json"])).code).toBe(2);
    expect(derivedLeft(again)).toEqual([]);
  });

  it("but a rejudge that runs writes its own in their place", async () => {
    const dir = await finishedRun();
    writeFileSync(join(dir, ".markscheme/score.json"), "forged");
    expect((await rejudge(dir, ["--results", ".markscheme/results.json"])).code).toBe(0);
    expect(derivedLeft(dir)).toEqual(DERIVED);
    expect(readFileSync(join(dir, ".markscheme/score.json"), "utf8")).not.toBe("forged");
  });
});
