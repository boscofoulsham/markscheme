// A mock judge answers from a fixture file, and a fixture can copy the human labels. So a mock judge's calibration is
// recorded as source "mock" and the gate treats it like recorded verdicts, and every run that a mock judge judged says
// so in the console headline, summary.md, report.html and the badge. Also: badge: pass_hat_k shows pass^k only when
// it covers every case, and falls back to the overall score with a warning otherwise.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkCalibration, MOCK_NOTE, rubricSha256 } from "../src/calibrate/gate.ts";
import { main } from "../src/cli.ts";
import { renderHtmlReport } from "../src/report/index.ts";
import { badgeFor, isMockJudgeId, mockJudgedCount, mockJudgeText, passHatKFallback } from "../src/score.ts";
import type { CalibrationReport, CheckResult, RunResult, SuiteReliability } from "../src/types.ts";
import { baseRun, check } from "./report-helpers.ts";

function capture(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: {}, cwd }, out: () => out.join(""), err: () => err.join("") };
}

const judged = (status: CheckResult["status"], model?: string): CheckResult =>
  check({ id: `case:a/llm-rubric#${Math.random()}`, kind: "llm-rubric", judged: true, status, score: status === "pass" ? 1 : 0, ...(model ? { details: { model } } : {}) });

function runWith(judgeId: string | null, checks: CheckResult[], over: Partial<RunResult> = {}): RunResult {
  return baseRun({ judge: { id: judgeId, available: judgeId !== null }, cases: [{ caseId: "a", output: "x", exitCode: 0, durationMs: 1, checks }], ...over });
}

describe("isMockJudgeId", () => {
  it("knows the mock judge ids and nothing else", () => {
    for (const id of ["mock", "mock:fixture.json", "MOCK:/tmp/f.json", " mock "]) expect(isMockJudgeId(id)).toBe(true);
    for (const id of [null, undefined, "", "none", "anthropic:claude-haiku-5-5", "openai-compatible:mock", "mocking", "claude-cli"]) expect(isMockJudgeId(id)).toBe(false);
  });
});

describe("mockJudgedCount and mockJudgeText", () => {
  it("counts the judged passes and fails of a run whose judge is a mock, not its errors, skips or deterministic checks", () => {
    const run = runWith("mock:f.json", [judged("pass"), judged("fail"), judged("error"), judged("skipped"), check()]);
    expect(mockJudgedCount(run)).toBe(2);
    expect(mockJudgeText(run)).toBe(
      "2 judged checks were answered by the mock judge mock:f.json from a fixture file, not by a model, so the judged score does not measure the agent",
    );
  });

  it("counts answers from a mock escalation judge under a real base judge", () => {
    const run = runWith("anthropic:claude-haiku-5-5", [judged("pass", "claude-haiku-5-5"), judged("pass", "mock")]);
    expect(mockJudgedCount(run)).toBe(1);
    expect(mockJudgeText(run)).toBe("1 judged check was answered by a mock judge from a fixture file, not by a model, so the judged score does not measure the agent");
  });

  it("is zero and null for a real judge, no judge, or a mock judge that gave no verdict", () => {
    expect(mockJudgeText(runWith("anthropic:claude-haiku-5-5", [judged("pass", "claude-haiku-5-5")]))).toBeNull();
    expect(mockJudgeText(runWith(null, [judged("skipped"), check()]))).toBeNull();
    expect(mockJudgeText(runWith("mock", [judged("error"), check()]))).toBeNull();
  });

  it("reads a partial results file without a judge or cases", () => {
    expect(mockJudgedCount({ summary: { overall: 1, judgeSkipped: 0 } } as unknown as RunResult)).toBe(0);
  });
});

describe("badgeFor with a mock judge", () => {
  it("is grey and says (mock judge) when a passed run was judged by a mock", () => {
    expect(badgeFor(runWith("mock", [judged("pass")]))).toEqual({ schemaVersion: 1, label: "markscheme", message: "100% (mock judge)", color: "grey" });
  });

  it("stays red when the run failed, and still says (mock judge)", () => {
    const run = runWith("mock", [judged("fail")], { passed: false, summary: { deterministic: null, judged: 0, overall: 0, counts: { pass: 0, fail: 1, skipped: 0, error: 0 }, judgeSkipped: 0 } });
    expect(badgeFor(run)).toMatchObject({ message: "0% (mock judge)", color: "red" });
  });

  it("is unchanged for a real judge and for a run with no judged checks", () => {
    expect(badgeFor(runWith("anthropic:claude-haiku-5-5", [judged("pass", "claude-haiku-5-5")]))).toMatchObject({ message: "100%", color: "brightgreen" });
    expect(badgeFor(runWith("mock", [check()]))).toMatchObject({ message: "100%", color: "brightgreen" });
  });
});

