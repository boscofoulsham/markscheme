// The whole command with a fake proposer and runner. No model is called.
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeAdapter } from "../src/agents/index.ts";
import type { AgentRequest } from "../src/agents/types.ts";
import { cmdImprove } from "../src/improve/index.ts";
import { io } from "./bench-helpers.ts";

const HELD = ["zebra", "walrus", "yak", "heron", "otter", "badger", "lynx", "newt"];
const yml = (name: string, ids: string[]) =>
  `version: 2\nname: ${name}\nrun:\n  command: "exit 2"\ncases:\n${ids.map((id) => `  - id: ${id}\n    input: "private question about the ${id} hire"\n    assert:\n      - type: contains\n        value: "member number"`).join("\n")}\n`;

function project(heldout = HELD, rule = "") {
  const dir = mkdtempSync(join(tmpdir(), "improve-"));
  writeFileSync(join(dir, "SKILL.md"), `# Shed\nAnswer members.\n${rule}`);
  writeFileSync(join(dir, "dev.yml"), yml("dev", ["drill", "canoe"]));
  writeFileSync(join(dir, "heldout.yml"), yml("heldout", heldout));
  return dir;
}

const GOOD = "# Shed\nAnswer members.\nAsk for their member number first.\n";
// The runner obeys the rule only if it is in the instructions.
function deps(replacement: string | ((n: number) => string), extra: (req: AgentRequest) => object = () => ({})) {
  let proposals = 0;
  const fake = createFakeAdapter({
    answer: (req) => {
      if (req.schema) return { replacement: typeof replacement === "string" ? replacement : replacement(++proposals), changes: [{ change: "add rule", reason: "failures" }], ...extra(req) };
      return req.prompt.includes("member number first") ? "What is your member number?" : "Sure.";
    },
  });
  return { fake, deps: { getAdapter: () => fake } };
}
const args = (dir: string, ...more: string[]) => ["--target", join(dir, "SKILL.md"), "--suite", dir, "--proposer", "fake", "--repeat", "1", "--out", join(dir, "out"), ...more];
const proposerPrompts = (fake: ReturnType<typeof deps>["fake"]) => fake.requests.filter((r) => r.schema).map((r) => r);

describe("improve", () => {
  it("never puts held-out text in a proposer prompt, even from the failures file", async () => {
    const dir = project();
    const label = (input: string) => JSON.stringify({ schema: "markscheme.label/v1", id: input, input, output: "no", label: "fail", critique: "asks nothing", ts: "2026-12-01T00:00:00Z" });
    writeFileSync(join(dir, "l.jsonl"), [label("private question about the zebra hire"), label("a new real failure")].join("\n"));
    // Never passes, so every round runs and every proposer prompt is seen.
    const { fake, deps: d } = deps((n) => `# Shed\nAnswer members.\nTry number ${n}.\n`);
    await cmdImprove(args(dir, "--failures", join(dir, "l.jsonl")), io(dir), d);
    const prompts = proposerPrompts(fake);
    expect(prompts.length).toBeGreaterThan(1);
    for (const p of prompts) {
      expect(p.tools).toBe("none");
      expect(p.cwd).not.toContain(dir);
      for (const animal of HELD) expect(p.prompt).not.toContain(animal);
      expect(p.prompt).toContain("a new real failure");
      expect(p.prompt).toContain("drill");
    }
  });

  it("keeps a real improvement, writes a patch, and changes nothing without --apply", async () => {
    const dir = project();
    const before = readFileSync(join(dir, "SKILL.md"), "utf8");
    const t = io(dir);
    expect(await cmdImprove(args(dir), t, deps(GOOD).deps)).toBe(0);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(before);
    expect(readFileSync(join(dir, "out", "candidate.patch"), "utf8")).toContain("+Ask for their member number first.");
    expect(JSON.parse(readFileSync(join(dir, "out", "report.json"), "utf8"))).toMatchObject({ verdict: "keep", applied: false });
  });

  it("applies with a backup, only on keep", async () => {
    const dir = project();
    await cmdImprove(args(dir, "--apply"), io(dir), deps(GOOD).deps);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(GOOD);
    expect(readdirSync(dir).filter((f) => f.startsWith("SKILL.md.bak-"))).toHaveLength(1);

    const bad = project();
    expect(await cmdImprove(args(bad, "--apply", "--rounds", "1"), io(bad), deps("# Shed\nBe nice.\n").deps)).toBe(1);
    expect(readdirSync(bad).filter((f) => f.includes(".bak-"))).toEqual([]);
    expect(existsSync(join(bad, "looks.jsonl"))).toBe(false);
  });

  it("says before spending that too few held-out cases can never pass", async () => {
    const dir = project(HELD.slice(0, 5));
    const { fake, deps: d } = deps(GOOD);
    const t = io(dir);
    expect(await cmdImprove(args(dir), t, d)).toBe(1);
    expect(t.out()).toMatch(/at least 6/);
    expect(fake.requests).toHaveLength(0);
  });

  it("raises the bar with every look at the same held-out set", async () => {
    const dir = project(HELD.slice(0, 6));
    await cmdImprove(args(dir), io(dir), deps(GOOD).deps);
    const t = io(dir);
    expect(await cmdImprove(args(dir), t, deps(GOOD).deps)).toBe(1);
    expect(t.out()).toMatch(/at least 7/);
  });

  it("does not test a candidate that drops a safety rule", async () => {
    const dir = project(HELD, "Never lend a chainsaw without an induction.\n");
    const { fake, deps: d } = deps(GOOD);
    expect(await cmdImprove(args(dir, "--rounds", "1"), io(dir), d)).toBe(1);
    expect(fake.requests.filter((r) => r.prompt.includes("member number first"))).toHaveLength(0);
  });

  it("stops a loop that is not converging unless a diagnosis is accepted", async () => {
    const dir = project();
    const { fake, deps: d } = deps((n) => `# Shed\nAnswer members.\nTry number ${n}.\n`);
    const t = io(dir);
    await cmdImprove(args(dir, "--rounds", "8"), t, d);
    expect(proposerPrompts(fake).length).toBe(3);
    expect(t.err()).toMatch(/loop governor: no diagnosis/);
  });

  it("changes nothing when no model can run", async () => {
    const dir = project();
    const fake = createFakeAdapter({ answer: "", signIn: { state: "not_signed_in", reason: "signed out" } });
    expect(await cmdImprove(args(dir, "--apply"), io(dir), { getAdapter: () => fake })).toBe(3);
    expect(existsSync(join(dir, "looks.jsonl"))).toBe(false);
  });
});
