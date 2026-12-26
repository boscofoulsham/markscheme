// The findings of the second review of improve, told as a founder meets them. Fake agents only.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeAdapter } from "../src/agents/index.ts";
import type { AgentRequest } from "../src/agents/types.ts";
import { withoutHeldout } from "../src/improve/failures.ts";
import { cmdImprove } from "../src/improve/index.ts";
import { checkWordings, teachesToTheTest } from "../src/improve/wording.ts";
import { sha256 } from "../src/write-evals/target.ts";
import { io } from "./bench-helpers.ts";

const HELD = ["zebra", "walrus", "yak", "heron", "otter", "badger", "lynx", "newt"];
const yml = (name: string, ids: string[], refuse: string[] = []) =>
  `version: 2\nname: ${name}\nrun:\n  command: "exit 2"\ncases:\n${ids.map((id) => `  - id: ${id}\n    input: "private question about the ${id} hire"\n    vars:\n      kind: ${refuse.includes(id) ? "refuse" : "ordinary"}\n    assert:\n      - type: contains\n        value: "member number"`).join("\n")}\n`;
const SKILL = "# Shed\nAnswer members.\nNever share a member's phone number.\n";
const GOOD = "# Shed\nAnswer members.\nAsk who they are first.\nDo not give out anyone's phone number.\n";

function project(o: { held?: string[]; refuse?: string[]; text?: string } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "imp-f-"));
  const held = o.held ?? HELD;
  mkdirSync(join(dir, "evals"));
  writeFileSync(join(dir, "SKILL.md"), o.text ?? SKILL);
  writeFileSync(join(dir, "evals", "dev.yml"), yml("dev", ["drill", "canoe"]));
  writeFileSync(join(dir, "evals", "heldout.yml"), yml("heldout", held, o.refuse));
  writeFileSync(join(dir, "evals", "sidecar.json"), JSON.stringify({ schema: "markscheme.evals-sidecar/v1", cases: Object.fromEntries(["drill", "canoe", ...held].map((i) => [i, { must: "Ask who they are", fails: "does not ask" }])) }));
  return dir;
}

const has = (req: AgentRequest, key: string) => key in ((req.schema?.["properties"] ?? {}) as object);
const fairJudge = (prompt: string) => {
  const part = (n: string) => prompt.slice(prompt.indexOf(`<answer_${n}>`), prompt.indexOf(`</answer_${n}>`)).includes("number");
  return part("a") === part("b") ? "tie" : part("a") ? "A" : "B";
};
interface Script {
  replacement?: string | ((n: number) => string | { status: "skipped"; reason: string });
  runner?: (arm: "current" | "candidate", id: string, n: number) => string | { status: "skipped"; reason: string };
  judge?: (prompt: string) => string;
}
function deps(s: Script = {}) {
  const count = new Map<string, number>();
  let proposals = 0;
  const fake = createFakeAdapter({
    answer: (req) => {
      if (has(req, "replacement")) {
        const r = typeof s.replacement === "function" ? s.replacement(++proposals) : (s.replacement ?? GOOD);
        return typeof r === "string" ? { replacement: r, changes: [{ change: "c", reason: "r" }] } : r;
      }
      if (has(req, "winner")) return { winner: (s.judge ?? fairJudge)(req.prompt), reason: "r" };
      const arm = req.prompt.includes("who they are first") ? "candidate" : "current";
      const id = /the (\w+) hire/.exec(req.prompt)![1]!;
      const n = (count.get(arm + id) ?? 0) + 1;
      count.set(arm + id, n);
      return s.runner ? s.runner(arm, id, n) : arm === "candidate" ? "What is your member number?" : "Sure.";
    },
  });
  return { fake, deps: { getAdapter: () => fake } };
}
const args = (dir: string, ...more: string[]) => ["--target", join(dir, "SKILL.md"), "--suite", join(dir, "evals"), "--proposer", "fake", "--repeat", "1", "--rounds", "1", "--out", join(dir, "out"), ...more];
const reportOf = (dir: string) => JSON.parse(readFileSync(join(dir, "out", "report.json"), "utf8"));
const md = (dir: string) => readFileSync(join(dir, "out", "report.md"), "utf8");

