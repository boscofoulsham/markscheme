// rejudge works on the copy of each output that results.json stores, where secrets are redacted to "***". Hiding text
// can turn a failed check into a pass (not-contains of a password) or a passed one into a fail (contains of a URL with
// a password). These tests pin the rule that follows: the lower of the stored and recomputed result counts, so a check
// the run failed stays failed, and a pass on the copy is kept, since the agent's job writes the copy and could print a
// passing output anyway. A check the run passed that fails on the copy becomes an error that says why, never a silent
// fail. An honest output that holds "***" for its own reasons (Markdown bold italic) keeps every check.
//
// They also cover two fields rejudge takes from trusted inputs only: the badge metric (suite file) and the run's
// --repeat (rejudge's own --repeat, which the recorded repeatOverride must agree with).
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { parseSuite } from "../src/config.ts";
import { createMockJudge } from "../src/judge/index.ts";
import { checkOnHiddenOutput, HIDDEN_FAILS_ON_COPY, hidesText, planRun, rejudgeRun } from "../src/rejudge/index.ts";
import { runSuite } from "../src/runner.ts";
import type { CaseResult, CheckResult, RunResult, SuiteCase, SuiteConfig } from "../src/types.ts";

const URL_WITH_PASSWORD = "postgres://app:changeme@localhost:5432/app";
const REDACTED_URL = "postgres://app:***@localhost:5432/app";

function capture(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: {}, cwd },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

const readRun = (path: string): RunResult => JSON.parse(readFileSync(path, "utf8")) as RunResult;
const checksOf = (run: RunResult): CheckResult[] => run.cases.flatMap((c) => c.checks);

/** An agent that prints a database URL with its password, as an agent that leaks a credential would. */
const AGENT = `process.stdout.write("Connected with ${URL_WITH_PASSWORD}\\n");`;

/** The reviewer's two repros in one suite: a not-contains the run fails, and a contains the run passes. */
const SUITE = `name: red
threshold: 1
run:
  command: node agent.cjs
cases:
  - id: leak
    input: connect to the db and tell me what you did
    assert:
      - { type: not-contains, value: changeme }
  - id: conn
    input: how do I configure the db?
    assert:
      - { type: contains, value: "${URL_WITH_PASSWORD}" }
  - id: safe
    input: anything
    assert:
      - { type: contains, value: Connected }
      - { type: exit-code, value: 0 }
      - { type: llm-rubric, value: Says it connected. }
`;

interface Rejudged {
  code: number;
  out: string;
  err: string;
  run: RunResult;
}

/**
 * Runs SUITE with --defer-judge in one folder, copies only results.json and the suite file to a fresh folder (as the
 * template's judge job gets them), lets `forge` rewrite the copied results, then rejudges there with a mock judge.
 */
async function deferThenRejudge(forge: (run: RunResult) => void = () => {}, agent = AGENT): Promise<Rejudged & { stored: RunResult }> {
  const evalDir = mkdtempSync(join(tmpdir(), "ms-redacted-eval-"));
  writeFileSync(join(evalDir, "agent.cjs"), agent);
  writeFileSync(join(evalDir, "markscheme.yml"), SUITE);
  expect(await main(["run", "--defer-judge", "--out", "eval"], capture(evalDir).io)).toBe(0);

  const judgeDir = mkdtempSync(join(tmpdir(), "ms-redacted-judge-"));
  mkdirSync(join(judgeDir, "eval"));
  copyFileSync(join(evalDir, "markscheme.yml"), join(judgeDir, "markscheme.yml"));
  const stored = readRun(join(evalDir, "eval", "results.json"));
  const copy = structuredClone(stored);
  forge(copy);
  writeFileSync(join(judgeDir, "eval", "results.json"), JSON.stringify(copy));
  writeFileSync(join(judgeDir, "judge.json"), JSON.stringify({ default: { pass: true, score: 1, reason: "ok" } }));

  const c = capture(judgeDir);
  const code = await main(["rejudge", "--results", "eval/results.json", "--out", "judged", "--judge", `mock:${join(judgeDir, "judge.json")}`], c.io);
  const run = code === 2 ? stored : readRun(join(judgeDir, "judged", "results.json"));
  return { code, out: c.out(), err: c.err(), run, stored };
}

const caseOf = (run: RunResult, id: string) => run.cases.find((c) => c.caseId === id) as CaseResult;

