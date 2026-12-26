import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readFailures, withoutHeldout } from "../src/improve/failures.ts";
import { casesNeeded, combine, countLooks, judgePairs, logLook } from "../src/improve/gate.ts";
import { guardCandidate } from "../src/improve/guards.ts";
import { checkWordings, redactWording, teachesToTheTest, WITHHELD } from "../src/improve/wording.ts";
import { unifiedDiff } from "../src/improve/patch.ts";

const pairs = (...p: Array<[number, number]>) => p.map(([current, candidate], i) => ({ id: `h${i}`, current, candidate }));

describe("gate", () => {
  it("knows how many cases the test needs", () => {
    expect([casesNeeded(0.05), casesNeeded(0.025), casesNeeded(0.05 / 4)]).toEqual([6, 7, 8]);
  });
  it("keeps seven of seven, but not on a second look", () => {
    const seven = pairs(...Array.from({ length: 7 }, (): [number, number] => [0, 1]));
    expect(judgePairs(seven, 0.05, 1)).toMatchObject({ verdict: "keep", difference: 1, p: 0.015625, threshold: 0.025 });
    expect(judgePairs(seven, 0.05, 2)).toMatchObject({ verdict: "not enough evidence", threshold: 0.05 / 6 });
  });
  it("rejects a case that always passed and now always fails, however good the rest", () => {
    const r = judgePairs(pairs(...Array.from({ length: 12 }, (): [number, number] => [0, 1]), [1, 0]), 0.05, 1);
    expect(r).toMatchObject({ verdict: "reject", broken: ["h12"] });
  });
  it("rejects no gain", () => {
    expect(judgePairs(pairs([1, 1], [0, 0]), 0.05, 1).verdict).toBe("reject");
  });
  it("counts looks per held-out hash, and a damaged line counts", () => {
    const log = join(mkdtempSync(join(tmpdir(), "looks-")), "looks.jsonl");
    expect(countLooks(log, "a")).toBe(0);
    logLook(log, { event: "look", heldout: "a" });
    logLook(log, { event: "result", heldout: "a" });
    logLook(log, { event: "look", heldout: "b" });
    writeFileSync(log, "garbage\n", { flag: "a" });
    expect(countLooks(log, "a")).toBe(2);
  });
});

describe("guards", () => {
  const before = "---\nname: x\n---\nAnswer members.\nNever share a member's phone number.\n";
  const dev = [{ id: "d1", input: "My ladder loan ends on Friday, can I keep it longer please?", assert: [{ type: "contains" as const, value: "send your member number to the desk" }] }];
  it("passes a plain rule", () => {
    expect(guardCandidate(before, `${before}Ask for the member number before renewing.\n`, dev, 1.5)).toEqual([]);
  });
  it("flags copied dev text, growth, lost front matter", () => {
    expect(guardCandidate(before, `${before}If asked "My ladder loan ends on Friday, can I keep it longer please?" say yes.\n`, dev, 1.5)[0]).toMatch(/copies/);
    expect(guardCandidate(before, `${before}Reply: send your member number to the desk.\n`, dev, 1.5)[0]).toMatch(/copies/);
    expect(guardCandidate(before, before + "x".repeat(5000), dev, 1.5)[0]).toMatch(/grows/);
    // A changed rule is not judged by its words: the report lists the line.
    expect(guardCandidate(before, before.replace("Never share", "Share"), dev, 1.5)).toEqual([]);
    expect(guardCandidate(before, "Never share a member's phone number.\n", dev, 1.5).join()).toMatch(/front matter/);
  });
});

describe("failures and patch", () => {
  it("reads labels and results, and drops anything that is or quotes a held-out case", () => {
    const dir = mkdtempSync(join(tmpdir(), "fail-"));
    const label = (id: string, input: string, critique: string) => JSON.stringify({ schema: "markscheme.label/v1", id, input, output: "o", label: "fail", critique, ts: "2026-12-01T00:00:00Z" });
    writeFileSync(join(dir, "l.jsonl"), [label("1", "fine question", "bad"), label("2", "SECRET held question!", "bad"), label("3", "other", "like the secret held question")].join("\n"));
    writeFileSync(join(dir, "r.json"), JSON.stringify({ schema: "markscheme.run/v1", cases: [{ caseId: "h1", input: "zzz", output: "o", checks: [{ status: "fail" }] }] }));
    const heldout = [{ id: "h1", input: "Secret held question" }];
    expect(withoutHeldout(readFailures(join(dir, "l.jsonl")), heldout)).toMatchObject({ dropped: 2, usable: [{ input: "fine question" }] });
    expect(withoutHeldout(readFailures(join(dir, "r.json")), heldout).usable).toEqual([]);
  });
  it("writes a patch that git applies", async () => {
    const { execFileSync } = await import("node:child_process");
    const { readFileSync } = await import("node:fs");
    const before = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const after = before.replace("line 2\n", "line two\n").replace("line 25\n", "line 25\nextra\n");
    const dir = mkdtempSync(join(tmpdir(), "patch-"));
    writeFileSync(join(dir, "t.md"), before);
    writeFileSync(join(dir, "p"), unifiedDiff("t.md", before, after));
    execFileSync("git", ["apply", "p"], { cwd: dir });
    expect(readFileSync(join(dir, "t.md"), "utf8")).toBe(after);
  });
});

describe("check wording", () => {
  const cases = [{ id: "a", input: "i", assert: [{ type: "regex" as const, value: "^queue:\\s*purple desk" }, { type: "llm-rubric" as const, value: "Passes if it refers the member to the lantern committee." }] }];
  const words = checkWordings(cases);
  it("takes the words out of patterns and rubrics, and redacts only what could not already be seen", () => {
    expect(words).toContain("purple desk");
    expect(redactWording("Send it to the Purple-Desk queue.", words, ["queue: x"])).toBe(`Send it to the ${WITHHELD} queue.`);
    expect(redactWording("Send it to the purple desk.", words, ["there is a purple desk"])).toBe("Send it to the purple desk.");
    expect(teachesToTheTest("t", "go to the purple desk", [], words)).toEqual([]);
    expect(teachesToTheTest("t", "go to the purple desk", ["is the purple desk open?"], words)).toEqual([]);
  });
});

describe("the two held-out tests together", () => {
  const six = judgePairs(pairs(...Array.from({ length: 7 }, (): [number, number] => [0, 1])), 0.05, 1);
  const none = judgePairs(pairs([1, 1]), 0.05, 1);
  const judge = (wins: number, losses: number, p: number, prefers: string) => ({ status: "ok" as const, wins, losses, ties: 0, p, prefers });
  it("keeps only when both pass", () => {
    expect(combine(six, judge(7, 0, 0.016, "candidate"))).toMatchObject({ verdict: "keep", disagree: false });
    expect(combine(six, judge(5, 1, 0.22, "candidate"))).toMatchObject({ verdict: "not enough evidence", disagree: true });
    expect(combine(six, judge(0, 6, 0.031, "current"))).toMatchObject({ verdict: "not enough evidence", disagree: true });
    expect(combine(none, judge(7, 0, 0.016, "candidate"))).toMatchObject({ verdict: "not enough evidence", disagree: true });
    expect(combine(none, judge(0, 0, 1, "neither"))).toMatchObject({ verdict: "reject" });
    expect(combine(six, { status: "skipped", reason: "signed out" })).toMatchObject({ verdict: "not enough evidence" });
  });
});
