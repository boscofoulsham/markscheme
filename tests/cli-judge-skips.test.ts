// A judge that seemed available at the start but skipped judged checks (a claude-cli judge that is not signed in, say)
// says why on stderr, once per reason, as an unavailable judge already does. Review round 13, nit 9.1.
import { describe, expect, it } from "vitest";
import { noteJudgeSkips } from "../src/cli.ts";
import type { CheckResult, RunResult } from "../src/types.ts";

const check = (status: CheckResult["status"], message: string): CheckResult => ({ id: `c:${message}`, kind: "llm-rubric", status, score: status === "pass" ? 1 : 0, weight: 1, judged: true, message });

function run(judge: RunResult["judge"], checks: CheckResult[]): RunResult {
  return { judge, cases: [{ caseId: "a", output: "", exitCode: 0, durationMs: 0, checks }] } as unknown as RunResult;
}

function capture() {
  const err: string[] = [];
  return { io: { stderr: (t: string) => void err.push(t) }, err: () => err.join("") };
}

describe("noteJudgeSkips", () => {
  it("prints each skip reason once", () => {
    const c = capture();
    noteJudgeSkips(run({ id: "claude-cli", available: true }, [check("skipped", "judge skipped: claude CLI is not signed in"), check("skipped", "judge skipped: claude CLI is not signed in")]), c.io);
    expect(c.err()).toBe("markscheme: judge claude-cli skipped judged checks: claude CLI is not signed in\n");
  });

  it("says nothing when nothing was skipped, with no judge, or for a judge already reported as unavailable", () => {
    const c = capture();
    noteJudgeSkips(run({ id: "claude-cli", available: true }, [check("pass", "ok")]), c.io);
    noteJudgeSkips(run({ id: "none", available: false }, [check("skipped", "judge skipped: no judge")]), c.io);
    noteJudgeSkips(run({ id: null, available: false }, [check("skipped", "judge skipped: no judge")]), c.io);
    noteJudgeSkips(run({ id: "anthropic:claude-haiku-5-5", available: false }, [check("skipped", "judge skipped: key not set")]), c.io);
    expect(c.err()).toBe("");
  });

  it("prints at most 3 reasons, each on one line of at most 200 characters", () => {
    const c = capture();
    const long = `judge skipped: ${"x".repeat(300)}\nsecond line`;
    noteJudgeSkips(run({ id: "j", available: true }, [check("skipped", long), check("skipped", "judge skipped: b"), check("skipped", "judge skipped: c"), check("skipped", "judge skipped: d")]), c.io);
    const lines = c.err().trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]!.length).toBeLessThan(260);
  });
});

describe("rejudge says why a judge skipped (review round 15, nit 7.1)", () => {
  it("prints the reason on stderr when a claude-cli judge is not signed in", async () => {
    const { chmodSync, mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { main } = await import("../src/cli.ts");
    const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-skip-"));
    const bin = join(dir, "claude");
    writeFileSync(bin, `#!/bin/sh\necho '{"type":"result","is_error":true,"result":"Invalid API key. Please run /login"}'\nexit 1\n`);
    chmodSync(bin, 0o755);
    writeFileSync(join(dir, "markscheme.yml"), "name: s\nthreshold: 0.5\ncases:\n  - id: c\n    output: hello\n    assert:\n      - { type: llm-rubric, value: says hello }\n");
    const err: string[] = [];
    const out: string[] = [];
    const io = { cwd: dir, stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: { PATH: process.env.PATH, MARKSCHEME_CLAUDE_BIN: bin } };
    await main(["run", "--defer-judge", "--out", "eval"], io);
    err.length = 0;
    await main(["rejudge", "--results", "eval/results.json", "--judge", "claude-cli", "--out", "judged"], io);
    expect(err.join("")).toMatch(/markscheme: judge claude-cli\S* skipped judged checks: .*sign/i);
    expect(out.join("")).toMatch(/judged 1 rubric check again with claude-cli\S*; the judge skipped 1 of them \(see stderr\)/);
  });
});
