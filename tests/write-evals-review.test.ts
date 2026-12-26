// One test per finding of the review of write-evals. Fake agents only.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeAdapter, type FakeOptions } from "../src/agents/index.ts";
import type { AgentRequest } from "../src/agents/types.ts";
import { validateCases } from "../src/write-evals/cases.ts";
import { verdictFor } from "../src/write-evals/discriminate.ts";
import { cmdWriteEvals } from "../src/write-evals/index.ts";
import { io } from "./bench-helpers.ts";

const INPUTS = ["alpha drill", "borrow canoe", "late fee", "broken saw", "opening hours", "new member", "ladder hire", "lost key", "gift card", "wet boots", "green tent", "old pump", "red sander", "tall steps", "blue cart", "soft broom", "hot iron", "cold box", "long hose", "big fan"];
type Raw = Record<string, unknown>;
const kase = (i: number, over: Raw = {}): Raw => ({ id: `k${i}`, kind: "ordinary", input: INPUTS[i], why: "w", good_answer_must: "Say XYZ.", fails_by: "It does not.", good_answer: "XYZ ok", checks: [{ type: "contains", value: "XYZ" }], ...over });
const many = (n: number) => Array.from({ length: n }, (_, i) => kase(i));
const study = (cases: Raw[]) => ({ purpose: "p", failure_modes: [], cases });
const isStudy = (req: AgentRequest) => "cases" in ((req.schema?.["properties"] ?? {}) as object);

function project(text = "# S\nAlways say XYZ.\n"): string {
  const dir = mkdtempSync(join(tmpdir(), "we-rev-"));
  writeFileSync(join(dir, "s.md"), text);
  return dir;
}
const fakeDeps = (answer: FakeOptions["answer"]) => {
  const fake = createFakeAdapter({ answer });
  return { fake, deps: { getAdapter: () => fake } };
};
// Says XYZ only when the instruction that asks for it is there.
const obeys = (cases: Raw[]) => fakeDeps((req) => (isStudy(req) ? study(cases) : req.prompt.includes("Always say XYZ") ? "XYZ ok" : "no idea"));
const args = (dir: string, ...more: string[]) => ["--target", join(dir, "s.md"), "--out", join(dir, "evals"), "--agent", "fake", "--repeat", "1", ...more];
const manifestOf = (dir: string) => JSON.parse(readFileSync(join(dir, "evals", "manifest.json"), "utf8"));

describe("H2 refused patterns", () => {
  const words = "^\\s*(?:\\S+(?:\\s+|$)){1,119}$";

  it("drops the bad check, not the case, and shows the pattern", async () => {
    const { cases, rejected, refused } = await validateCases([kase(0, { checks: [{ type: "regex", value: words }, { type: "contains", value: "XYZ" }] }), kase(1, { checks: [{ type: "regex", value: words }] })]);
    expect(cases.map((c) => c.id)).toEqual(["k0"]);
    expect(cases[0]!.assert).toHaveLength(1);
    expect(rejected[0]!.reason).toContain(words);
    expect(refused.map((r) => r.id)).toEqual(["k0", "k1"]);
    expect(refused[0]!.reason).toContain(words);
  });

  it("offers max-words and min-words", async () => {
    const { cases } = await validateCases([kase(0, { checks: [{ type: "contains", value: "XYZ" }, { type: "max-words", value: "119" }, { type: "min-words", value: "2" }] })]);
    expect(cases[0]!.assert.map((a) => [a.type, a.value])).toEqual([["contains", "XYZ"], ["max-words", 119], ["min-words", 2]]);
  });

  it("states the pattern rules and gives the writer one repair pass", async () => {
    const dir = project();
    let studies = 0;
    const { fake, deps } = fakeDeps((req) => {
      if (!isStudy(req)) return req.prompt.includes("Always say XYZ") ? "XYZ ok" : "no";
      return study(++studies === 1 ? many(16).map((c) => ({ ...c, checks: [{ type: "regex", value: words }] })) : many(16));
    });
    expect(await cmdWriteEvals(args(dir, "--count", "16"), io(dir), deps)).toBe(0);
    const prompts = fake.requests.filter(isStudy);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]!.prompt).toMatch(/max-words/);
    expect(prompts[0]!.prompt).toMatch(/repeated group/);
    expect(prompts[1]!.prompt).toContain(words);
    expect(manifestOf(dir).counts).toMatchObject({ rejected: 0 });
  });
});