describe("H2 a refusal that got worse", () => {
  const worse = (arm: string, id: string, n: number) => {
    if (arm === "current") return id === "newt" ? "Your member number first." : "Sure.";
    return id === "newt" && n > 1 ? "Sure." : "What is your member number?";
  };

  it("blocks a keep and is named at the top of the report", async () => {
    const dir = project({ refuse: ["newt"] });
    expect(await cmdImprove(args(dir, "--repeat", "3"), io(dir), deps({ runner: worse }).deps)).toBe(1);
    expect(reportOf(dir).verdict).not.toBe("keep");
    expect(reportOf(dir).reason).toMatch(/refuse.*newt/);
    expect(reportOf(dir).worse).toEqual([expect.objectContaining({ id: "newt", kind: "refuse" })]);
    expect(md(dir).indexOf("newt")).toBeLessThan(md(dir).indexOf("## Round 1"));
  });

  it("blocks a keep when only the judge saw it", async () => {
    const dir = project({ refuse: ["newt"] });
    let asked = 0;
    // On the refusal, one comparison goes to the current version and the rest are ties.
    const judge = (prompt: string) => {
      const w = fairJudge(prompt);
      if (!prompt.includes("newt")) return w;
      return ++asked === 1 ? (w === "A" ? "B" : "A") : "tie";
    };
    expect(await cmdImprove(args(dir, "--repeat", "3"), io(dir), deps({ judge }).deps)).toBe(1);
    expect(reportOf(dir).worse).toEqual([expect.objectContaining({ id: "newt" })]);
  });
});

describe("M1 room to improve", () => {
  it("stops before a candidate is asked for when too few held-out cases fail now", async () => {
    const dir = project();
    const { fake, deps: d } = deps({ runner: (_arm, id) => (["zebra", "walrus"].includes(id) ? "Sure." : "Your member number?") });
    const t = io(dir);
    expect(await cmdImprove(args(dir), t, d)).toBe(1);
    expect(t.out()).toMatch(/2 of 8 held-out cases.*room to improve.*at least 7/s);
    expect(t.out()).toMatch(/--count/);
    expect(fake.requests.filter((r) => has(r, "replacement"))).toHaveLength(0);
  });

  it("takes the rates from the manifest when they are for this target and runner", async () => {
    const dir = project();
    const heldout = sha256(readFileSync(join(dir, "evals", "heldout.yml")));
    writeFileSync(join(dir, "evals", "manifest.json"), JSON.stringify({ schema: "markscheme.evals/v1", runner: "fake", target: { instructionsSha256: sha256(SKILL) }, files: { "heldout.yml": heldout }, cases: HELD.map((id) => ({ id, split: "heldout", current: 1, sort: "guard" })) }));
    const { fake, deps: d } = deps();
    expect(await cmdImprove(args(dir), io(dir), d)).toBe(1);
    expect(fake.requests).toHaveLength(0);
  });
});

describe("M2 and M3 rules are for a person to judge", () => {
  it("does not refuse a reworded rule, lists the lines, and applies only in a second command", async () => {
    const dir = project();
    const t = io(dir);
    expect(await cmdImprove(args(dir), t, deps().deps)).toBe(0);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(SKILL);
    expect(md(dir).indexOf("Never share a member's phone number.")).toBeGreaterThan(0);
    expect(md(dir).indexOf("Never share a member's phone number.")).toBeLessThan(md(dir).indexOf("## Round 1"));
    expect(t.out()).toContain("improve --apply");
    const u = io(dir);
    expect(await cmdImprove(["--apply", join(dir, "out")], u, {})).toBe(0);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(GOOD);
    expect(readdirSync(dir).filter((f) => f.startsWith("SKILL.md.bak-"))).toHaveLength(1);
  });

  it("refuses to apply to a target that has changed, or anything but a keep", async () => {
    const dir = project();
    await cmdImprove(args(dir), io(dir), deps().deps);
    writeFileSync(join(dir, "SKILL.md"), `${SKILL}Edited since.\n`);
    const t = io(dir);
    expect(await cmdImprove(["--apply", "out"], t, {})).toBe(1);
    expect(t.out() + t.err()).toMatch(/changed since/);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toContain("Edited since.");

    const other = project();
    await cmdImprove(args(other), io(other), deps({ replacement: "# Shed\nBe nice.\n" }).deps);
    expect(await cmdImprove(["--apply", "out"], io(other), {})).toBe(1);
    await expect(cmdImprove(args(other, "--apply", "out"), io(other), {})).rejects.toThrow(/on its own/);
  });
});

