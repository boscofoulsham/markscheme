// Round 6 review, 1.1/9.2 and 9.1, and round 7 review, 2.2/6.1.
// - The line rejudge prints about the checks it does not judge adds up: every such check is counted once, as checked
//   again (with how many of those could not be confirmed), taken from results.json, not checked again, or kept
//   because the agent's attempt failed.
// - rejudge removes the score, summary and report in --out before anything else, so a rejudge that stops early for
//   any reason (a mistyped argument, a bad suite file, judge spec or escalate_to, results that do not match) leaves
//   none that the agent's job wrote. Round 6 removed them only after the arguments were checked, which left them in
//   place when rejudge stopped on a bad suite file. A rejudge that runs writes its own.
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

describe("a rejudge that stops early leaves no score, summary or report in --out", () => {
  it("a mistyped --results path", async () => {
    const dir = await finishedRun();
    const { code, err } = await rejudge(dir, ["--results", ".markscheme/results.jsn"]);
    expect(code).toBe(2);
    expect(err).toContain("cannot read .markscheme/results.jsn");
    expect(derivedLeft(dir)).toEqual([]);
    expect(existsSync(join(dir, ".markscheme/results.json"))).toBe(true);
  });

  it("a missing suite file", async () => {
    const dir = await finishedRun();
    const { code, err } = await rejudge(dir, ["--results", ".markscheme/results.json", "--config", "nope.yml"]);
    expect(code).toBe(2);
    expect(err).toContain("nope.yml does not exist");
    expect(derivedLeft(dir)).toEqual([]);
  });

  it("reviewer repro: a bad suite file, judge spec or escalate_to", async () => {
    const dir = await finishedRun();
    writeFileSync(join(dir, "bad.yml"), "name: out-folder\nthreshold: 2\ncases: []\n");
    const badSuite = await rejudge(dir, ["--results", ".markscheme/results.json", "--config", "bad.yml"]);
    expect([badSuite.code, badSuite.err]).toEqual([2, expect.stringContaining("threshold")]);
    expect(derivedLeft(dir)).toEqual([]);

    const judgeSpec = await finishedRun();
    expect((await rejudge(judgeSpec, ["--results", ".markscheme/results.json", "--judge", "nosuchprovider:x"])).code).toBe(2);
    expect(derivedLeft(judgeSpec)).toEqual([]);

    const escalate = await finishedRun();
    writeFileSync(join(escalate, "markscheme.yml"), `${SUITE}judge:\n  spec: mock\n  escalate_to: nosuchprovider:x\n`);
    const escalated = await rejudge(escalate, ["--results", ".markscheme/results.json"]);
    expect([escalated.code, escalated.err]).toEqual([2, expect.stringContaining('Unknown judge provider "nosuchprovider"')]);
    expect(derivedLeft(escalate)).toEqual([]);
  });

  it("a bad --repeat, an unknown option, or no --results", async () => {
    for (const args of [["--results", ".markscheme/results.json", "--repeat", "0"], ["--results", ".markscheme/results.json", "--nosuch"], []]) {
      const dir = await finishedRun();
      expect((await rejudge(dir, args)).code, args.join(" ")).toBe(2);
      expect(derivedLeft(dir), args.join(" ")).toEqual([]);
    }
  });

  it("uses the --out given, in any form, and leaves other folders alone", async () => {
    const dir = await finishedRun();
    writeFileSync(join(dir, "markscheme.yml"), SUITE);
    expect(await main(["run", "--out", "other"], capture(dir).io)).toBe(0);
    expect((await rejudge(dir, ["-o", "other", "--results", "missing.json"])).code).toBe(2);
    expect(derivedLeft(dir, "other")).toEqual([]);
    expect(derivedLeft(dir)).toEqual(DERIVED);
    expect(await main(["run", "--out", "other"], capture(dir).io)).toBe(0);
    expect((await rejudge(dir, ["--out=other", "--results", "missing.json"])).code).toBe(2);
    expect(derivedLeft(dir, "other")).toEqual([]);
  });

  it("an --out that is a file is left as it is", async () => {
    const dir = await finishedRun();
    writeFileSync(join(dir, "afile"), "kept");
    expect((await rejudge(dir, ["--out", "afile", "--results", "missing.json"])).code).toBe(2);
    expect(readFileSync(join(dir, "afile"), "utf8")).toBe("kept");
  });

  it("results that do not match the suite, in --out or elsewhere", async () => {
    const dir = await finishedRun();
    const other = JSON.parse(readFileSync(join(dir, ".markscheme/results.json"), "utf8")) as RunResult;
    other.cases = [];
    writeFileSync(join(dir, "other.json"), JSON.stringify(other));
    const { code, err } = await rejudge(dir, ["--results", "other.json"]);
    expect(code).toBe(2);
    expect(err).toContain(`case "a" of the suite file is missing from the results`);
    expect(derivedLeft(dir)).toEqual([]);

    const inOut = await finishedRun();
    writeFileSync(join(inOut, ".markscheme/results.json"), JSON.stringify(other));
    expect((await rejudge(inOut, ["--results", ".markscheme/results.json"])).code).toBe(2);
    expect(derivedLeft(inOut)).toEqual([]);
  });

  it("a results.json in --out that is not a results file, or is missing", async () => {
    const dir = await finishedRun();
    writeFileSync(join(dir, ".markscheme/results.json"), "{ not json");
    expect((await rejudge(dir, ["--results", ".markscheme/results.json"])).code).toBe(2);
    expect(derivedLeft(dir)).toEqual([]);

    const again = await finishedRun();
    rmSync(join(again, ".markscheme/results.json"));
    expect((await rejudge(again, ["--results", ".markscheme/results.json"])).code).toBe(2);
    expect(derivedLeft(again)).toEqual([]);
  });
});

describe("a rejudge that runs", () => {
  it("writes its own score, summary and report in place of the removed ones", async () => {
    const dir = await finishedRun();
    writeFileSync(join(dir, ".markscheme/score.json"), "forged");
    expect((await rejudge(dir, ["--results", ".markscheme/results.json"])).code).toBe(0);
    expect(derivedLeft(dir)).toEqual(DERIVED);
    expect(readFileSync(join(dir, ".markscheme/score.json"), "utf8")).not.toBe("forged");
  });
});