describe("passHatKFallback and the pass^k badge", () => {
  const reliability = (cases: number, passHatK: number) => ({ k: 2, cases, passHatK }) as unknown as SuiteReliability;
  const twoCases = (r: SuiteReliability | undefined): RunResult =>
    baseRun({
      badgeMetric: "pass_hat_k",
      ...(r === undefined ? {} : { reliability: r }),
      summary: { deterministic: 0.5, judged: null, overall: 0.5, counts: { pass: 1, fail: 1, skipped: 0, error: 0 }, judgeSkipped: 0 },
      threshold: 0.4,
      cases: [
        { caseId: "a", output: "x", exitCode: 0, durationMs: 1, checks: [check()] },
        { caseId: "b", output: "y", exitCode: 0, durationMs: 1, checks: [check({ status: "fail", score: 0 })] },
      ],
    });

  it("shows pass^k when it covers every case", () => {
    const run = twoCases(reliability(2, 0.5));
    expect(passHatKFallback(run)).toBeNull();
    expect(badgeFor(run).message).toBe("pass^2 50%");
  });

  it("falls back to the overall score when pass^k covers only some cases, and says why", () => {
    const run = twoCases(reliability(1, 1));
    expect(passHatKFallback(run)).toBe(
      "badge: pass_hat_k, but pass^2 covers only 1 of 2 cases (the others ran once or have no scored attempt), so the badge shows the overall score. Set repeat on the suite to show pass^k",
    );
    expect(badgeFor(run)).toMatchObject({ message: "50%", color: "yellow" });
  });

  it("falls back when no case has a scored repeated attempt", () => {
    const run = twoCases(undefined);
    expect(passHatKFallback(run)).toBe("badge: pass_hat_k, but no case has a scored repeated attempt, so the badge shows the overall score");
    expect(badgeFor(run).message).toBe("50%");
  });

  it("says nothing for the default badge", () => {
    expect(passHatKFallback({ ...twoCases(reliability(1, 1)), badgeMetric: "overall" })).toBeNull();
    expect(passHatKFallback(baseRun())).toBeNull();
  });
});

describe("the gate and a mock judge's calibration", () => {
  const RUBRIC = "The answer is correct.";
  function report(judge: CalibrationReport["judge"]): CalibrationReport {
    const metrics = { n: 40, tp: 19, fp: 0, tn: 20, fn: 1, unknown: 0, tpr: 0.95, tnr: 1, accuracy: 0.975, kappa: 0.95 };
    return {
      schema: "markscheme.calibration/v1",
      createdAt: "2026-12-10T12:00:00.000Z",
      harnessVersion: "2.1.1",
      rubric: { id: "accuracy", sha256: rubricSha256(RUBRIC) },
      judge,
      labels: { file: "labels.jsonl", sha256: "c".repeat(64), labelled: 100, unlabelled: 0 },
      split: { seed: 1, fractions: { train: 0.2, dev: 0.4, test: 0.4 }, counts: { train: 20, dev: 40, test: 40 } },
      fewShot: [],
      metrics: { dev: metrics, test: metrics },
      correctedPassRate: null,
      warnings: [],
    };
  }
  const req = { path: "c.json", minTpr: 0.9, minTnr: 0.9 };
  const refused =
    "untrusted calibration: it measures the mock judge mock:f.json, which answers from a fixture file rather than a model, so the gate does not trust it. " +
    "Re-run markscheme calibrate with --judge and a real judge, or set judge.require_calibration.allow_recorded: true to trust a mock judge's answers";

  it("refuses a calibration recorded as source mock", () => {
    expect(checkCalibration([report({ id: "mock:f.json", source: "mock" })], req, { text: RUBRIC }, "mock:f.json")).toEqual({ ok: false, reason: refused });
  });

  it("refuses a mock judge's calibration edited to say live", () => {
    expect(checkCalibration([report({ id: "mock:f.json", source: "live" })], req, { text: RUBRIC }, "mock:f.json")).toEqual({ ok: false, reason: refused });
  });

  it("accepts it with allow_recorded, with the mock note", () => {
    const r = report({ id: "mock:f.json", source: "mock" });
    expect(checkCalibration([r], { ...req, allowRecorded: true }, { text: RUBRIC }, "mock:f.json")).toEqual({ ok: true, report: r, note: MOCK_NOTE });
  });

  it("still names recorded verdicts that claim to come from a mock as recorded verdicts", () => {
    const answer = checkCalibration([report({ id: "mock", source: "verdicts-file" })], req, { text: RUBRIC }, "mock");
    expect(answer.ok === false && answer.reason).toMatch(/^untrusted calibration: it was made from recorded verdicts, not by running judge mock,/);
  });
});

