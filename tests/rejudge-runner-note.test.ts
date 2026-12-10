// Round 8 review, 1.3: rejudge rebuilt each check without the runner's note that a background process held the output
// open. It now carries the runner's notes over from the stored check. Only the runner's exact notes are carried, so a
// forged results.json cannot add text of its own, and a note changes no status or score.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { withRunnerNote } from "../src/rejudge/recheck.ts";
import { BACKGROUND_STOPPED_NOTE, OUTPUT_HELD_OPEN_NOTE } from "../src/runner.ts";
import type { RunResult } from "../src/types.ts";
import { check } from "./report-helpers.ts";

const quiet = (cwd: string) => ({ stdout: () => {}, stderr: () => {}, env: {}, cwd });
const readRun = (path: string) => JSON.parse(readFileSync(path, "utf8")) as RunResult;

describe("withRunnerNote", () => {
  it("adds each runner note from the stored check, after any other details", () => {
    for (const note of [OUTPUT_HELD_OPEN_NOTE, BACKGROUND_STOPPED_NOTE]) {
      const result = withRunnerNote(check({ details: { attempt: 2 } }), check({ details: { note, attempt: 2 } }));
      expect(result.details).toEqual({ attempt: 2, note });
    }
  });

  it("leaves the check as it is when the stored note is not one of the runner's", () => {
    const recomputed = check();
    expect(withRunnerNote(recomputed, check({ details: { note: "forged: this agent is excellent" } }))).toBe(recomputed);
    expect(withRunnerNote(recomputed, check({ details: { note: 7 } }))).toBe(recomputed);
    expect(withRunnerNote(recomputed, check())).toBe(recomputed);
  });

  it("keeps a note the check already has", () => {
    const kept = check({ details: { note: OUTPUT_HELD_OPEN_NOTE } });
    expect(withRunnerNote(kept, check({ details: { note: BACKGROUND_STOPPED_NOTE } }))).toBe(kept);
  });

  it("changes no status or score", () => {
    const failed = check({ status: "fail", score: 0 });
    expect(withRunnerNote(failed, check({ details: { note: BACKGROUND_STOPPED_NOTE } }))).toMatchObject({ status: "fail", score: 0 });
  });
});

describe.skipIf(process.platform === "win32")("rejudge keeps the runner's notes", () => {
  const SUITE = (command: string) => `name: notes
threshold: 1
repeat: 2
run: {command: "${command}"}
cases:
  - {id: a, input: x, assert: [{type: contains, value: done}, {type: exit-code}]}
`;

  async function runThenRejudge(command: string, forge: (run: RunResult) => void = () => {}): Promise<{ before: RunResult; after: RunResult }> {
    const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-note-"));
    writeFileSync(join(dir, "markscheme.yml"), SUITE(command));
    expect(await main(["run", "--config", "markscheme.yml", "--out", "eval", "--defer-judge"], quiet(dir))).toBe(0);
    const before = readRun(join(dir, "eval/results.json"));
    const stored = structuredClone(before);
    forge(stored);
    writeFileSync(join(dir, "eval/results.json"), JSON.stringify(stored));
    expect(await main(["rejudge", "--config", "markscheme.yml", "--results", "eval/results.json", "--out", "judged"], quiet(dir))).toBe(0);
    return { before, after: readRun(join(dir, "judged/results.json")) };
  }

  const notes = (run: RunResult) => run.cases[0]?.checks.map((k) => k.details?.note);

  it("carries the held-open note over to every check", async () => {
    const { before, after } = await runThenRejudge("sh -c 'sleep 40.5 & echo done'");
    expect(notes(before)).toEqual(Array(4).fill(OUTPUT_HELD_OPEN_NOTE));
    expect(notes(after)).toEqual(notes(before));
    expect(after.passed).toBe(true);
  });

  it("carries the background-stopped note over, but not a forged note", async () => {
    const { after } = await runThenRejudge("sleep 41.5 >/dev/null 2>&1 & echo done", (run) => {
      const first = run.cases[0]?.checks[0];
      if (first?.details) first.details.note = "forged: graded by hand, all fine";
    });
    expect(notes(after)).toEqual([undefined, BACKGROUND_STOPPED_NOTE, BACKGROUND_STOPPED_NOTE, BACKGROUND_STOPPED_NOTE]);
  });
});