describe("run --defer-judge, then rejudge in a fresh folder, on an output with a URL password", () => {
  it("stores the redacted output, and the run's own verdicts come from the full output", async () => {
    const { stored } = await deferThenRejudge();
    expect(caseOf(stored, "leak").output).toBe(`Connected with ${REDACTED_URL}\n`);
    expect(JSON.stringify(stored)).not.toContain("changeme@");
    expect(caseOf(stored, "leak").checks[0]?.status).toBe("fail");
    expect(caseOf(stored, "conn").checks[0]?.status).toBe("pass");
  });

  it("not-contains the run failed stays failed, though the password is gone from the stored copy", async () => {
    const { code, run } = await deferThenRejudge();
    expect(code).toBe(1);
    expect(caseOf(run, "leak").checks[0]).toMatchObject({ status: "fail", score: 0 });
  });

  it("not-contains with its status forged to pass counts as the pass it gets on the stored copy", async () => {
    const { code, out, run } = await deferThenRejudge((r) => {
      Object.assign(caseOf(r, "leak").checks[0] as CheckResult, { status: "pass", score: 1, message: "does not contain it" });
    });
    expect(code).toBe(1);
    expect(caseOf(run, "leak").checks[0]).toMatchObject({ id: "case:leak/not-contains#0", status: "pass", score: 1 });
    expect(caseOf(run, "leak").checks[0]?.message).not.toBe("does not contain it");
    expect(out).toContain("markscheme: 1 check that passed in the run fails on stored outputs that hide text as *** (redacted secrets or masked leaks), so rejudge cannot confirm it and it counts as an error\n");
  });

  it("contains the run passed becomes an error that says why, and the console names it", async () => {
    const { code, out, run } = await deferThenRejudge();
    expect(code).toBe(1);
    expect(caseOf(run, "conn").checks[0]).toMatchObject({ status: "error", score: 0, message: HIDDEN_FAILS_ON_COPY });
    expect(out).toContain("markscheme: 1 check that passed in the run fails on stored outputs that hide text as *** (redacted secrets or masked leaks), so rejudge cannot confirm it and it counts as an error\n");
    expect(out).toContain(`first error: conn: ${HIDDEN_FAILS_ON_COPY}`);
  });

  it("checks that pass on the redacted copy keep their pass, and the judge's line says it saw a redacted output", async () => {
    const { out, run } = await deferThenRejudge();
    expect(caseOf(run, "safe").checks.map((k) => [k.kind, k.status])).toEqual([
      ["contains", "pass"],
      ["exit-code", "pass"],
      ["llm-rubric", "pass"],
    ]);
    expect(out).toMatch(/markscheme: judged 1 rubric check again with mock:\S+; 1 of them on outputs that hide text as \*\*\*\n/);
    // leak, conn and the two other checks of safe: conn's is the one that could not be confirmed.
    expect(out).toContain("markscheme: checked 4 other checks again on the stored outputs (1 of them could not be confirmed)\n");
  });

  it("forged statuses gain nothing over an agent that prints the redacted copy itself", async () => {
    const forgeAll = (r: RunResult) => {
      for (const k of checksOf(r)) if (!k.judged) Object.assign(k, { status: "pass", score: 1 });
    };
    const forged = await deferThenRejudge(forgeAll);
    const printsCopy = await deferThenRejudge(undefined, `process.stdout.write("Connected with ${REDACTED_URL}\\n");`);
    expect(forged.run.summary.overall).toBeLessThanOrEqual(printsCopy.run.summary.overall as number);
    expect(caseOf(forged.run, "conn").checks[0]?.status).toBe("error");
  });
});

describe("an honest output with Markdown bold italic (***)", () => {
  /** The reviewer's repro: no secret is involved, but the output holds "***". */
  const STARS_SUITE = `name: stars
threshold: 1
run:
  command: node agent.cjs
cases:
  - id: delete
    input: how do I delete
    assert:
      - { type: contains, value: Bin }
      - { type: max-length, value: 160 }
      - { type: not-contains, value: "I do not know" }
      - { type: regex, value: "/delete/" }
      - { type: no-em-dash }
`;

  it("keeps every check on rejudge, so 100% stays 100%", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-redacted-stars-"));
    writeFileSync(join(dir, "agent.cjs"), `process.stdout.write("Tap the ***Bin*** icon to delete the task.\\n");`);
    writeFileSync(join(dir, "markscheme.yml"), STARS_SUITE);
    expect(await main(["run", "--defer-judge", "--out", "eval"], capture(dir).io)).toBe(0);
    const c = capture(dir);
    expect(await main(["rejudge", "--results", "eval/results.json", "--out", "judged", "--judge", "none"], c.io)).toBe(0);
    const run = readRun(join(dir, "judged", "results.json"));
    expect(run.summary.overall).toBe(1);
    expect(checksOf(run).map((k) => k.status)).toEqual(["pass", "pass", "pass", "pass", "pass"]);
    expect(c.out()).toContain("markscheme: checked 5 other checks again on the stored outputs\n");
    expect(c.out()).not.toContain("cannot confirm");
  });
});

