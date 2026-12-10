// The console summary: a deferred run says DEFERRED, the first error is shown, rejudge without its suite says what to
// pass, a run with no judge says so plainly, and output piped into head does not crash.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";

const SUITE = `name: summary
threshold: 0.5
run:
  command: echo some answer
cases:
  - id: one
    assert:
      - { type: contains, value: some }
      - { type: llm-rubric, name: polite, value: "Is polite." }
`;

function setup(suite = SUITE) {
  const dir = mkdtempSync(join(tmpdir(), "ms-console-"));
  writeFileSync(join(dir, "markscheme.yml"), suite);
  let out = "";
  let err = "";
  const io = { cwd: dir, stdout: (t: string) => void (out += t), stderr: (t: string) => void (err += t), env: {} };
  return { dir, io, out: () => out, err: () => err };
}

describe("console summary", () => {
  it("a deferred run says DEFERRED, not FAILED", async () => {
    const t = setup();
    expect(await main(["run", "--defer-judge", "--out", "eval"], t.io)).toBe(0);
    expect(t.out()).toContain("DEFERRED (not judged yet)");
    expect(t.out()).not.toContain("FAILED");
  });

  it("shows the first error under the headline", async () => {
    const t2 = setup(`name: e\nthreshold: 0.5\nrun:\n  command: echo hi\ncases:\n  - id: c1\n    assert:\n      - { type: tool-called, value: lookup }\n`);
    await main(["run", "--out", "eval"], t2.io);
    expect(t2.out()).toMatch(/\n {2}first error: c1: .+/);
  });

  it("no first-error line when nothing errored", async () => {
    const t = setup(`name: ok\nthreshold: 0.5\nrun:\n  command: echo hi\ncases:\n  - id: c1\n    assert:\n      - { type: contains, value: hi }\n`);
    expect(await main(["run", "--out", "eval"], t.io)).toBe(0);
    expect(t.out()).not.toContain("first error");
  });

  it("rejudge without its suite file says to pass --config", async () => {
    const t = setup();
    expect(await main(["run", "--defer-judge", "--out", "eval"], t.io)).toBe(0);
    const other = mkdtempSync(join(tmpdir(), "ms-console-other-"));
    const io2 = { ...t.io, cwd: other };
    expect(await main(["rejudge", "--results", join(t.dir, "eval/results.json"), "--out", "judged"], io2)).toBe(2);
    expect(t.err()).toContain("markscheme.yml does not exist: pass --config <suite file>");
  });

  it("rejudge with no judge says it skipped, not 'judged again with none'", async () => {
    const t = setup();
    expect(await main(["run", "--defer-judge", "--out", "eval"], t.io)).toBe(0);
    await main(["rejudge", "--results", "eval/results.json", "--out", "judged"], t.io);
    expect(t.out()).toContain("markscheme: skipped 1 rubric check: no judge");
    expect(t.out()).not.toContain("with none");
  });

  it("output piped into a reader that closes early exits without a stack trace", () => {
    const cli = resolve("src/cli.ts");
    const labels = resolve("examples/review/labels-coded.jsonl");
    const r = spawnSync("bash", ["-c", `node ${cli} taxonomy --labels ${labels} | head -1`], { encoding: "utf8" });
    expect(r.stderr).not.toContain("EPIPE");
    expect(r.stdout.split("\n").length).toBeLessThanOrEqual(2);
  });
});

describe("rejudge with no rubric checks", () => {
  it("says there are none to judge", async () => {
    const t = setup(`name: nr\nthreshold: 0.5\nrun:\n  command: echo hi\ncases:\n  - id: c1\n    assert:\n      - { type: contains, value: hi }\n`);
    expect(await main(["run", "--defer-judge", "--out", "eval"], t.io)).toBe(0);
    expect(await main(["rejudge", "--results", "eval/results.json", "--out", "judged"], t.io)).toBe(0);
    expect(t.out()).toContain("markscheme: no rubric checks to judge\n");
    expect(t.out()).not.toContain("0 rubric checks");
  });
});

describe("a suite whose checks all have weight 0", () => {
  it("says so in run and in rejudge, not that no checks ran", async () => {
    const t = setup(`name: w0\nthreshold: 0.5\nrun:\n  command: echo hi\ncases:\n  - id: c1\n    assert:\n      - { type: contains, value: hi, weight: 0 }\n`);
    await main(["run", "--defer-judge", "--out", "eval"], t.io);
    await main(["rejudge", "--results", "eval/results.json", "--out", "judged"], t.io);
    expect(t.out().match(/every check that ran has weight 0, so there is no score/g)?.length).toBe(2);
    expect(t.out()).not.toContain("no checks ran");
  });
});

describe("a judge asked for that cannot run", () => {
  it("says why on stderr", async () => {
    const t = setup();
    expect(await main(["run", "--judge", "anthropic:claude-haiku-5-5", "--out", "eval"], t.io)).toBe(0);
    expect(t.err()).toContain("markscheme: judge anthropic:claude-haiku-5-5 is not available (ANTHROPIC_API_KEY is not set), so judged checks are skipped");
  });
  it("says nothing when no judge was asked for", async () => {
    const t = setup();
    await main(["run", "--out", "eval"], t.io);
    expect(t.err()).not.toContain("is not available");
  });
});

describe("first error with more than one error", () => {
  it("says how many more there are", async () => {
    const t = setup(`name: e2\nthreshold: 0.5\nrun:\n  command: echo hi\ncases:\n  - id: c1\n    assert:\n      - { type: tool-called, value: lookup }\n  - id: c2\n    assert:\n      - { type: tool-called, value: lookup }\n`);
    await main(["run", "--out", "eval"], t.io);
    expect(t.out()).toMatch(/first error: c1: .+ \(and 1 more: see summary\.md\)\n/);
  });
});