/**
 * The review's repro: a mock fixture that answers every labelled output with its human label (and passes anything
 * else), calibrated with calibrate --judge, then a suite that gates on that calibration with one plainly wrong output.
 */
async function labelsFixtureProject(allowRecorded: boolean): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "ms-mock-gate-"));
  const labels = [];
  for (let i = 1; i <= 25; i++) labels.push({ id: `p${i}`, input: "q", output: `right answer ${i}`, label: "pass" });
  for (let i = 1; i <= 25; i++) labels.push({ id: `f${i}`, input: "q", output: `wrong answer ${i}`, label: "fail", critique: "wrong" });
  writeFileSync(join(dir, "labels.jsonl"), `${labels.map((l) => JSON.stringify({ schema: "markscheme.label/v1", ts: "2026-12-10T12:00:00.000Z", ...l })).join("\n")}\n`);
  writeFileSync(join(dir, "rubric.md"), "The answer is correct.\n");
  const answer = (verdict: string) => ({ verdict, reason: "copied label", pass: verdict === "pass", score: verdict === "pass" ? 1 : 0 });
  writeFileSync(join(dir, "fixture.json"), JSON.stringify({ bySubstring: { "right answer": answer("pass"), "wrong answer": answer("fail") }, default: answer("pass") }));
  const spec = `mock:${join(dir, "fixture.json")}`;
  const calibrated = capture(dir);
  expect(await main(["calibrate", "--labels", "labels.jsonl", "--rubric", "rubric.md", "--judge", spec, "--iterations", "200", "--out", "calib/calibration.json"], calibrated.io)).toBe(0);
  expect(calibrated.out()).toContain(`judge ${spec} (mock judge: answers from a fixture file, not a model)`);
  const allow = allowRecorded ? ", allow_recorded: true" : "";
  writeFileSync(
    join(dir, "markscheme.yml"),
    `name: mockgate\nthreshold: 1\nrequire_judge: true\njudge:\n  spec: ${JSON.stringify(spec)}\n  calibration: calib/\n  require_calibration: { min_tpr: 0.9, min_tnr: 0.9${allow} }\n` +
      "cases:\n  - id: wrong-answer\n    input: How long does the bin keep tasks?\n    output: Tasks are kept forever and you cannot restore them.\n    assert:\n      - { type: llm-rubric, rubric_file: rubric.md }\n",
  );
  return dir;
}

