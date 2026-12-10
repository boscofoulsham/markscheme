import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import type { Judge, JudgeResponse, RunResult } from "../src/types.ts";

// Other builders' modules are mocked so these tests only exercise the CLI.
const judgeState = { available: false, specs: [] as Array<string | undefined>, cacheDirs: [] as Array<string | undefined> };
vi.mock("../src/judge/index.ts", () => ({
  createJudge: (spec: string | undefined, _env: unknown, opts: { cacheDir?: string }): Judge => {
    judgeState.specs.push(spec);
    judgeState.cacheDirs.push(opts.cacheDir);
    if (spec === "bogus") throw new Error('Unknown judge provider "bogus"');
    return {
      id: spec ?? "none",
      available: () => judgeState.available,
      async judge<T>(): Promise<JudgeResponse<T>> {
        return { status: "ok", output: { pass: true, score: 1, reason: "fine" } as T, model: "mock", cached: false };
      },
    };
  },
}));
vi.mock("../src/copy/checks.ts", () => ({ findEmDashes: () => [], findAmericanSpellings: () => [] }));
const weeklyCalls: unknown[] = [];
vi.mock("../src/handbacks/index.ts", () => ({
  runWeekly: async (opts: unknown) => {
    weeklyCalls.push(opts);
    return { schema: "markscheme.weekly/v1", week: "2026-W49", generatedAt: "", byAgentModel: [], lessons: [], markdown: "# Weekly report 2026-W49" };
  },
}));
const copyCalls: unknown[] = [];
let copyResult: RunResult;
vi.mock("../src/copy/index.ts", () => ({
  runCopyCheck: async (opts: unknown) => {
    copyCalls.push(opts);
    return copyResult;
  },
}));

const { main, renderSummary } = await import("../src/cli.ts");

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ms-cli-"));
}

function capture(cwd: string, env: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env, cwd },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

const PASSING = `
name: cli-suite
threshold: 0.8
cases:
  - id: hello
    input: hi
    output: "Hello | world"
    assert:
      - type: contains
        value: "Hello |"
      - type: llm-rubric
        value: Is friendly.
`;

beforeEach(() => {
  judgeState.available = false;
  judgeState.specs = [];
  judgeState.cacheDirs = [];
  weeklyCalls.length = 0;
  copyCalls.length = 0;
});

describe("markscheme run", () => {
  it("writes results, badge and summary, and exits 0 when passing", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "markscheme.yml"), PASSING);
    const stepSummary = join(dir, "step.md");
    const ghOutput = join(dir, "gh-output");
    const c = capture(dir, { GITHUB_STEP_SUMMARY: stepSummary, GITHUB_OUTPUT: ghOutput });
    expect(await main(["run"], c.io)).toBe(0);

    const results = JSON.parse(readFileSync(join(dir, ".markscheme/results.json"), "utf8")) as RunResult;
    expect(results).toMatchObject({ schema: "markscheme.run/v1", suite: "cli-suite", passed: true, judge: { id: "none", available: false } });
    expect(JSON.parse(readFileSync(join(dir, ".markscheme/score.json"), "utf8"))).toEqual({
      schemaVersion: 1,
      label: "markscheme",
      message: "100% (no judge)",
      color: "9cf",
    });
    const md = readFileSync(join(dir, ".markscheme/summary.md"), "utf8");
    expect(md).toContain("| hello | contains#0 | pass | 100% |");
    expect(md).toContain("| hello | llm-rubric#1 | skipped |");
    expect(md).toContain('contains "Hello \\|"');
    expect(readFileSync(stepSummary, "utf8")).toContain("## markscheme: cli-suite");
    expect(readFileSync(ghOutput, "utf8")).toBe("score=1\npassed=true\njudge-skipped=1\n");
    expect(c.out()).toMatch(/cli-suite: 100% \(no judge\) \(threshold 80%\) PASSED/);
    // run uses no judge disk cache unless --judge-cache is given (the agent can write to .markscheme).
    expect(judgeState.cacheDirs[0]).toBeUndefined();
  });

  it("exits 1 with --require-judge when the judge is skipped", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "markscheme.yml"), PASSING);
    const c = capture(dir);
    expect(await main(["run", "--require-judge", "--out", "out"], c.io)).toBe(1);
    expect(c.out()).toMatch(/FAILED/);
    expect(c.out()).toMatch(/judge required but 1 judged check was skipped/);
    expect(existsSync(join(dir, "out/results.json"))).toBe(true);
  });

  it("passes the --judge spec over the config judge and uses it when available", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "suite.yml"), `judge: anthropic:claude-haiku-5-5\n${PASSING}`);
    judgeState.available = true;
    const c = capture(dir);
    expect(await main(["run", "--config", "suite.yml", "--judge", "mock", "--require-judge"], c.io)).toBe(0);
    expect(judgeState.specs).toEqual(["mock"]);
    const results = JSON.parse(readFileSync(join(dir, ".markscheme/results.json"), "utf8")) as RunResult;
    expect(results.summary.judged).toBe(1);

    expect(await main(["run", "--config", "suite.yml"], capture(dir).io)).toBe(0);
    expect(judgeState.specs[1]).toBe("anthropic:claude-haiku-5-5");
  });

  it("exits 1 below the threshold", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "markscheme.yml"), "cases: [{ id: a, output: x, assert: [{ type: contains, value: y }] }]\n");
    const c = capture(dir);
    expect(await main(["run"], c.io)).toBe(1);
    expect(c.out()).toMatch(/below the threshold/);
  });

  it("exits 2 on config errors, bad flags and bad judge specs", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "markscheme.yml"), "threshold: lots\ncases: []\n");
    let c = capture(dir);
    expect(await main(["run"], c.io)).toBe(2);
    expect(c.err()).toMatch(/threshold: expected a number/);

    c = capture(dir);
    expect(await main(["run", "--config", "missing.yml"], c.io)).toBe(2);
    expect(c.err()).toMatch(/file not found/);

    c = capture(dir);
    expect(await main(["run", "--nonsense"], c.io)).toBe(2);
    expect(c.err()).toMatch(/Unknown option/);

    writeFileSync(join(dir, "ok.yml"), PASSING);
    c = capture(dir);
    expect(await main(["run", "--config", "ok.yml", "--judge", "bogus"], c.io)).toBe(2);
    expect(c.err()).toMatch(/Unknown judge provider/);
  });

  it("runs commands relative to the config file", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "markscheme.yml"),
      `run:\n  command: node -e "process.stdin.pipe(process.stdout)"\ncases:\n  - id: a\n    input: ping\n    assert: [{ type: equals, value: ping }, { type: exit-code }]\n`,
    );
    const elsewhere = tempDir();
    expect(await main(["run", "--config", join(dir, "markscheme.yml")], capture(elsewhere).io)).toBe(0);
    expect(existsSync(join(elsewhere, ".markscheme/results.json"))).toBe(true);
  });
});