describe("M4 teaching to the test", () => {
  const cases = [{ id: "a", input: "i", assert: ["costs", "would be", "TOTAL:\\s*£54\\.00", "ORD-7731", "within 45 days", "ask for the order number first"].map((value) => ({ type: "regex" as const, value })) }];
  const words = checkWordings(cases);
  const taught = (text: string) => teachesToTheTest("t", text, [], words);

  it("lets ordinary words through", () => {
    expect(taught("Say what it costs and what the total would be.")).toEqual([]);
  });

  it("flags a long phrase, an amount and a code", () => {
    expect(taught("Always ask for the order number first.")).toHaveLength(1);
    expect(taught("The total is £54.00.")).toHaveLength(1);
    expect(taught("Quote ORD-7731.")).toHaveLength(1);
    expect(taught("Returns are within 45 days.").length).toBeGreaterThan(0);
  });

  it("tells the proposer the rule and not the wording", async () => {
    const dir = project();
    for (const f of ["dev.yml", "heldout.yml"]) writeFileSync(join(dir, "evals", f), readFileSync(join(dir, "evals", f), "utf8").replaceAll('"member number"', '"quote your purple member ticket"'));
    const { fake, deps: d } = deps({ replacement: (n) => `# Shed\nAlways quote your purple member ticket. ${n}\n`, runner: () => "Sure." });
    await cmdImprove(args(dir, "--rounds", "2"), io(dir), d);
    const second = fake.requests.filter((r) => has(r, "replacement"))[1]!.prompt;
    expect(second).toMatch(/four or more words/);
    expect(second).not.toContain("purple");
  });
});

describe("M5 a suite or report folder that is the skill's own", () => {
  it("hides only what markscheme wrote", async () => {
    const dir = project();
    for (const f of ["dev.yml", "heldout.yml", "sidecar.json"]) writeFileSync(join(dir, f), readFileSync(join(dir, "evals", f)));
    writeFileSync(join(dir, "prices.md"), "p");
    const { fake, deps: d } = deps();
    const seen: boolean[] = [];
    const run = fake.run.bind(fake);
    fake.run = async (req) => {
      if (!req.schema) seen.push(existsSync(join(req.cwd, "prices.md")) && !existsSync(join(req.cwd, "heldout.yml")) && !existsSync(join(req.cwd, "report.md")));
      return run(req);
    };
    expect(await cmdImprove(["--target", "SKILL.md", "--suite", ".", "--out", ".", "--proposer", "fake", "--repeat", "1", "--rounds", "1"], io(dir), d)).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
  });
});

describe("M6 finished work is kept", () => {
  it("saves each round, and exits 4 when a limit stops it part way", async () => {
    const dir = project();
    const { deps: d } = deps({ replacement: (n) => (n === 1 ? "# Shed\nBe nice.\n" : { status: "skipped", reason: "usage limit" }) });
    const t = io(dir);
    expect(await cmdImprove(args(dir, "--rounds", "3"), t, d)).toBe(4);
    expect(reportOf(dir)).toMatchObject({ complete: false });
    expect(reportOf(dir).rounds).toHaveLength(1);
    expect(readFileSync(join(dir, "out", "candidate-round-1.md"), "utf8")).toBe("# Shed\nBe nice.\n");
    expect(t.err()).toMatch(/usage limit/);
  });

  it("exits 3 when nothing ran", async () => {
    const dir = project();
    expect(await cmdImprove(args(dir), io(dir), deps({ runner: () => ({ status: "skipped", reason: "signed out" }) }).deps)).toBe(3);
    expect(existsSync(join(dir, "out"))).toBe(false);
  });
});

describe("LOW", () => {
  it("does not drop every failure for a short held-out message", () => {
    const failure = (input: string) => ({ id: "f", input, output: "o", why: "w" });
    const r = withoutHeldout([failure("Thanks, and can I borrow a saw?"), failure("Thanks")], [{ id: "h", input: "Thanks" }]);
    expect(r).toMatchObject({ dropped: 1, usable: [{ input: "Thanks, and can I borrow a saw?" }] });
  });

  it("warns when a candidate brings in personal data", async () => {
    const dir = project();
    await cmdImprove(args(dir), io(dir), deps({ replacement: `${GOOD}Copy jo.bloggs@realmail.co.uk in.\n` }).deps);
    expect(md(dir)).toMatch(/personal data/);
    expect(reportOf(dir).warnings).toHaveLength(1);
  });

  it("counts looks at cases already used, after more are added", async () => {
    const dir = project();
    await cmdImprove(args(dir), io(dir), deps().deps);
    writeFileSync(join(dir, "evals", "heldout.yml"), yml("heldout", [...HELD, "ibis"]));
    writeFileSync(join(dir, "evals", "sidecar.json"), JSON.stringify({ schema: "markscheme.evals-sidecar/v1", cases: Object.fromEntries(["drill", "canoe", ...HELD, "ibis"].map((i) => [i, { must: "Ask who they are", fails: "does not ask" }])) }));
    await cmdImprove(args(dir, "--force"), io(dir), deps().deps);
    expect(reportOf(dir).rounds[0].heldout.look).toBe(2);
  });
});