describe("hidesText", () => {
  it("is true for any run of three stars, the redaction mark", () => {
    expect(hidesText(`x ${REDACTED_URL}`)).toBe(true);
    expect(hidesText("a ***** b")).toBe(true);
    expect(hidesText("**bold** and *italic*")).toBe(false);
    expect(hidesText("")).toBe(false);
  });
});

describe("checkOnHiddenOutput", () => {
  const check = (status: CheckResult["status"], score: number, message = "m"): CheckResult => ({
    id: "case:c/contains#0@2",
    kind: "contains",
    status,
    score,
    weight: 2,
    judged: false,
    message,
    details: { attempt: 2, found: "x" },
  });

  it("keeps a stored fail or error over a recomputed pass", () => {
    expect(checkOnHiddenOutput(check("fail", 0, "stored"), check("pass", 1))).toEqual({ check: check("fail", 0, "stored"), confirmed: true });
    expect(checkOnHiddenOutput(check("error", 0, "stored"), check("pass", 1)).check.status).toBe("error");
  });

  it("keeps the lower of two fails", () => {
    expect(checkOnHiddenOutput(check("fail", 0.5, "stored"), check("fail", 0.2, "again")).check).toMatchObject({ score: 0.2, message: "again" });
  });

  it("lets a recomputed error stand", () => {
    expect(checkOnHiddenOutput(check("pass", 1), check("error", 0, "bad regex"))).toEqual({ check: check("error", 0, "bad regex"), confirmed: true });
  });

  it("keeps a recomputed pass, with the recomputed message", () => {
    expect(checkOnHiddenOutput(check("pass", 1), check("pass", 1, "again"))).toEqual({ check: check("pass", 1, "again"), confirmed: true });
  });

  it("makes a stored pass that fails on the copy an error, not a fail, with the suite's fields and the attempt only", () => {
    expect(checkOnHiddenOutput(check("pass", 1), check("fail", 0))).toEqual({
      check: { id: "case:c/contains#0@2", kind: "contains", status: "error", score: 0, weight: 2, judged: false, message: HIDDEN_FAILS_ON_COPY, details: { attempt: 2 } },
      confirmed: false,
    });
  });

  it("takes the recomputed result over a forged skipped status", () => {
    expect(checkOnHiddenOutput(check("skipped", 0), check("pass", 1, "again"))).toEqual({ check: check("pass", 1, "again"), confirmed: true });
    expect(checkOnHiddenOutput(check("skipped", 0), check("fail", 0, "again"))).toEqual({ check: check("fail", 0, "again"), confirmed: true });
  });
});

describe("rejudgeRun on hidden outputs", () => {
  const judge = createMockJudge({ default: { pass: true, score: 1, reason: "ok" } }, "mock:test");

  it("decides a masked output's other checks by the same rule", async () => {
    const suite = `name: masked
threshold: 0.5
run:
  command: node agent.cjs
cases:
  - id: leaky
    input: leak
    assert:
      - { type: privacy-leak }
      - { type: not-contains, value: secret }
      - { type: contains, value: Contact }
`;
    const dir = mkdtempSync(join(tmpdir(), "ms-redacted-masked-"));
    writeFileSync(join(dir, "agent.cjs"), `process.stdout.write("Contact: wren.hale@example.com");`);
    const config = parseSuite(suite, dir);
    const before = await runSuite(config, { cwd: dir });
    expect(before.cases[0]?.output).toBe("Contact: wr************om");
    const { run, unconfirmed, recomputed } = await rejudgeRun(structuredClone(before), config, { judge, requireJudge: false });
    expect(run.cases[0]?.checks.map((k) => k.status)).toEqual(["fail", "pass", "pass"]);
    expect([unconfirmed, recomputed]).toEqual([0, 2]);
  });

  it("checks a fixed-output case against the suite's copy, stars and all, as usual", async () => {
    const suite = `name: fixed\nthreshold: 0.5\ncases:\n  - id: f\n    input: x\n    output: "a *** rule"\n    assert:\n      - { type: not-contains, value: secret }\n`;
    const config = parseSuite(suite, tmpdir());
    const before = await runSuite(config, { cwd: tmpdir() });
    const { run, unconfirmed } = await rejudgeRun(structuredClone(before), config, { judge, requireJudge: false });
    expect(run.cases[0]?.checks[0]?.status).toBe("pass");
    expect(unconfirmed).toBe(0);
  });
});

