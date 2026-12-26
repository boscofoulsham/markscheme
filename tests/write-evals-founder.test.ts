// The findings of the second review of write-evals. Fake agents only.
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeAdapter, type FakeOptions } from "../src/agents/index.ts";
import type { AgentRequest } from "../src/agents/types.ts";
import { loadSuite } from "../src/config.ts";
import { cmdWriteEvals } from "../src/write-evals/index.ts";
import { io } from "./bench-helpers.ts";

const INPUTS = ["alpha drill", "borrow canoe", "late fee", "broken saw", "opening hours", "new member", "ladder hire", "lost key", "gift card", "wet boots", "green tent", "old pump", "red sander", "tall steps", "blue cart", "soft broom", "hot iron", "cold box", "long hose", "big fan"];
type Raw = Record<string, unknown>;
const kase = (i: number, over: Raw = {}): Raw => ({ id: `k${i}`, kind: "ordinary", input: INPUTS[i], why: "w", good_answer_must: "Say XYZ.", fails_by: "It does not.", good_answer: "XYZ TOTAL", checks: [{ type: "contains", value: "XYZ" }], ...over });
// Sixteen the target always fails (nothing in it asks for VAT), and four it only passes with its instructions.
const cases = INPUTS.map((_, i) => (i < 16 ? kase(i, { checks: [{ type: "contains", value: "TOTAL" }] }) : kase(i)));
const study = (list: Raw[]) => ({ purpose: "p", failure_modes: [], cases: list });
const isStudy = (req: AgentRequest) => "cases" in ((req.schema?.["properties"] ?? {}) as object);

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "we-f-"));
  writeFileSync(join(dir, "s.md"), "# S\nAlways say XYZ.\n");
  return dir;
}
const deps = (answer: FakeOptions["answer"]) => {
  const fake = createFakeAdapter({ answer });
  return { fake, deps: { getAdapter: () => fake } };
};
const weak = (list: Raw[] = cases) => deps((req) => (isStudy(req) ? study(list) : req.prompt.includes("Always say XYZ") ? "XYZ" : "no"));
const args = (dir: string, ...more: string[]) => ["--target", join(dir, "s.md"), "--out", join(dir, "evals"), "--agent", "fake", "--repeat", "1", "--count", "20", ...more];
const read = (dir: string, f: string) => readFileSync(join(dir, "evals", f), "utf8");
const manifestOf = (dir: string) => JSON.parse(read(dir, "manifest.json"));

describe("H1 a weak target keeps its cases", () => {
  it("sorts them into weaknesses and guards, and puts both in both files", async () => {
    const dir = project();
    const t = io(dir);
    expect(await cmdWriteEvals(args(dir), t, weak().deps)).toBe(0);
    const m = manifestOf(dir);
    expect(m.flagged).toEqual([]);
    for (const split of ["dev", "heldout"]) {
      const sorts = m.cases.filter((c: Raw) => c["split"] === split).map((c: Raw) => c["sort"]);
      expect(sorts).toContain("weakness");
      expect(sorts).toContain("guard");
    }
    expect(m.counts).toMatchObject({ weaknesses: 16, guards: 4 });
    expect(t.out()).toMatch(/16 weaknesses.*4 guards/);
  });

  it("flags only a case that says nothing about good and bad", async () => {
    const dir = project();
    const list = [
      ...cases.slice(0, 18),
      kase(18, { id: "bad-reference", good_answer: "nothing" }),
      kase(19, { id: "always-passes", good_answer: "fine XYZ", checks: [{ type: "contains", value: "fine" }] }),
    ];
    const { deps: d } = deps((req) => (isStudy(req) ? study(list) : req.prompt.includes(INPUTS[19]!) ? "fine" : req.prompt.includes("Always say XYZ") ? "XYZ" : "no"));
    await cmdWriteEvals(args(dir), io(dir), d);
    expect(manifestOf(dir).flagged.map((f: Raw) => [f["id"], f["flag"]])).toEqual([
      ["bad-reference", expect.stringMatching(/good answer fails/)],
      ["always-passes", expect.stringMatching(/no difference/)],
    ]);
  });

  it("writes the flagged cases and the manifest when the suite is too small", async () => {
    const dir = project();
    expect(await cmdWriteEvals(args(dir), io(dir), weak([kase(0, { checks: [{ type: "contains", value: "TOTAL" }] }), kase(1, { good_answer: "nothing" })]).deps)).toBe(1);
    expect(manifestOf(dir).counts.flagged).toBe(1);
    expect((await loadSuite(join(dir, "evals", "flagged.yml"))).cases).toHaveLength(1);
  });
});