describe("markscheme badge", () => {
  it("prints badge JSON from a results file with a custom label", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "markscheme.yml"), PASSING);
    await main(["run"], capture(dir).io);
    const c = capture(dir);
    expect(await main(["badge", "--results", ".markscheme/results.json", "--label", "evals"], c.io)).toBe(0);
    expect(JSON.parse(c.out())).toMatchObject({ label: "evals", message: "100% (no judge)" });
  });

  it("exits 2 without --results or with a bad file", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "x.json"), '{"hello": 1}');
    expect(await main(["badge"], capture(dir).io)).toBe(2);
    expect(await main(["badge", "--results", "x.json"], capture(dir).io)).toBe(2);
    expect(await main(["badge", "--results", "none.json"], capture(dir).io)).toBe(2);
  });
});

describe("markscheme weekly", () => {
  it("calls runWeekly and prints the markdown", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "mem", "evals", "handbacks"), { recursive: true });
    const c = capture(dir);
    expect(await main(["weekly", "--dir", "mem", "--week", "2026-W49", "--write-lessons"], c.io)).toBe(0);
    expect(c.out()).toBe("# Weekly report 2026-W49\n");
    expect(weeklyCalls[0]).toMatchObject({ dir: join(dir, "mem"), week: "2026-W49", writeLessons: true, judge: { id: "none" } });
  });

  it("refuses a --dir that does not exist, and warns when it has no evals/handbacks", async () => {
    const dir = tempDir();
    const c = capture(dir);
    expect(await main(["weekly", "--dir", "missing", "--week", "2026-W49"], c.io)).toBe(2);
    expect(c.err()).toMatch(/--dir missing does not exist: point it at your memory clone/);
    mkdirSync(join(dir, "empty"));
    const c2 = capture(dir);
    expect(await main(["weekly", "--dir", "empty", "--week", "2026-W49"], c2.io)).toBe(0);
    expect(c2.err()).toContain("empty has no evals/handbacks folder");
  });

  it("rejects a malformed week", async () => {
    const c = capture(tempDir());
    expect(await main(["weekly", "--week", "2026-49"], c.io)).toBe(2);
    expect(c.err()).toMatch(/--week must look like 2026-W49/);
  });
});

