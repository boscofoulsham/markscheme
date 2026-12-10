// Judge escalation, switched on: judge.escalate_to in the suite and --escalate-to on run, rejudge and copy ask a
// second judge once when the first cannot decide ("unknown" from a calibrated rubric, "unclear" from a claim).
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MOCK_NOTE } from "../src/calibrate/gate.ts";
import { main } from "../src/cli.ts";
import { ConfigError, parseSuite } from "../src/config.ts";
import { createMockJudge, withEscalation } from "../src/judge/index.ts";
import type { CheckResult, Judge, JudgeRequest, RunResult } from "../src/types.ts";

function capture(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: {}, cwd }, out: () => out.join(""), err: () => err.join("") };
}

const request = (schema: Record<string, unknown>): JudgeRequest => ({ rubricId: "r", rubric: "r", input: "i", schema });
const VERDICT_SCHEMA = {
  type: "object",
  properties: { verdict: { type: "string", enum: ["pass", "fail", "unknown", "unclear"] }, reason: { type: "string" } },
  required: ["verdict", "reason"],
  additionalProperties: false,
};
const V1_SCHEMA = {
  type: "object",
  properties: { pass: { type: "boolean" }, score: { type: "number" }, reason: { type: "string" } },
  required: ["pass", "score", "reason"],
  additionalProperties: false,
};

/** A mock judge that counts its calls. */
function counted(answer: unknown, id: string, available = true): Judge & { calls: number } {
  const inner = createMockJudge({ default: answer }, id);
  const judge = {
    id,
    calls: 0,
    available: () => available,
    judge: async <T>(req: JudgeRequest) => {
      judge.calls++;
      return inner.judge<T>(req);
    },
  };
  return judge;
}

describe("withEscalation", () => {
  it.each(["unknown", "unclear"])("asks the second judge once when the first answers %s", async (verdict) => {
    const base = counted({ verdict, reason: "cannot tell" }, "base");
    const strong = counted({ verdict: "pass", reason: "clear" }, "strong");
    const res = await withEscalation(base, strong).judge(request(VERDICT_SCHEMA));
    expect(res).toMatchObject({ status: "ok", output: { verdict: "pass", reason: "clear" } });
    expect([base.calls, strong.calls]).toEqual([1, 1]);
  });

  it("does not escalate a decided answer or a v1 rubric answer, and keeps the base judge's id", async () => {
    const strong = counted({ verdict: "pass", reason: "clear" }, "strong");
    for (const [answer, schema] of [[{ verdict: "fail", reason: "no" }, VERDICT_SCHEMA], [{ pass: false, score: 0, reason: "no" }, V1_SCHEMA]] as const) {
      const judge = withEscalation(counted(answer, "base"), strong);
      expect(judge.id).toBe("base");
      expect(await judge.judge(request(schema))).toMatchObject({ status: "ok", output: answer });
    }
    expect(strong.calls).toBe(0);
  });

  it("keeps the undecided answer when the second judge is unavailable", async () => {
    const strong = counted({ verdict: "pass", reason: "clear" }, "strong", false);
    const res = await withEscalation(counted({ verdict: "unknown", reason: "cannot tell" }, "base"), strong).judge(request(VERDICT_SCHEMA));
    expect(res).toMatchObject({ output: { verdict: "unknown" } });
    expect(strong.calls).toBe(0);
  });
});

describe("judge.escalate_to in the suite file", () => {
  const suite = (judge: string) => `name: t\njudge: ${judge}\ncases:\n  - id: a\n    output: x\n    assert:\n      - type: contains\n        value: x\n`;

  it("is read into judgeEscalateTo, trimmed", () => {
    expect(parseSuite(suite("{ spec: mock, escalate_to: ' anthropic:claude-sonnet-5-5 ' }"), tmpdir()).judgeEscalateTo).toBe("anthropic:claude-sonnet-5-5");
    expect(parseSuite(suite("mock"), tmpdir()).judgeEscalateTo).toBeUndefined();
  });

  it("must be a non-empty spec string", () => {
    for (const bad of ["{ spec: mock, escalate_to: '' }", "{ spec: mock, escalate_to: 3 }"]) {
      expect(() => parseSuite(suite(bad), tmpdir()), bad).toThrow(ConfigError);
    }
    expect(() => parseSuite(suite("{ spec: mock, escalate_to: '  ' }"), tmpdir())).toThrow("judge.escalate_to: must not be empty");
  });
});

/**
 * A calibrated suite whose base judge cannot decide. The calibration report is rewritten as a calibration of that mock
 * judge. The gate trusts a mock judge's calibration only with allow_recorded, and the messages then carry MOCK_NOTE.
 */