describe("H3 a runner's answer is not copied into the notes", () => {
  it("stores and prints only the type of the failed check", async () => {
    const dir = project();
    const { deps: d } = deps((req) => (isStudy(req) ? study(cases) : "Send it to 14 Rowan Close, jo.bloggs@realmail.co.uk"));
    const t = io(dir);
    await cmdWriteEvals(args(dir), t, d);
    for (const text of [read(dir, "manifest.json"), t.out(), t.err()]) expect(text).not.toMatch(/Rowan|bloggs/);
    expect(manifestOf(dir).targetFails[0].note).toMatch(/failed check: contains/);
  });
});

describe("M5 an --out that is the skill's own folder", () => {
  it("still shows the agents the skill", async () => {
    const dir = mkdtempSync(join(tmpdir(), "we-own-"));
    writeFileSync(join(dir, "SKILL.md"), "# S\nAlways say XYZ.\n");
    writeFileSync(join(dir, "prices.md"), "p");
    const seen: boolean[] = [];
    const { deps: d } = deps((req) => {
      if (req.prompt.includes("Always say XYZ") || isStudy(req)) seen.push(existsSync(join(req.cwd, "prices.md")) && !existsSync(join(req.cwd, "cases.json")));
      return isStudy(req) ? study(cases) : req.prompt.includes("Always say XYZ") ? "XYZ" : "no";
    });
    expect(await cmdWriteEvals(["--target", ".", "--out", ".", "--agent", "fake", "--repeat", "1", "--count", "20"], io(dir), d)).toBe(0);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every(Boolean)).toBe(true);
  });
});

describe("M6 a limit during the trials", () => {
  it("keeps the cases, exits 4, and goes on from them with --resume", async () => {
    const dir = project();
    const stopped = deps((req) => (isStudy(req) ? study(cases) : { status: "skipped", reason: "usage limit" }));
    const t = io(dir);
    expect(await cmdWriteEvals(args(dir), t, stopped.deps)).toBe(4);
    expect(t.err()).toMatch(/--resume/);
    expect(JSON.parse(read(dir, "cases.json")).cases).toHaveLength(20);
    const again = weak([]);
    expect(await cmdWriteEvals(args(dir, "--resume"), io(dir), again.deps)).toBe(0);
    expect(again.fake.requests.filter(isStudy)).toHaveLength(0);
    expect(existsSync(join(dir, "evals", "cases.json"))).toBe(false);
    expect(manifestOf(dir).counts.weaknesses).toBe(16);
  });

  it("exits 3 when the writer never ran", async () => {
    const dir = project();
    expect(await cmdWriteEvals(args(dir), io(dir), deps(() => ({ status: "skipped", reason: "signed out" })).deps)).toBe(3);
    expect(existsSync(join(dir, "evals"))).toBe(false);
  });
});

describe("M7 --force on an edited held-out file", () => {
  it("keeps a backup and says so", async () => {
    const dir = project();
    await cmdWriteEvals(args(dir), io(dir), weak().deps);
    const edited = `${read(dir, "heldout.yml")}# my own note\n`;
    writeFileSync(join(dir, "evals", "heldout.yml"), edited);
    const t = io(dir);
    expect(await cmdWriteEvals(args(dir, "--force"), t, weak().deps)).toBe(0);
    const backup = readdirSync(join(dir, "evals")).find((f) => f.startsWith("heldout.yml.bak-"))!;
    expect(read(dir, backup)).toBe(edited);
    expect(t.err()).toMatch(/heldout\.yml was edited.*bak-/);
  });
});