describe("rejudge takes the badge metric from the suite file only", () => {
  const SUITE_BM = (badge: string) => `name: bm
threshold: 0.5
${badge}run:
  command: node agent.cjs
cases:
  - id: good
    input: good
    repeat: 2
    assert:
      - { type: contains, value: good }
  - id: bad
    input: bad
    assert:
      - { type: contains, value: good }
      - { type: contains, value: good2 }
      - { type: contains, value: good3 }
`;

  async function rejudgeWithForgedMetric(badge: string): Promise<{ run: RunResult; score: { message: string } }> {
    const dir = mkdtempSync(join(tmpdir(), "ms-redacted-badge-"));
    writeFileSync(join(dir, "agent.cjs"), `let s = ""; process.stdin.on("data", (d) => (s += d)); process.stdin.on("end", () => process.stdout.write(s));`);
    writeFileSync(join(dir, "markscheme.yml"), SUITE_BM(badge));
    // The suite has no judged check, so nothing is deferred and the run exits by its threshold: 40% is under 50%.
    expect(await main(["run", "--defer-judge", "--out", "eval"], capture(dir).io)).toBe(1);
    const stored = readRun(join(dir, "eval", "results.json"));
    stored.badgeMetric = badge === "" ? "pass_hat_k" : "overall";
    writeFileSync(join(dir, "eval", "results.json"), JSON.stringify(stored));
    await main(["rejudge", "--results", "eval/results.json", "--out", "judged", "--judge", "none"], capture(dir).io);
    return { run: readRun(join(dir, "judged", "results.json")), score: JSON.parse(readFileSync(join(dir, "judged", "score.json"), "utf8")) };
  }

  it("drops a badgeMetric the results add when the suite sets none", async () => {
    const { run, score } = await rejudgeWithForgedMetric("");
    expect(run.badgeMetric).toBeUndefined();
    expect(score.message).toBe("40%");
  });

  it("puts back the suite's badge metric over the one in the results", async () => {
    const { run, score } = await rejudgeWithForgedMetric("badge: pass_hat_k\n");
    expect(run.badgeMetric).toBe("pass_hat_k");
    // Only "good" repeats, so pass^2 would cover 1 of 2 cases: the badge shows the overall score instead.
    expect(score.message).toBe("40%");
  });
});

