// Round 7 review, 5.1 and 7.1: a case's `traces:` path outside the suite folder (absolute, "../" or "~/") passed in
// the run and became an error in rejudge, because the run stored such a file under a placeholder name and rejudge
// refused every stored file outside the suite and results folders. The run now stores it as the `traces:` entry that
// gave it, and rejudge reads that entry again from the suite file. These tests run the real CLI, run then rejudge, in
// a child process (so `~` is expanded from a temporary HOME).
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSuite } from "../src/config.ts";
import { createMockJudge } from "../src/judge/index.ts";
import { loadAttemptTraces, rejudgeRun } from "../src/rejudge/index.ts";
import { expandHome, OUTSIDE_FOLDERS_NOTE, runSuite, storedTracePath, suiteTracesEntry, suiteTracesMarker } from "../src/runner.ts";
import type { RunResult, SuiteCase } from "../src/types.ts";

const CLI = resolve(import.meta.dirname, "../src/cli.ts");

const span = (id: string, tool: string) =>
  JSON.stringify({ trace_id: "0123456789abcdef0123456789abcdef", span_id: id, name: `execute_tool ${tool}`, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": tool } });

const BOOKING = `${span("0000000000000001", "book_table")}\n`;

function suiteFile(traces: string): string {
  return `name: outside
threshold: 1
cases:
  - id: a
    input: x
    output: y
    traces: ${JSON.stringify(traces)}
    assert:
      - { type: tool-called, value: book_table }
      - { type: tool-not-called, value: cancel_booking }
`;
}

interface Cli {
  code: number | null;
  stdout: string;
  stderr: string;
}

function cli(cwd: string, args: string[], home: string): Cli {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.MARKSCHEME_JUDGE;
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8" });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** A temporary root with a suite folder and a home folder; the suite file uses `traces` (made by `place`). */
function layout(traces: (root: string) => string): { root: string; suite: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), "ms-outside-traces-"));
  const suite = join(root, "repo", "evals");
  const home = join(root, "home");
  mkdirSync(suite, { recursive: true });
  mkdirSync(home);
  writeFileSync(join(suite, "markscheme.yml"), suiteFile(traces(root)));
  return { root, suite, home };
}

function runThenRejudge(suite: string, home: string): { run: Cli; rejudge: Cli; stored: RunResult; rejudged: RunResult } {
  const run = cli(suite, ["run", "--out", ".markscheme"], home);
  const stored = JSON.parse(readFileSync(join(suite, ".markscheme/results.json"), "utf8")) as RunResult;
  const rejudge = cli(suite, ["rejudge", "--results", ".markscheme/results.json", "--out", ".markscheme/rejudged", "--judge", "none"], home);
  const rejudged = existsSync(join(suite, ".markscheme/rejudged/results.json"))
    ? (JSON.parse(readFileSync(join(suite, ".markscheme/rejudged/results.json"), "utf8")) as RunResult)
    : stored;
  return { run, rejudge, stored, rejudged };
}

const statuses = (run: RunResult) => run.cases[0]?.checks.map((k) => k.status);

