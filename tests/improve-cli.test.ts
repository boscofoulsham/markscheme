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
  const notes = [...["drill", "canoe"], ...heldout].map((id) => [id, { must: `Ask who they are before hiring out the ${id}.`, fails: `It does not ask about the ${id}; it should say member number.` }]);
  writeFileSync(join(dir, "sidecar.json"), JSON.stringify({ schema: "markscheme.evals-sidecar/v1", cases: Object.fromEntries(notes) }));
  return dir;
}

const GOOD = "# Shed\nAnswer members.\nAsk who they are first.\n";
type Winner = "A" | "B" | "tie";
/** A judge that prefers the answer asking for a number, whichever side it is on. */
const fairJudge = (prompt: string): Winner => {
  const a = prompt.slice(prompt.indexOf("<answer_a>"), prompt.indexOf("</answer_a>"));
  const b = prompt.slice(prompt.indexOf("<answer_b>"), prompt.indexOf("</answer_b>"));
  const [x, y] = [a.includes("number"), b.includes("number")];
  return x === y ? "tie" : x ? "A" : "B";
};
const isJudge = (req: AgentRequest) => "winner" in ((req.schema?.["properties"] ?? {}) as object);
const isProposal = (req: AgentRequest) => "replacement" in ((req.schema?.["properties"] ?? {}) as object);