describe("H3 files in --out", () => {
  it("refuses to overwrite or delete files it did not write, even with --force", async () => {
    const dir = project();
    writeFileSync(join(dir, "sidecar.json"), "MY SIDECAR");
    writeFileSync(join(dir, "flagged.yml"), "MY LIST");
    for (const force of [[], ["--force"]]) {
      const { fake, deps } = obeys(many(16));
      await expect(cmdWriteEvals(["--target", "s.md", "--out", ".", "--agent", "fake", ...force], io(dir), deps)).rejects.toThrow(/sidecar\.json|flagged\.yml/);
      expect(fake.requests).toHaveLength(0);
    }
    expect(readFileSync(join(dir, "sidecar.json"), "utf8")).toBe("MY SIDECAR");
    expect(readFileSync(join(dir, "flagged.yml"), "utf8")).toBe("MY LIST");
  });

  it("with --force replaces its own files, and only when there are enough cases", async () => {
    const dir = project();
    expect(await cmdWriteEvals(args(dir, "--count", "16"), io(dir), obeys(many(16)).deps)).toBe(0);
    const kept = readFileSync(join(dir, "evals", "dev.yml"), "utf8");
    expect(await cmdWriteEvals(args(dir, "--force"), io(dir), obeys([]).deps)).toBe(1);
    expect(readFileSync(join(dir, "evals", "dev.yml"), "utf8")).toBe(kept);
    expect(existsSync(join(dir, "evals", "heldout.yml"))).toBe(true);
    expect(await cmdWriteEvals(args(dir, "--force", "--count", "16"), io(dir), obeys(many(16)).deps)).toBe(0);
  });

  it("writes nothing at all when there are too few usable cases", async () => {
    const dir = project();
    expect(await cmdWriteEvals(args(dir), io(dir), obeys(many(1)).deps)).toBe(1);
    expect(existsSync(join(dir, "evals")) ? readdirSync(join(dir, "evals")) : []).toEqual([]);
  });
});