function calibratedProject(escalate: string | undefined): string {
  const dir = mkdtempSync(join(tmpdir(), "ms-escalate-"));
  copyFileSync(new URL("../examples/calibration/rubric.md", import.meta.url), join(dir, "rubric.md"));
  const base = `mock:${join(dir, "base.json")}`;
  const report = JSON.parse(readFileSync(new URL("../examples/calibration/calibration.json", import.meta.url), "utf8")) as { judge: { id: string; source: string; verdictsFile?: string } };
  report.judge = { id: base, source: "mock" };
  writeFileSync(join(dir, "calibration.json"), JSON.stringify(report));
  writeFileSync(join(dir, "base.json"), JSON.stringify({ default: { verdict: "unknown", reason: "cannot tell" } }));
  writeFileSync(join(dir, "strong.json"), JSON.stringify({ default: { verdict: "pass", reason: "clearly meets it" } }));
  const escalateLine = escalate === undefined ? "" : `\n  escalate_to: ${JSON.stringify(escalate.replace("DIR", dir))}`;
  writeFileSync(
    join(dir, "markscheme.yml"),
    `name: escalation\nthreshold: 0.5\njudge:\n  spec: ${JSON.stringify(base)}\n  calibration: calibration.json\n  require_calibration: { allow_recorded: true }${escalateLine}\n` +
      "cases:\n  - id: a\n    input: How long does the bin keep tasks?\n    output: Thirty days.\n    assert:\n      - type: llm-rubric\n        rubric_file: rubric.md\n",
  );
  return dir;
}

const rubricCheck = (dir: string, out: string) => (JSON.parse(readFileSync(join(dir, out, "results.json"), "utf8")) as RunResult).cases[0]?.checks[0] as CheckResult;

describe("escalation in run and rejudge", () => {
  it("run without escalation fails a check the judge could not decide", async () => {
    const dir = calibratedProject(undefined);
    expect(await main(["run", "--out", "out"], capture(dir).io)).toBe(1);
    expect(rubricCheck(dir, "out")).toMatchObject({ status: "fail", message: `rubric: judge could not decide: cannot tell (${MOCK_NOTE})` });
  });

  it("run with judge.escalate_to asks the second judge, under the base judge's calibration", async () => {
    const dir = calibratedProject("mock:DIR/strong.json");
    expect(await main(["run", "--out", "out"], capture(dir).io)).toBe(0);
    const check = rubricCheck(dir, "out");
    expect(check).toMatchObject({ status: "pass", message: `rubric: rubric met: clearly meets it (${MOCK_NOTE})` });
    expect(check.details?.calibration).toMatchObject({ judge: `mock:${join(dir, "base.json")}` });
  });

  it("--escalate-to on run and rejudge switches it on without the suite key", async () => {
    const dir = calibratedProject(undefined);
    const strong = `mock:${join(dir, "strong.json")}`;
    expect(await main(["run", "--escalate-to", strong, "--out", "out"], capture(dir).io)).toBe(0);
    expect(rubricCheck(dir, "out").status).toBe("pass");
    expect(await main(["run", "--defer-judge", "--out", "eval"], capture(dir).io)).toBe(0);
    expect(await main(["rejudge", "--results", "eval/results.json", "--out", "plain"], capture(dir).io)).toBe(1);
    expect(rubricCheck(dir, "plain").status).toBe("fail");
    expect(await main(["rejudge", "--results", "eval/results.json", "--escalate-to", strong, "--out", "escalated"], capture(dir).io)).toBe(0);
    expect(rubricCheck(dir, "escalated").status).toBe("pass");
  });

  it("rejudge reads judge.escalate_to from the suite file", async () => {
    const dir = calibratedProject("mock:DIR/strong.json");
    await main(["run", "--defer-judge", "--out", "eval"], capture(dir).io);
    expect(await main(["rejudge", "--results", "eval/results.json", "--out", "judged"], capture(dir).io)).toBe(0);
    expect(rubricCheck(dir, "judged")).toMatchObject({ status: "pass", message: `rubric: rubric met: clearly meets it (${MOCK_NOTE})` });
  });
});

describe("escalation in copy", () => {
  it("--escalate-to asks the second judge about a claim the first found unclear", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-escalate-copy-"));
    copyFileSync(new URL("./fixtures/copy/sources.yml", import.meta.url), join(dir, "sources.yml"));
    writeFileSync(join(dir, "page.md"), "Keeping a regular bedtime improves sleep quality by 20%.\n");
    writeFileSync(join(dir, "base.json"), JSON.stringify({ default: { verdict: "unclear", source_id: null, quote: null, reasoning: "cannot tell" } }));
    const quote = "associated with a 20% improvement in self-rated sleep quality";
    writeFileSync(join(dir, "strong.json"), JSON.stringify({ default: { verdict: "supported", source_id: "fictional-bedtime", quote, reasoning: "the source says so" } }));
    const args = ["copy", "page.md", "--sources", "sources.yml", "--judge", `mock:${join(dir, "base.json")}`];
    const claim = (out: string) => (JSON.parse(readFileSync(join(dir, out, "results.json"), "utf8")) as RunResult).cases.flatMap((c) => c.checks).find((k) => k.kind === "claim");
    await main([...args, "--out", "plain"], capture(dir).io);
    expect(claim("plain")).toMatchObject({ status: "fail", details: { verdict: "unclear" } });
    await main([...args, "--escalate-to", `mock:${join(dir, "strong.json")}`, "--out", "escalated"], capture(dir).io);
    expect(claim("escalated")).toMatchObject({ status: "pass", details: { verdict: "supported", sourceId: "fictional-bedtime" } });
  });
});