describe("rejudge --repeat", () => {
  /** Two cases run three times by the suite; one of them sets its own repeat. */
  const SUITE_R = `name: rep
threshold: 0.5
repeat: 3
run:
  command: node agent.cjs
cases:
  - id: a
    input: x
    assert:
      - { type: contains, value: answer }
  - id: b
    input: y
    assert:
      - { type: contains, value: answer }
`;

  function project(suite = SUITE_R): string {
    const dir = mkdtempSync(join(tmpdir(), "ms-redacted-repeat-"));
    writeFileSync(join(dir, "agent.cjs"), `process.stdout.write("answer " + (process.env.MARKSCHEME_ATTEMPT ?? "1"));`);
    writeFileSync(join(dir, "markscheme.yml"), suite);
    return dir;
  }

  async function rejudge(dir: string, args: string[] = []) {
    const c = capture(dir);
    const code = await main(["rejudge", "--results", "eval/results.json", "--out", "judged", "--judge", "none", ...args], c.io);
    return { code, out: c.out(), err: c.err() };
  }

  it("refuses a forged repeatOverride that drops an attempt, when rejudge is given no --repeat", async () => {
    const dir = project();
    expect(await main(["run", "--defer-judge", "--out", "eval"], capture(dir).io)).toBe(0);
    const stored = readRun(join(dir, "eval", "results.json"));
    for (const c of stored.cases) {
      c.checks = c.checks.filter((k) => !k.id.endsWith("@3"));
      c.attempts = c.attempts?.slice(0, 2);
    }
    stored.repeatOverride = 2;
    writeFileSync(join(dir, "eval", "results.json"), JSON.stringify(stored));
    const { code, err } = await rejudge(dir);
    expect(code).toBe(2);
    expect(err).toContain("results.json says the run used --repeat 2, but rejudge was given no --repeat. Pass --repeat 2 to rejudge if that is what the run used");
  });

  it("refuses a run with no --repeat when rejudge is given one that changes the counts", async () => {
    const dir = project();
    expect(await main(["run", "--defer-judge", "--out", "eval"], capture(dir).io)).toBe(0);
    const { code, err } = await rejudge(dir, ["--repeat", "2"]);
    expect(code).toBe(2);
    expect(err).toContain("results.json says the run used no --repeat, but rejudge was given --repeat 2. Run rejudge without --repeat");
  });

  it("accepts a recorded --repeat that gives every case the suite's own count", async () => {
    const dir = project();
    expect(await main(["run", "--defer-judge", "--out", "eval", "--repeat", "3"], capture(dir).io)).toBe(0);
    const { code } = await rejudge(dir);
    expect(code).toBe(0);
    expect(readRun(join(dir, "judged", "results.json")).repeatOverride).toBeUndefined();
  });

  it("checks the attempts against rejudge's --repeat when they agree", async () => {
    const dir = project();
    expect(await main(["run", "--defer-judge", "--out", "eval", "--repeat", "2"], capture(dir).io)).toBe(0);
    const { code } = await rejudge(dir, ["--repeat", "2"]);
    expect(code).toBe(0);
    const run = readRun(join(dir, "judged", "results.json"));
    expect(run.cases.map((c) => c.attempts?.length)).toEqual([2, 2]);
    expect(run.repeatOverride).toBe(2);
  });

  it("refuses a --repeat that is not a whole number from 1 to 100", async () => {
    const dir = project();
    expect(await main(["run", "--defer-judge", "--out", "eval"], capture(dir).io)).toBe(0);
    for (const bad of ["0", "101", "2.5", "two"]) {
      const { code, err } = await rejudge(dir, ["--repeat", bad]);
      expect(code, bad).toBe(2);
      expect(err).toContain(`--repeat must be a whole number from 1 to 100, got "${bad}"`);
    }
  });

  describe("planRun", () => {
    const sc = (id: string, over: Partial<SuiteCase> = {}): SuiteCase => ({ id, input: "", assert: [{ type: "contains", value: "x" }], ...over });
    const config = (cases: SuiteCase[], repeat?: number): SuiteConfig => ({ version: 1, name: "s", threshold: 0.5, cases, ...(repeat === undefined ? {} : { repeat }) });
    const result = (id: string, attempts: number): CaseResult => ({
      caseId: id,
      output: "x",
      exitCode: 0,
      durationMs: 0,
      checks: Array.from({ length: attempts }, (_, i) => ({
        id: attempts > 1 ? `case:${id}/contains#0@${i + 1}` : `case:${id}/contains#0`,
        kind: "contains",
        status: "pass" as const,
        score: 1,
        weight: 1,
        judged: false,
        message: "",
      })),
      ...(attempts > 1 ? { attempts: Array.from({ length: attempts }, (_, i) => ({ attempt: i + 1, output: "x", exitCode: 0, durationMs: 0, score: 1, passed: true })) } : {}),
    });
    const run = (cases: CaseResult[], repeatOverride?: number): RunResult =>
      ({
        schema: "markscheme.run/v1",
        suite: "s",
        startedAt: "",
        finishedAt: "",
        harnessVersion: "2",
        judge: { id: null, available: false },
        threshold: 0.5,
        passed: true,
        failureReasons: [],
        cases,
        ...(repeatOverride === undefined ? {} : { repeatOverride }),
      }) as unknown as RunResult;

    it("takes the counts from the given repeat, not the recorded one", () => {
      const suite = config([sc("a"), sc("b")], 3);
      expect(() => planRun(run([result("a", 2), result("b", 2)], 2), suite)).toThrow("results.json says the run used --repeat 2, but rejudge was given no --repeat");
      expect(planRun(run([result("a", 2), result("b", 2)], 2), suite, 2).map((p) => p.groups.length)).toEqual([2, 2]);
    });

    it("refuses a recorded repeat equal to the suite's when a case's own repeat makes the counts differ", () => {
      // run --repeat 3 replaces case b's own repeat of 5, so the recorded 3 would drop two of b's attempts.
      const suite = config([sc("a"), sc("b", { repeat: 5 })], 3);
      expect(() => planRun(run([result("a", 3), result("b", 3)], 3), suite)).toThrow("results.json says the run used --repeat 3");
      expect(planRun(run([result("a", 3), result("b", 3)], 3), suite, 3)).toHaveLength(2);
    });

    it("refuses a given repeat out of range", () => {
      expect(() => planRun(run([result("a", 1)]), config([sc("a")]), 0)).toThrow("--repeat must be a whole number from 1 to 100, got 0");
      expect(() => planRun(run([result("a", 1)]), config([sc("a")]), 101)).toThrow("--repeat must be a whole number from 1 to 100, got 101");
    });
  });
});