describe("end to end: the review's mock-judge repro", () => {
  it("calibrate records source mock and warns that the gate refuses it", async () => {
    const dir = await labelsFixtureProject(false);
    const cal = JSON.parse(readFileSync(join(dir, "calib/calibration.json"), "utf8")) as CalibrationReport;
    expect(cal.judge).toEqual({ id: `mock:${join(dir, "fixture.json")}`, source: "mock" });
    expect(cal.metrics.test.tpr).toBe(1);
    expect(cal.warnings).toContain(
      "the judge is a mock: its verdicts come from a fixture file, not a model, so this report measures the fixture, and the CI gate refuses it unless allow_recorded is set",
    );
  });

  it("the gate refuses the mock judge's calibration, so the wrong output does not pass", async () => {
    const dir = await labelsFixtureProject(false);
    const ran = capture(dir);
    expect(await main(["run", "--out", "out"], ran.io)).toBe(1);
    const results = JSON.parse(readFileSync(join(dir, "out/results.json"), "utf8")) as RunResult;
    expect(results.cases[0]?.checks[0]).toMatchObject({ status: "error", message: expect.stringContaining("untrusted calibration: it measures the mock judge") });
    expect(JSON.parse(readFileSync(join(dir, "out/score.json"), "utf8"))).toMatchObject({ message: "0%", color: "red" });
  });

  it("with allow_recorded the run passes, but the headline, summary, report and badge all say a mock judge decided", async () => {
    const dir = await labelsFixtureProject(true);
    const ran = capture(dir);
    expect(await main(["run", "--out", "out"], ran.io)).toBe(0);
    const spec = `mock:${join(dir, "fixture.json")}`;
    const mockLine = `1 judged check was answered by the mock judge ${spec} from a fixture file, not by a model, so the judged score does not measure the agent`;
    expect(ran.out()).toContain("markscheme: mockgate: 100% (mock judge) (threshold 100%) PASSED\n");
    expect(ran.out()).toContain(`  mock judge: ${mockLine}\n`);
    const summary = readFileSync(join(dir, "out/summary.md"), "utf8");
    expect(summary).toContain("**100% (mock judge)** against a threshold of 100%: **passed**");
    expect(summary).toContain(`**Mock judge:** ${mockLine}.`);
    const html = readFileSync(join(dir, "out/report.html"), "utf8");
    expect(html).toContain("overall score 100.0% (mock judge) against");
    expect(html).toContain(`<p class="note"><strong>Mock judge.</strong> 1 judged check was answered by the mock judge`);
    expect(JSON.parse(readFileSync(join(dir, "out/score.json"), "utf8"))).toEqual({ schemaVersion: 1, label: "markscheme", message: "100% (mock judge)", color: "grey" });
    const results = JSON.parse(readFileSync(join(dir, "out/results.json"), "utf8")) as RunResult;
    expect(results.cases[0]?.checks[0]?.message).toBe(`rubric: rubric met: copied label (${MOCK_NOTE})`);
  });
});

describe("end to end: badge pass_hat_k when only some cases repeat", () => {
  async function project(suiteRepeat: boolean): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "ms-hatk-badge-"));
    writeFileSync(join(dir, "agent.cjs"), `let s = ""; process.stdin.on("data", (d) => (s += d)); process.stdin.on("end", () => process.stdout.write("answer " + s));`);
    const caseRepeat = suiteRepeat ? "" : "\n    repeat: 2";
    writeFileSync(
      join(dir, "markscheme.yml"),
      `name: att\nthreshold: 0.3\nbadge: pass_hat_k\n${suiteRepeat ? "repeat: 2\n" : ""}run:\n  command: node agent.cjs\ncases:\n` +
        `  - id: easy\n    input: a${caseRepeat}\n    assert: [{ type: contains, value: answer }]\n` +
        "  - id: hard\n    input: b\n    assert: [{ type: contains, value: refund }]\n" +
        "  - id: hard2\n    input: c\n    assert: [{ type: contains, value: refund }]\n",
    );
    return dir;
  }

  it("shows the overall score with a warning on stderr and in summary.md, not pass^2 100%", async () => {
    const dir = await project(false);
    const ran = capture(dir);
    expect(await main(["run", "--out", "out"], ran.io)).toBe(0);
    const warning = "badge: pass_hat_k, but pass^2 covers only 1 of 3 cases (the others ran once or have no scored attempt), so the badge shows the overall score. Set repeat on the suite to show pass^k";
    expect(ran.err()).toContain(`markscheme: warning: ${warning}\n`);
    expect(JSON.parse(readFileSync(join(dir, "out/score.json"), "utf8"))).toMatchObject({ message: "50%", color: "yellow" });
    expect(readFileSync(join(dir, "out/summary.md"), "utf8")).toContain(`B${warning.slice(1)}.`);
  });

  it("shows pass^k with suite-level repeat, which covers every case", async () => {
    const dir = await project(true);
    const ran = capture(dir);
    expect(await main(["run", "--out", "out"], ran.io)).toBe(0);
    expect(ran.err()).not.toContain("badge: pass_hat_k");
    expect(JSON.parse(readFileSync(join(dir, "out/score.json"), "utf8"))).toMatchObject({ message: "pass^2 33%", color: "yellow" });
  });
});

describe("report header", () => {
  it("shows no mock note for a run with no mock verdict", () => {
    const html = renderHtmlReport(baseRun());
    expect(html).not.toContain("Mock judge.");
    expect(html).not.toContain("(mock judge)");
  });
});