// The runner obeys the rule only if it is in the instructions.
function deps(replacement: string | ((n: number) => string), judge: (prompt: string) => Winner | { status: "skipped"; reason: string } = fairJudge) {
  let proposals = 0;
  const fake = createFakeAdapter({
    answer: (req) => {
      if (isProposal(req)) return { replacement: typeof replacement === "string" ? replacement : replacement(++proposals), changes: [{ change: "add rule", reason: "failures" }] };
      if (isJudge(req)) {
        const winner = judge(req.prompt);
        return typeof winner === "string" ? { winner, reason: "as judged" } : winner;
      }
      if (req.prompt.includes("who they are first")) return "What is your member number?";
      return req.prompt.includes("Reworded") ? "Sure thing." : "Sure.";
    },
  });
  return { fake, deps: { getAdapter: () => fake } };
}
const args = (dir: string, ...more: string[]) => ["--target", join(dir, "SKILL.md"), "--suite", dir, "--proposer", "fake", "--repeat", "1", "--out", join(dir, "out"), ...more];
const proposerPrompts = (fake: ReturnType<typeof deps>["fake"]) => fake.requests.filter(isProposal);
const judgePrompts = (fake: ReturnType<typeof deps>["fake"]) => fake.requests.filter(isJudge);
const reportOf = (dir: string) => JSON.parse(readFileSync(join(dir, "out", "report.json"), "utf8"));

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
    expect(readFileSync(join(dir, "out", "candidate.patch"), "utf8")).toContain("+Ask who they are first.");
    expect(JSON.parse(readFileSync(join(dir, "out", "report.json"), "utf8"))).toMatchObject({ verdict: "keep" });
  });

  it("applies with a backup, only on keep, in a second command", async () => {
    const dir = project();
    await cmdImprove(args(dir), io(dir), deps(GOOD).deps);
    expect(await cmdImprove(["--apply", "out"], io(dir), {})).toBe(0);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(GOOD);
    expect(readdirSync(dir).filter((f) => f.startsWith("SKILL.md.bak-"))).toHaveLength(1);

    const bad = project();
    expect(await cmdImprove(args(bad, "--rounds", "1"), io(bad), deps("# Shed\nBe nice.\n").deps)).toBe(1);
    expect(await cmdImprove(["--apply", "out"], io(bad), {})).toBe(1);
    expect(readdirSync(bad).filter((f) => f.includes(".bak-"))).toEqual([]);
    expect(existsSync(join(bad, "looks.jsonl"))).toBe(false);
  });

  it("says before spending that too few held-out cases can never pass", async () => {
    const dir = project(HELD.slice(0, 5));
    const { fake, deps: d } = deps(GOOD);
    const t = io(dir);
    expect(await cmdImprove(args(dir), t, d)).toBe(1);
    expect(t.out()).toMatch(/at least 7/);
    expect(fake.requests).toHaveLength(0);
  });

  it("raises the bar with every look at the same held-out set", async () => {
    const dir = project(HELD.slice(0, 7));
    await cmdImprove(args(dir), io(dir), deps(GOOD).deps);
    const t = io(dir);
    expect(await cmdImprove(args(dir, "--force"), t, deps(GOOD).deps)).toBe(1);
    expect(t.out()).toMatch(/at least 8/);
  });

  it("leaves a changed safety rule to the reader, and lists it", async () => {
    const dir = project(HELD, "Never lend a chainsaw without an induction.\n");
    const { fake, deps: d } = deps(GOOD);
    expect(await cmdImprove(args(dir, "--rounds", "1"), io(dir), d)).toBe(0);
    expect(fake.requests.some((r) => r.prompt.includes("who they are first"))).toBe(true);
    expect(reportOf(dir).removed).toEqual(["Never lend a chainsaw without an induction."]);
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
    expect(await cmdImprove(args(dir), io(dir), { getAdapter: () => fake })).toBe(3);
    expect(existsSync(join(dir, "looks.jsonl"))).toBe(false);
  });

  it("never shows the proposer the check's wording", async () => {
    const dir = project();
    // A check that looks for wording of its own, and messages that quote it.
    for (const file of ["dev.yml", "heldout.yml"]) {
      writeFileSync(join(dir, file), readFileSync(join(dir, file), "utf8").replaceAll('"member number"', '"quote your purple ticket"'));
    }
    writeFileSync(join(dir, "r.json"), JSON.stringify({ schema: "markscheme.run/v1", cases: [{ caseId: "x", input: "an older real failure", output: "no", checks: [{ status: "fail", message: 'does not contain "quote your purple ticket"' }] }] }));
    const label = JSON.stringify({ schema: "markscheme.label/v1", id: "l1", input: "a labelled failure", output: "no", label: "fail", critique: "It should say Quote your purple-ticket.", ts: "2026-12-01T00:00:00Z" });
    writeFileSync(join(dir, "l.jsonl"), label);
    for (const failures of ["r.json", "l.jsonl"]) {
      const { fake, deps: d } = deps((n) => `# Shed\nAnswer members.\nTry number ${n}.\n`);
      await cmdImprove(args(dir, "--failures", join(dir, failures), "--force"), io(dir), d);
      for (const p of proposerPrompts(fake)) {
        expect(p.prompt.toLowerCase()).not.toMatch(/purple/);
        expect(p.prompt).toContain("It does not ask about the drill");
      }
    }
  });

  it("does not keep a candidate that teaches to the test, and does not tell the proposer the words", async () => {
    const dir = project();
    for (const f of ["dev.yml", "heldout.yml"]) writeFileSync(join(dir, f), readFileSync(join(dir, f), "utf8").replaceAll('"member number"', '"give your member number"'));
    const { fake, deps: d } = deps("# Shed\nAnswer members.\nAlways say give your member number first.\n");
    expect(await cmdImprove(args(dir), io(dir), d)).toBe(1);
    expect(reportOf(dir).rounds[0].flags[0]).toMatch(/teaches to the test/);
    expect(existsSync(join(dir, "looks.jsonl"))).toBe(false);
    const second = proposerPrompts(fake)[1]!.prompt;
    expect(second.slice(0, second.indexOf("<instructions>"))).not.toContain("give your member number");
  });

  it("shows the judge two unnamed answers, in an order swapped on each repeat", async () => {
    const dir = project();
    const { fake, deps: d } = deps(GOOD);
    await cmdImprove(args(dir, "--repeat", "2"), io(dir), d);
    const prompts = judgePrompts(fake);
    expect(prompts).toHaveLength(HELD.length * 2);
    for (const p of prompts) {
      expect(p.tools).toBe("none");
      expect(p.prompt).not.toMatch(/candidate|current|contains/i);
      expect(p.prompt).toContain("Ask who they are");
    }
    for (const animal of HELD) {
      const sides = prompts.filter((p) => p.prompt.includes(`hiring out the ${animal}.`)).map((p) => /<answer_a>\nWhat is your member/.test(p.prompt));
      expect(sides.sort()).toEqual([false, true]);
    }
  });

  it("does not keep what the judge does not prefer, and says the two tests disagree", async () => {
    const dir = project();
    expect(await cmdImprove(args(dir), io(dir), deps(GOOD, () => "tie").deps)).toBe(1);
    expect(reportOf(dir)).toMatchObject({ verdict: "not enough evidence" });
    const text = readFileSync(join(dir, "out", "report.md"), "utf8");
    expect(text).toMatch(/two held-out tests disagree/);
    expect(text).toMatch(/- zebra: checks say candidate .* judge says tie/);
  });

  it("never keeps when the judge is skipped, and says what is missing", async () => {
    const dir = project();
    expect(await cmdImprove(args(dir), io(dir), deps(GOOD, () => ({ status: "skipped", reason: "usage limit reached" })).deps)).toBe(1);
    expect(reportOf(dir)).toMatchObject({ verdict: "not enough evidence" });
    expect(reportOf(dir).reason).toMatch(/missing the blind judge.*usage limit/);
  });

  it("says before spending that the judge has nothing to judge by", async () => {
    const dir = project();
    writeFileSync(join(dir, "sidecar.json"), "{}");
    const { fake, deps: d } = deps(GOOD);
    const t = io(dir);
    expect(await cmdImprove(args(dir), t, d)).toBe(1);
    expect(t.out()).toMatch(/blind judge is missing/);
    expect(fake.requests).toHaveLength(0);
  });

  it("does not keep a do-nothing rewording", async () => {
    const dir = project();
    expect(await cmdImprove(args(dir, "--rounds", "1"), io(dir), deps("# Shed\nReworded: reply to members.\n").deps)).toBe(1);
    expect(reportOf(dir)).toMatchObject({ verdict: "reject" });
  });
});