describe("a traces: path outside the suite folder passes in the run and in rejudge", () => {
  it("an absolute path", () => {
    const { root, suite, home } = layout((r) => join(r, "fixtures", "good-booking.jsonl"));
    mkdirSync(join(root, "fixtures"));
    writeFileSync(join(root, "fixtures", "good-booking.jsonl"), BOOKING);
    const { run, rejudge, stored, rejudged } = runThenRejudge(suite, home);
    expect(run.code, run.stderr).toBe(0);
    expect(stored.cases[0]?.traceFiles).toEqual(["[suite traces: entry 1] good-booking.jsonl"]);
    expect(JSON.stringify(stored)).not.toContain(root);
    expect(rejudge.code, rejudge.stdout + rejudge.stderr).toBe(0);
    expect(statuses(rejudged)).toEqual(["pass", "pass"]);
    expect(rejudged.cases[0]?.usage?.toolCalls).toBe(1);
  });

  it("a ../ path", () => {
    const { root, suite, home } = layout(() => "../fixtures/good-booking.jsonl");
    mkdirSync(join(root, "repo", "fixtures"));
    writeFileSync(join(root, "repo", "fixtures", "good-booking.jsonl"), BOOKING);
    const { run, rejudge, stored, rejudged } = runThenRejudge(suite, home);
    expect(run.code, run.stderr).toBe(0);
    expect(stored.cases[0]?.traceFiles).toEqual(["[suite traces: entry 1] good-booking.jsonl"]);
    expect(rejudge.code, rejudge.stdout + rejudge.stderr).toBe(0);
    expect(statuses(rejudged)).toEqual(["pass", "pass"]);
  });

  it("a ~ path to a Claude Code style session folder, read from HOME in both", () => {
    const { root, suite, home } = layout(() => "~/.claude/projects/p/sess");
    const project = join(home, ".claude", "projects", "p");
    mkdirSync(join(project, "sess", "subagents"), { recursive: true });
    writeFileSync(join(project, "sess.jsonl"), BOOKING);
    writeFileSync(join(project, "sess", "subagents", "agent-1.jsonl"), `${span("0000000000000002", "check_menu")}\n`);
    const { run, rejudge, stored, rejudged } = runThenRejudge(suite, home);
    expect(run.code, run.stderr).toBe(0);
    expect(stored.cases[0]?.traceFiles).toEqual(["[suite traces: entry 1] sess.jsonl", join("[suite traces: entry 1] sess", "subagents", "agent-1.jsonl")]);
    expect(JSON.stringify(stored)).not.toContain(root);
    expect(rejudge.code, rejudge.stdout + rejudge.stderr).toBe(0);
    expect(statuses(rejudged)).toEqual(["pass", "pass"]);
    expect(rejudged.cases[0]?.usage?.toolCalls).toBe(2);
  });

  it("finds a failure again too: a forged pass does not survive rejudge", () => {
    const { root, suite, home } = layout(() => "../fixtures/cancel.jsonl");
    mkdirSync(join(root, "repo", "fixtures"));
    writeFileSync(join(root, "repo", "fixtures", "cancel.jsonl"), `${BOOKING}${span("0000000000000003", "cancel_booking")}\n`);
    expect(cli(suite, ["run"], home).code).toBe(1);
    const path = join(suite, ".markscheme/results.json");
    const forged = JSON.parse(readFileSync(path, "utf8")) as RunResult;
    Object.assign(forged.cases[0]?.checks[1] ?? {}, { status: "pass", score: 1 });
    writeFileSync(path, JSON.stringify(forged));
    const rejudge = cli(suite, ["rejudge", "--results", ".markscheme/results.json", "--out", ".markscheme/rejudged", "--judge", "none"], home);
    expect(rejudge.code).toBe(1);
    const rejudged = JSON.parse(readFileSync(join(suite, ".markscheme/rejudged/results.json"), "utf8")) as RunResult;
    expect(statuses(rejudged)).toEqual(["pass", "fail"]);
  });
});

describe("three jobs: the judge job's checkout has the same suite but not the outside file", () => {
  it("fails closed with an error that names the traces: entry and the file", () => {
    const { root, suite, home } = layout(() => "../fixtures/good-booking.jsonl");
    mkdirSync(join(root, "repo", "fixtures"));
    writeFileSync(join(root, "repo", "fixtures", "good-booking.jsonl"), BOOKING);
    expect(cli(suite, ["run", "--defer-judge"], home).code).toBe(0);
    // The judge job: a fresh checkout of the suite folder only, with the eval job's artefact in .markscheme.
    const judgeSuite = join(root, "judge", "repo", "evals");
    mkdirSync(judgeSuite, { recursive: true });
    cpSync(join(suite, "markscheme.yml"), join(judgeSuite, "markscheme.yml"));
    cpSync(join(suite, ".markscheme"), join(judgeSuite, ".markscheme"), { recursive: true });
    const rejudge = cli(judgeSuite, ["rejudge", "--results", ".markscheme/results.json", "--judge", "none"], home);
    expect(rejudge.code).toBe(1);
    expect(rejudge.stdout).toContain("[suite traces: entry 1] good-booking.jsonl: trace path not found");
    const rejudged = JSON.parse(readFileSync(join(judgeSuite, ".markscheme/results.json"), "utf8")) as RunResult;
    expect(statuses(rejudged)).toEqual(["error", "error"]);
  });

  it("a ~ path read with another HOME is an error too, not a pass", () => {
    const { suite, home } = layout(() => "~/traces/good-booking.jsonl");
    mkdirSync(join(home, "traces"));
    writeFileSync(join(home, "traces", "good-booking.jsonl"), BOOKING);
    expect(cli(suite, ["run", "--defer-judge"], home).code).toBe(0);
    const otherHome = mkdtempSync(join(tmpdir(), "ms-outside-home-"));
    const rejudge = cli(suite, ["rejudge", "--results", ".markscheme/results.json", "--judge", "none"], otherHome);
    expect(rejudge.code).toBe(1);
    expect(rejudge.stdout).toContain("[suite traces: entry 1] good-booking.jsonl: trace path not found");
  });
});