describe("markscheme copy", () => {
  const copyRun = (overall: number, judgeSkipped: number): RunResult => ({
    schema: "markscheme.run/v1",
    suite: "copy",
    startedAt: "2026-12-05T10:00:00.000Z",
    finishedAt: "2026-12-05T10:00:01.000Z",
    harnessVersion: "0.1.0",
    judge: { id: null, available: false },
    threshold: 0.8,
    passed: overall >= 0.8,
    failureReasons: overall >= 0.8 ? [] : ["score below threshold"],
    summary: { deterministic: overall, judged: null, overall, counts: { pass: 1, fail: 0, skipped: judgeSkipped, error: 0 }, judgeSkipped },
    cases: [
      {
        caseId: "page.md",
        output: "",
        exitCode: null,
        durationMs: 0,
        checks: [{ id: "copy:em-dash", kind: "no-em-dash", status: "pass", score: 1, weight: 1, judged: false, message: "none", location: { file: "page.md", line: 3 } }],
      },
    ],
  });

  it("passes files and options through and writes results", async () => {
    const dir = tempDir();
    copyResult = copyRun(1, 0);
    const c = capture(dir);
    expect(await main(["copy", "a.md", "b.md", "--sources", "sources.yml", "--config", "copy.yml", "--out", "o"], c.io)).toBe(0);
    expect(copyCalls[0]).toMatchObject({ files: ["a.md", "b.md"], sourcesFile: "sources.yml", configFile: "copy.yml", cwd: dir, judge: { id: "none" } });
    expect(readFileSync(join(dir, "o/summary.md"), "utf8")).toContain("| page.md | no-em-dash (page.md:3) | pass |");
  });

  it("writes to .markscheme/copy by default, so a run's results.json in .markscheme is kept", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".markscheme"), { recursive: true });
    writeFileSync(join(dir, ".markscheme/results.json"), "{\"kept\":true}");
    copyResult = copyRun(1, 0);
    expect(await main(["copy", "a.md"], capture(dir).io)).toBe(0);
    expect(readFileSync(join(dir, ".markscheme/results.json"), "utf8")).toBe("{\"kept\":true}");
    expect(existsSync(join(dir, ".markscheme/copy/results.json"))).toBe(true);
  });

  it("exits 1 on failure, and on a skipped judge with --require-judge", async () => {
    const dir = tempDir();
    copyResult = copyRun(0.5, 0);
    expect(await main(["copy", "a.md"], capture(dir).io)).toBe(1);
    copyResult = copyRun(1, 2);
    expect(await main(["copy", "a.md"], capture(dir).io)).toBe(0);
    copyResult = copyRun(1, 2);
    const c = capture(dir);
    expect(await main(["copy", "a.md", "--require-judge"], c.io)).toBe(1);
    expect(c.out()).toMatch(/judge required/);
  });

  it("uses claims.judge from copy.yml when --judge is not given (regression: it was ignored)", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "copy.yml"), "claims:\n  judge: anthropic:claude-haiku-5-5\n");
    copyResult = copyRun(1, 0);
    await main(["copy", "a.md", "--config", "copy.yml"], capture(dir).io);
    expect(judgeState.specs.at(-1)).toBe("anthropic:claude-haiku-5-5");
    await main(["copy", "a.md", "--config", "copy.yml", "--judge", "none"], capture(dir).io);
    expect(judgeState.specs.at(-1)).toBe("none");
  });

  it("exits 2 with no files", async () => {
    expect(await main(["copy"], capture(tempDir()).io)).toBe(2);
  });
});

describe("markscheme export-promptfoo", () => {
  it("prints promptfoo YAML with notes as comments", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "markscheme.yml"), PASSING.replace("value: Is friendly.", "value: Is friendly.\n      - type: no-em-dash"));
    const c = capture(dir);
    expect(await main(["export-promptfoo"], c.io)).toBe(0);
    expect(c.out()).toMatch(/^# Exported from markscheme/);
    expect(c.out()).toMatch(/hello: no-em-dash#2/);
    const doc = parseYaml(c.out()) as Record<string, unknown>;
    expect(doc.providers).toEqual(["echo"]);
    expect(doc.comment).toBeUndefined();
  });
});

describe("misc", () => {
  it("prints the version and help, and rejects unknown commands", async () => {
    let c = capture(tempDir());
    expect(await main(["--version"], c.io)).toBe(0);
    expect(c.out()).toMatch(/^\d+\.\d+\.\d+\n$/);
    c = capture(tempDir());
    expect(await main(["--help"], c.io)).toBe(0);
    expect(c.out()).toMatch(/Usage:/);
    c = capture(tempDir());
    expect(await main(["frobnicate"], c.io)).toBe(2);
    expect(c.err()).toMatch(/unknown command "frobnicate"/);
    expect(await main([], capture(tempDir()).io)).toBe(2);
  });

  it("renders failure reasons in the summary", () => {
    const md = renderSummary({
      schema: "markscheme.run/v1",
      suite: "s",
      startedAt: "",
      finishedAt: "",
      harnessVersion: "0.1.0",
      judge: { id: null, available: false },
      threshold: 0.8,
      passed: false,
      failureReasons: ["score 50% is below the threshold of 80%"],
      summary: { deterministic: 0.5, judged: null, overall: 0.5, counts: { pass: 1, fail: 1, skipped: 0, error: 0 }, judgeSkipped: 0 },
      cases: [{ caseId: "empty", output: "", exitCode: null, durationMs: 0, checks: [] }],
    });
    expect(md).toContain("**failed**");
    expect(md).toContain("- score 50% is below the threshold of 80%");
    expect(md).toContain("Judge: none.");
    expect(md).toContain("| empty | (none) |");
  });
});
