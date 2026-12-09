// Security regressions in the runner: trace directories (finding 4), relative trace paths (finding 12), the
// agent's environment (finding 2a), and attempts where nothing ran (lead item A).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isInside, prepareTraceDir, runSuite, traceDirName } from "../src/runner.ts";
import type { SuiteConfig } from "../src/types.ts";

const suite = (over: Partial<SuiteConfig>): SuiteConfig => ({ version: 1, name: "t", threshold: 0, cases: [], ...over });

describe("finding 4: trace directories", () => {
  it("gives ids that used to collide different directories, and keeps every id inside the traces folder", () => {
    expect(traceDirName("a/b")).not.toBe(traceDirName("a_b"));
    expect(traceDirName("a b")).not.toBe(traceDirName("a?b"));
    for (const id of ["..", ".", "", "../../etc", "x".repeat(500)]) {
      const name = traceDirName(id);
      expect(name, id).toMatch(/^[A-Za-z0-9_-]{1,60}-[0-9a-f]{12}$/);
      expect(isInside("/r/traces", join("/r/traces", name, "1")), id).toBe(true);
    }
  });

  it("isInside compares resolved paths", () => {
    expect(isInside("/a/b", "/a/b")).toBe(true);
    expect(isInside("/a/b", "/a/b/c/../d")).toBe(true);
    expect(isInside("/a/b", "/a/b/..")).toBe(false);
    expect(isInside("/a/b", "/a/bc")).toBe(false);
    expect(isInside("/a/b", "/a/b/..x")).toBe(true);
  });

  it('a case id ".." no longer empties a folder outside the traces folder (regression)', async () => {
    const out = mkdtempSync(join(tmpdir(), "ms-dotdot-"));
    // The v2.0 runner cleaned <out>/traces/../<attempt>, which is <out>/1 and <out>/2.
    for (const n of ["1", "2"]) {
      mkdirSync(join(out, n), { recursive: true });
      writeFileSync(join(out, n, "keep.txt"), "precious");
    }
    const config = suite({ run: { command: "printf ok" }, repeat: 2, cases: [{ id: "..", input: "", assert: [{ type: "contains", value: "ok" }] }] });
    const run = await runSuite(config, { cwd: out, outDir: out });
    expect(run.cases[0]?.attempts?.map((a) => a.passed)).toEqual([true, true]);
    expect(readFileSync(join(out, "1", "keep.txt"), "utf8")).toBe("precious");
    expect(readFileSync(join(out, "2", "keep.txt"), "utf8")).toBe("precious");
  });

  it("refuses to clean through a symbolic link the agent planted", () => {
    const root = mkdtempSync(join(tmpdir(), "ms-link-"));
    const victim = mkdtempSync(join(tmpdir(), "ms-victim-"));
    mkdirSync(join(victim, "1"));
    writeFileSync(join(victim, "1", "keep.txt"), "precious");
    mkdirSync(join(root, "traces"));
    symlinkSync(victim, join(root, "traces", traceDirName("c")));
    expect(() => prepareTraceDir(join(root, "traces"), "c", 1)).toThrow("is a symbolic link");
    expect(existsSync(join(victim, "1", "keep.txt"))).toBe(true);
    expect(prepareTraceDir(join(root, "traces"), "d", 1)).toBe(join(root, "traces", traceDirName("d"), "1"));
  });

  it("reports a refused trace directory as an error on the case, not a crash", async () => {
    const out = mkdtempSync(join(tmpdir(), "ms-link-run-"));
    const victim = mkdtempSync(join(tmpdir(), "ms-victim-"));
    mkdirSync(join(out, "traces"), { recursive: true });
    symlinkSync(victim, join(out, "traces", traceDirName("c")));
    const config = suite({ run: { command: "printf ok" }, repeat: 2, cases: [{ id: "c", input: "", assert: [{ type: "contains", value: "ok" }] }] });
    const run = await runSuite(config, { cwd: out, outDir: out });
    expect(run.cases[0]?.checks[0]).toMatchObject({ status: "error", message: expect.stringContaining("symbolic link") });
  });
});

describe("finding 12: trace files are stored relative to the suite folder", () => {
  it("records traces the agent wrote as relative paths", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ms-rel-"));
    const span = JSON.stringify({ trace_id: "t", span_id: "s", name: "execute_tool search", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "search" } });
    writeFileSync(join(cwd, "agent.sh"), `printf '%s\\n' '${span}' > "$MARKSCHEME_TRACES_DIR/run.jsonl"; printf done\n`);
    const config = suite({ run: { command: "sh agent.sh" }, cases: [{ id: "c", input: "", assert: [{ type: "tool-called", value: "search" }] }] });
    const run = await runSuite(config, { cwd, outDir: join(cwd, ".markscheme") });
    expect(run.cases[0]?.checks[0]?.status).toBe("pass");
    expect(run.cases[0]?.traceFiles).toEqual([join(".markscheme", "traces", traceDirName("c"), "1", "run.jsonl")]);
  });
});

describe("finding 2a: the agent's environment", () => {
  it("does not pass API keys or tokens to the agent unless listed in env_passthrough", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ms-env-"));
    const env = { PATH: process.env.PATH, ANTHROPIC_API_KEY: "sk-hidden", GITHUB_TOKEN: "gh-hidden", ACTIONS_RUNTIME_TOKEN: "rt-hidden", MARKSCHEME_JUDGE: "anthropic", ALLOWED_TOKEN: "kept" };
    const config = suite({
      run: { command: "env", envPassthrough: ["ALLOWED_TOKEN"] },
      cases: [{ id: "c", input: "", assert: [{ type: "contains", value: "ALLOWED_TOKEN=kept" }] }],
    });
    const run = await runSuite(config, { cwd, env });
    const output = run.cases[0]?.output ?? "";
    expect(run.cases[0]?.checks[0]?.status).toBe("pass");
    for (const hidden of ["sk-hidden", "gh-hidden", "rt-hidden", "MARKSCHEME_JUDGE="]) expect(output).not.toContain(hidden);
    expect(output).toContain("MARKSCHEME_CASE_ID=c");
  });
});

describe("lead item A: an attempt where every check was skipped is neither a pass nor a fail", () => {
  it("records passed: null for each attempt of a judge-only case with no judge", async () => {
    const config = suite({ repeat: 3, cases: [{ id: "c", input: "", output: "x", assert: [{ type: "llm-rubric", value: "Is fine." }] }] });
    const run = await runSuite(config, { cwd: tmpdir() });
    const attempts = run.cases[0]?.attempts ?? [];
    expect(attempts).toHaveLength(3);
    for (const a of attempts) expect(a).toMatchObject({ passed: null, score: null });
  });
});