describe("stored traces: entries are checked against the suite file", () => {
  const NO_JUDGE = createMockJudge({ default: { pass: true, score: 1, reason: "ok" } }, "mock:test");

  async function outsideRun() {
    const root = mkdtempSync(join(tmpdir(), "ms-outside-forged-"));
    const suite = join(root, "suite");
    mkdirSync(suite);
    writeFileSync(join(root, "good.jsonl"), BOOKING);
    const config = parseSuite(suiteFile("../good.jsonl"), suite);
    const run = await runSuite(config, { cwd: suite, outDir: join(suite, ".markscheme") });
    return { root, suite, config, run };
  }

  /** The suite's case as if it ran a command: only then does rejudge read the trace files that results.json lists. */
  const commandCase = (c: SuiteCase): SuiteCase => {
    const copy = { ...c };
    delete copy.output;
    return copy;
  };

  it("refuses an entry number the case does not have", async () => {
    const { suite, config } = await outsideRun();
    const load = await loadAttemptTraces(commandCase(config.cases[0] as SuiteCase), ["[suite traces: entry 2] good.jsonl"], { suite, results: join(suite, ".markscheme") });
    expect(load).toEqual({ status: "unreadable", problem: 'the stored trace file "[suite traces: entry 2] good.jsonl" names a `traces:` entry that this case of the suite file does not have' });
  });

  it("never reads the stored list of a fixed-output case, so a forged entry changes nothing", async () => {
    const { suite, config, run } = await outsideRun();
    const before = statuses(run);
    (run.cases[0] as { traceFiles: string[] }).traceFiles = ["[suite traces: entry 2] good.jsonl", "../good.jsonl"];
    const { run: rejudged, notCheckedAgain } = await rejudgeRun(run, config, { judge: NO_JUDGE, requireJudge: false, traceDirs: { suite, results: join(suite, ".markscheme") } });
    expect(notCheckedAgain).toBe(0);
    expect(statuses(rejudged)).toEqual(before);
  });

  it("reads the suite's entry, not the path after the marker", async () => {
    const { root, suite, config } = await outsideRun();
    writeFileSync(join(root, "other.jsonl"), `${span("0000000000000009", "cancel_booking")}\n`);
    const suiteCase = commandCase(config.cases[0] as SuiteCase);
    const load = await loadAttemptTraces(suiteCase, ["[suite traces: entry 1] other.jsonl"], { suite, results: join(suite, ".markscheme") });
    expect(load.status).toBe("read");
    if (load.status !== "read") return;
    expect(load.traces.traces.flatMap((t) => t.spans.map((s) => s.tool?.name))).toEqual(["book_table"]);
  });

  it("still refuses the old placeholder and paths that climb out", async () => {
    const { suite, config } = await outsideRun();
    for (const stored of [`good.jsonl ${OUTSIDE_FOLDERS_NOTE}`, "../good.jsonl", " [suite traces: entry 1] good.jsonl"]) {
      const load = await loadAttemptTraces(commandCase(config.cases[0] as SuiteCase), [stored], { suite, results: join(suite, ".markscheme") });
      expect(load.status, stored).toBe("unreadable");
    }
  });
});

describe("helpers", () => {
  it("expandHome expands a leading ~ alone or before a slash, and nothing else", () => {
    expect(expandHome("~", "/h/me")).toBe("/h/me");
    expect(expandHome("~/a/b.jsonl", "/h/me")).toBe("/h/me/a/b.jsonl");
    for (const path of ["~other/a.jsonl", "a/~/b.jsonl", "/abs/~", "./~", "traces.jsonl"]) expect(expandHome(path, "/h/me")).toBe(path);
  });

  it("suiteTracesMarker and suiteTracesEntry round-trip, and refuse anything else", () => {
    expect(suiteTracesEntry(`${suiteTracesMarker(3)} a.jsonl`)).toBe(3);
    for (const stored of ["[suite traces: entry 0] a.jsonl", "[suite traces: entry 01] a.jsonl", "[suite traces: entry 1]a.jsonl", "x [suite traces: entry 1] a.jsonl", "a.jsonl"]) {
      expect(suiteTracesEntry(stored), stored).toBeUndefined();
    }
  });

  it("storedTracePath names the entry that gave an outside file: the entry, a file in it, or the file beside it", () => {
    const entries = ["../one.jsonl", "/x/p/sess", "~/t"];
    expect(storedTracePath("/w/one.jsonl", "/w/suite", "/w/out", entries)).toBe("[suite traces: entry 1] one.jsonl");
    expect(storedTracePath("/x/p/sess.jsonl", "/w/suite", "/w/out", entries)).toBe("[suite traces: entry 2] sess.jsonl");
    expect(storedTracePath("/x/p/sess/subagents/a.jsonl", "/w/suite", "/w/out", entries)).toBe(join("[suite traces: entry 2] sess", "subagents", "a.jsonl"));
    expect(storedTracePath(join(expandHome("~/t"), "c.jsonl"), "/w/suite", "/w/out", entries)).toBe(join("[suite traces: entry 3] t", "c.jsonl"));
    expect(storedTracePath("/x/p/other.jsonl", "/w/suite", "/w/out", entries)).toBe(`other.jsonl ${OUTSIDE_FOLDERS_NOTE}`);
    expect(storedTracePath("/w/suite/in.jsonl", "/w/suite", "/w/out", entries)).toBe("in.jsonl");
  });
});
