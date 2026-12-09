import { describe, expect, it } from "vitest";
import { AXIAL_CODED_PROMPT, AXIAL_CODED_RUN, axialCodedRequest, stalePrompts } from "../scripts/dump-prompts.ts";
import { cmdTaxonomy } from "../src/review/index.ts";
import { readLabels } from "../src/review/labels.ts";
import type { CliIo } from "../src/types.ts";

function capture(): { io: CliIo; out: () => string; err: () => string } {
  let out = "";
  let err = "";
  return { io: { stdout: (t) => (out += t), stderr: (t) => (err += t), env: {}, cwd: process.cwd() }, out: () => out, err: () => err };
}

describe("examples/review/labels-coded.jsonl", () => {
  it("has 20 failed items, each with a failure mode set by hand", async () => {
    const records = await readLabels(AXIAL_CODED_RUN.labels, true);
    const failed = records.filter((r) => r.label === "fail");
    expect(failed).toHaveLength(20);
    for (const r of failed) expect(r.failureModes?.[0]).toBeTruthy();
    expect(new Set(failed.map((r) => r.failureModes?.[0])).size).toBe(5);
  });

  it("reports keyword agreement with no judge, as docs/axial-coding.md shows", async () => {
    const c = capture();
    expect(await cmdTaxonomy(["--labels", AXIAL_CODED_RUN.labels], c.io)).toBe(0);
    expect(c.out()).toMatch(/keyword groups +0\.06 +0\.25 \(3 of 12\) +0\.10 \(3 of 30\) +4\n/);
    expect(c.out()).toContain("1 item has more than one failure mode: the first was used.");
    expect(c.err()).toBe("");
  });

  it("gives the same numbers in the json", async () => {
    const c = capture();
    await cmdTaxonomy(["--labels", AXIAL_CODED_RUN.labels, "--json"], c.io);
    const { agreement } = JSON.parse(c.out());
    expect(agreement).toMatchObject({ status: "ok", items: 20, humanModes: 5, multipleModes: 1 });
    expect(agreement.keywords).toEqual({ ungrouped: 4, ari: 0.058, pairs: { grouping: 12, human: 30, both: 3 }, pairPrecision: 0.25, pairRecall: 0.1 });
  });
});

describe("axialCodedRequest", () => {
  it("sends the 20 notes but not the hand-set failure modes, and its prompt file is up to date", async () => {
    const dumped = await axialCodedRequest();
    expect(dumped.promptPath).toBe(AXIAL_CODED_PROMPT);
    expect(dumped.request.input.split("\n")).toHaveLength(20);
    for (const mode of ["Wrong menu path", "Invented feature", "Outdated steps", "Ignores the question"]) expect(dumped.request.input).not.toContain(mode);
    expect(await stalePrompts([dumped])).toEqual([]);
  });
});
