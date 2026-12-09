// A skipped check is left out of the score, so marking failed deterministic checks as skipped would turn a regression
// into an improvement. The runner only ever skips judged checks (llm-rubric, and copy's tone and claim checks), so
// compare refuses a file where a check of any other kind, or of no kind, is skipped.
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { loadRun } from "../src/compare/load.ts";
import { refuseInconsistentChecks, SKIPPABLE_KINDS, skipProblem } from "../src/compare/verify.ts";
import type { AssertionType, RunResult } from "../src/types.ts";

const examples = resolve(import.meta.dirname, "../examples");

function capture(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: {}, cwd }, out: () => out.join(""), err: () => err.join("") };
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

describe("compare refuses skipped checks of a kind that is never skipped", () => {
  /** examples/compare/candidate-bad.json with every failed contains check marked skipped, as the reviewer did. */
  function forgedCandidate(dir: string): string {
    const run = readJson<RunResult>(join(examples, "compare/candidate-bad.json"));
    let forged = 0;
    for (const c of run.cases) {
      for (const k of c.checks) {
        if (k.kind !== "contains" || k.status !== "fail") continue;
        k.status = "skipped";
        forged++;
      }
    }
    expect(forged).toBeGreaterThan(0);
    const file = join(dir, "candidate-forged.json");
    writeFileSync(file, JSON.stringify(run));
    return file;
  }

  it("reviewer repro: both gates exit 2 and name the file, case, check and kind", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-compare-skipped-"));
    const forged = forgedCandidate(dir);
    for (const policy of ["significant", "any"]) {
      const c = capture(dir);
      expect(await main(["compare", join(examples, "compare/baseline.json"), forged, "--fail-on-regression", policy], c.io)).toBe(2);
      expect(c.out()).toBe("");
      expect(c.err()).toContain(
        `candidate file ${forged} cannot be compared: check 1 (kind "contains") of case "reset-password" is skipped, but only judged checks (llm-rubric, tone, claim) are ever skipped`,
      );
    }
  });

  it("still fails the gate on the file as it was written", async () => {
    const c = capture(examples);
    expect(await main(["compare", "compare/baseline.json", "compare/candidate-bad.json", "--fail-on-regression", "significant"], c.io)).toBe(1);
  });

  it("refuses a skipped check with no kind, and names the baseline file too", () => {
    const run = readJson<RunResult>(join(examples, "compare/baseline.json"));
    const check = run.cases[1]?.checks[0] as unknown as Record<string, unknown>;
    delete check.kind;
    Object.assign(check, { status: "skipped", score: 0 });
    const dir = mkdtempSync(join(tmpdir(), "ms-compare-skipped-"));
    const file = join(dir, "b.json");
    writeFileSync(file, JSON.stringify(run));
    expect(() => loadRun(file, "baseline")).toThrow(
      `baseline file ${file} cannot be compared: check 1 (no kind) of case "${run.cases[1]?.caseId}" is skipped, but only judged checks (llm-rubric, tone, claim) are ever skipped`,
    );
  });

  it("refuses the first such check, in file order", () => {
    const run = {
      cases: [
        { caseId: "a", checks: [{ kind: "llm-rubric", status: "skipped" as const, weight: 1 }] },
        { caseId: "b", checks: [{ kind: "contains", status: "pass" as const, score: 1, weight: 1 }, { kind: "regex", status: "skipped" as const, score: 0, weight: 1 }] },
      ],
    } as unknown as Parameters<typeof refuseInconsistentChecks>[0];
    expect(() => refuseInconsistentChecks(run, "f")).toThrow('f cannot be compared: check 2 (kind "regex") of case "b" is skipped');
  });
});

describe("skipProblem", () => {
  const REFUSED = "is skipped, but only judged checks (llm-rubric, tone, claim) are ever skipped";
  const DETERMINISTIC: AssertionType[] = [
    "contains",
    "not-contains",
    "icontains",
    "regex",
    "not-regex",
    "equals",
    "is-json",
    "json-schema",
    "max-length",
    "min-length",
    "exit-code",
    "no-em-dash",
    "british-english",
    "retrieval",
    "stale-fact",
    "privacy-leak",
    "tool-called",
    "tool-not-called",
    "tool-order",
    "tool-args",
    "step-budget",
    "token-budget",
    "cost-budget",
    "latency-budget",
    "no-loop",
    "no-error-unhandled",
  ];

  it("allows a skipped check of a judged kind", () => {
    expect(SKIPPABLE_KINDS).toEqual(["llm-rubric", "tone", "claim"]);
    for (const kind of SKIPPABLE_KINDS) expect(skipProblem({ kind, status: "skipped" })).toBeNull();
  });

  it("refuses a skipped check of every other assertion kind, a copy check kind, or no kind", () => {
    for (const kind of [...DETERMINISTIC, "banned-phrase", "hype-word", "Llm-Rubric"]) expect(skipProblem({ kind, status: "skipped" }), kind).toBe(REFUSED);
    expect(skipProblem({ status: "skipped" })).toBe(REFUSED);
  });

  it("has nothing to say about a check that is not skipped", () => {
    for (const status of ["pass", "fail", "error"] as const) {
      expect(skipProblem({ kind: "contains", status })).toBeNull();
      expect(skipProblem({ status })).toBeNull();
    }
  });
});

describe("compare accepts the results files markscheme writes", () => {
  /** Runs `args` in a copy of examples/<example> and returns the path of the results.json it wrote. */
  async function written(example: string, args: string[]): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "ms-compare-real-"));
    cpSync(join(examples, example), dir, { recursive: true });
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY;
    delete env.OPENAI_API_KEY;
    await main([...args, "--out", "out"], { ...capture(dir).io, env });
    return join(dir, "out/results.json");
  }

  it("loads runs with skipped rubric checks, repeated attempts, a deferred judge and copy's skipped judged checks", async () => {
    const files = [
      await written("agent-suite", ["run"]),
      await written("agent-suite", ["run", "--defer-judge"]),
      await written("flaky-agent", ["run", "--repeat", "2"]),
      await written("memory-pack", ["run", "--config", "bad.yml"]),
      await written("copy", ["copy", "copy.md", "--config", "copy.yml", "--sources", "sources.yml", "--judge", "none"]),
    ];
    const skippedKinds = new Set<string>();
    for (const file of files) {
      const run = loadRun(file, "results");
      for (const k of run.cases.flatMap((c) => c.checks)) if (k.status === "skipped") skippedKinds.add(k.kind ?? "");
    }
    expect([...skippedKinds].sort()).toEqual(["claim", "llm-rubric"]);
  });

  it("loads the bundled comparison examples", () => {
    for (const name of ["baseline", "candidate", "candidate-bad"]) expect(() => loadRun(join(examples, `compare/${name}.json`), name)).not.toThrow();
  });
});
