// Review R11 1.2: `run --defer-judge` on a suite with no judged check printed FAILED, then the "judging deferred:
// exit code 0" note, and exited 0. With nothing deferred the run is now decided as a normal run: PASSED or FAILED,
// exit by the threshold, and a line saying nothing was deferred.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";

const NOTHING = "  nothing deferred: no judged check was left for markscheme rejudge, so the threshold applies now and the exit code gives the verdict.\n";

function setup(suite: string) {
  const dir = mkdtempSync(join(tmpdir(), "ms-r12-defer-"));
  writeFileSync(join(dir, "markscheme.yml"), suite);
  let out = "";
  const io = { cwd: dir, stdout: (t: string) => void (out += t), stderr: () => {}, env: {} };
  return { io, out: () => out };
}

const suite = (value: string, extra = "") => `name: plain
threshold: 0.5
run:
  command: echo some answer
cases:
  - id: one
    assert:
      - { type: contains, value: ${value} }${extra}
`;

describe("run --defer-judge with nothing to defer", () => {
  it("fails by the threshold with exit 1, says FAILED and that nothing was deferred", async () => {
    const t = setup(suite("missing"));
    expect(await main(["run", "--defer-judge", "--out", "eval"], t.io)).toBe(1);
    expect(t.out()).toContain("(threshold 50%) FAILED");
    expect(t.out()).toContain(NOTHING);
    expect(t.out()).not.toContain("judging deferred");
    expect(t.out()).not.toContain("DEFERRED");
  });

  it("passes by the threshold with exit 0, says PASSED and that nothing was deferred", async () => {
    const t = setup(suite("some"));
    expect(await main(["run", "--defer-judge", "--out", "eval"], t.io)).toBe(0);
    expect(t.out()).toContain("(threshold 50%) PASSED");
    expect(t.out()).toContain(NOTHING);
  });

  it("still defers, exits 0 and says DEFERRED when a judged check is left for rejudge", async () => {
    const t = setup(suite("missing", '\n      - { type: llm-rubric, value: "Is polite." }'));
    expect(await main(["run", "--defer-judge", "--out", "eval"], t.io)).toBe(0);
    expect(t.out()).toContain("DEFERRED (not judged yet)");
    expect(t.out()).toContain("judging deferred: exit code 0 means the run finished");
    expect(t.out()).not.toContain("nothing deferred");
  });

  it("prints no deferral line at all in a run without --defer-judge", async () => {
    const t = setup(suite("missing"));
    expect(await main(["run", "--out", "eval"], t.io)).toBe(1);
    expect(t.out()).not.toContain("deferred");
  });
});