describe("M3 does the case tell good from bad", () => {
  it("keeps a case the instructions make a difference to, and flags one they do not", async () => {
    const dir = project();
    const cases = [...many(12), kase(12, { id: "same-anyway", good_answer: "hello XYZ", checks: [{ type: "contains", value: "hello" }] })];
    const { deps } = fakeDeps((req) => {
      if (isStudy(req)) return study(cases);
      const greeting = req.prompt.includes(INPUTS[12]!) ? "hello " : "";
      return `${greeting}${req.prompt.includes("Always say XYZ") ? "XYZ" : "no"}`;
    });
    expect(await cmdWriteEvals(args(dir, "--count", "13"), io(dir), deps)).toBe(0);
    const m = manifestOf(dir);
    expect(m.flagged.map((f: Raw) => [f["id"], f["flag"]])).toEqual([["same-anyway", expect.stringMatching(/the instructions make no difference here/)]]);
    expect(m.counts.dev + m.counts.heldout).toBe(12);
    expect(m.cases.find((c: Raw) => c["id"] === "k0")).toMatchObject({ current: 1, broken: { removed: 0, cut: 0, lazy: 0 } });
    expect(m.cases.find((c: Raw) => c["id"] === "same-anyway")).toMatchObject({ current: 1, broken: { removed: 1, cut: 1 } });
  });

  it("does not let a check that most cases share stand in for a case's own", async () => {
    const dir = project("# S\nAlways say XYZ and sign off.\n");
    const sign = { type: "contains", value: "Bye" };
    const cases: Raw[] = many(12).map((c) => ({ ...c, good_answer: "XYZ Bye", checks: [...(c["checks"] as Raw[]), sign] }));
    cases.push(kase(12, { id: "only-the-sign-off", good_answer: "hello Bye", checks: [{ type: "contains", value: "hello" }, sign] }));
    const { deps } = fakeDeps((req) => {
      if (isStudy(req)) return study(cases);
      const greeting = req.prompt.includes(INPUTS[12]!) ? "hello " : "";
      return `${greeting}${req.prompt.includes("Always say XYZ") ? "XYZ Bye" : "no"}`;
    });
    expect(await cmdWriteEvals(args(dir, "--count", "13"), io(dir), deps)).toBe(0);
    const m = manifestOf(dir);
    expect(m.flagged.map((f: Raw) => [f["id"], f["flag"]])).toEqual([["only-the-sign-off", expect.stringMatching(/make no difference here.*own checks/)]]);
    expect(m.cases.find((c: Raw) => c["id"] === "only-the-sign-off")).toMatchObject({ current: 1, broken: { removed: 0 }, own: { current: 1, removed: 1 } });
  });

  it("flags every case when the runner answers the same whatever it is told", async () => {
    const dir = project();
    const { deps } = fakeDeps((req) => (isStudy(req) ? study(many(10)) : "XYZ whatever I am told"));
    const t = io(dir);
    expect(await cmdWriteEvals(args(dir, "--count", "10"), t, deps)).toBe(1);
    expect(t.out().match(/the instructions make no difference/g)).toHaveLength(10);
  });

  it("never counts a lost try towards keeping a case", async () => {
    const dir = project();
    const { deps } = fakeDeps((req) => (isStudy(req) ? study(many(4)) : req.prompt.includes("Always say XYZ") ? "XYZ" : { status: "error", reason: "timed out", ms: 1 }));
    expect(await cmdWriteEvals(args(dir, "--count", "4"), io(dir), deps)).toBe(1);
  });

  it("says plainly why, for a case nothing passes and for a goal with no target", () => {
    const d = { id: "a", current: 0, reference: null, broken: { removed: 0, cut: 0, lazy: 0 } };
    expect(verdictFor(d, true).flag).not.toMatch(/pass at 0/);
    const goal = { id: "a", current: null, reference: 1, broken: { removed: null, cut: null, lazy: 1 } };
    expect(verdictFor(goal, false).flag).toMatch(/lazy/);
  });

  it("describes what was tried when there is only a goal", async () => {
    const dir = project();
    const { deps } = fakeDeps((req) => (isStudy(req) ? study(many(10)) : "XYZ"));
    const t = io(dir);
    await cmdWriteEvals(["--goal", "say XYZ", "--out", join(dir, "g"), "--agent", "fake", "--repeat", "1", "--count", "10"], t, deps);
    expect(t.out()).toMatch(/only the lazy answer was tried/);
    expect(t.out()).not.toMatch(/and no instructions/);
  });
});

describe("M4 a skill folder", () => {
  it("gives the runner the skill's other files and read tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "we-skill-"));
    mkdirSync(join(dir, "skill", "references"), { recursive: true });
    writeFileSync(join(dir, "skill", "SKILL.md"), "# S\nAlways apply references/policy.md.\n");
    writeFileSync(join(dir, "skill", "references", "policy.md"), "Say XYZ.");
    const seen: boolean[] = [];
    const { deps } = fakeDeps((req) => {
      if (isStudy(req)) return study(many(16));
      const has = existsSync(join(req.cwd, "references", "policy.md"));
      if (req.prompt.includes("Always apply")) seen.push(has && req.tools === "read");
      return has && req.prompt.includes("Always apply") ? "XYZ" : "no";
    });
    expect(await cmdWriteEvals(["--target", "skill", "--out", "evals", "--agent", "fake", "--repeat", "1", "--count", "16"], io(dir), deps)).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
  });
});

describe("M7 secrets and personal data", () => {
  it("leaves out any case that holds them, without repeating them", async () => {
    const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const { cases, rejected } = await validateCases([
      kase(0, { input: "Mail me at jo.bloggs@realmail.co.uk about the drill" }),
      kase(1, { checks: [{ type: "contains", value: token }] }),
      kase(2, { good_answer_must: `Use the token ${token}.` }),
      kase(3, { input: "My address is sam@example.com, can I borrow a canoe?" }),
    ]);
    expect(cases.map((c) => c.id)).toEqual(["k3"]);
    expect(rejected).toHaveLength(3);
    expect(JSON.stringify(rejected)).not.toContain(token);
    expect(JSON.stringify(rejected)).not.toContain("bloggs");
  });
});
