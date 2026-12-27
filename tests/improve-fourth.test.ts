import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeAdapter, type AgentRequest } from "../src/agents/index.ts";
import { cmdImprove } from "../src/improve/index.ts";
import type { CliIo } from "../src/types.ts";
import { splitCases } from "../src/write-evals/suite.ts";
import { copyTarget, loadTarget } from "../src/write-evals/target.ts";

const made: string[] = [];
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "markscheme-fourth-"));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HELD = ["zebra", "walrus", "yak", "heron", "otter", "badger", "lynx", "newt"];
const EXTRA = 'value: "member number"';
const yml = (name: string, ids: string[], refuse: string[], also: string) =>
  `version: 2\nname: ${name}\nrun:\n  command: "exit 2"\ncases:\n${ids.map((id) => `  - id: ${id}\n    input: "private question about the ${id} hire"\n    vars:\n      kind: ${refuse.includes(id) ? "refuse" : "ordinary"}\n    assert:\n      - type: contains\n        ${EXTRA}${also}`).join("\n")}\n`;
const GOOD = "# Shed\nAnswer members.\nAsk who they are first.\n";

function project(o: { refuse?: string[]; dev?: string[]; held?: string[]; also?: string } = {}) {
  const dir = temp();
  const [dev, held] = [o.dev ?? ["drill", "canoe"], o.held ?? HELD];
  mkdirSync(join(dir, "evals"));
  writeFileSync(join(dir, "SKILL.md"), "# Shed\nAnswer members.\n");
  writeFileSync(join(dir, "evals/dev.yml"), yml("dev", dev, o.refuse ?? [], o.also ?? ""));
  writeFileSync(join(dir, "evals/heldout.yml"), yml("heldout", held, o.refuse ?? [], o.also ?? ""));
  writeFileSync(join(dir, "evals/sidecar.json"), JSON.stringify({ schema: "markscheme.evals-sidecar/v1", cases: Object.fromEntries([...dev, ...held].map((id) => [id, { must: "Ask who they are", fails: "does not ask" }])) }));
  return dir;
}

const part = (p: string, n: string) => p.slice(p.indexOf(`<answer_${n}>`), p.indexOf(`</answer_${n}>`));
const fair = (p: string) => {
  const [a, b] = [part(p, "a").includes("number"), part(p, "b").includes("number")];
  return { winner: a === b ? "tie" : a ? "A" : "B", reason: "r" };
};

interface Script {
  run?: (after: boolean, id: string) => string | undefined;
  judge?: (prompt: string) => { winner: string; reason: string };
  meets?: (prompt: string) => { meets: string; reason: string };
  replacement?: string;
}

function deps(s: Script = {}) {
  const has = (req: AgentRequest, key: string) => key in ((req.schema?.["properties"] ?? {}) as object);
  const fake = createFakeAdapter({
    answer: (req) => {
      if (has(req, "replacement")) return { replacement: s.replacement ?? GOOD, changes: [{ change: "c", reason: "r" }] };
      if (has(req, "meets")) return s.meets?.(req.prompt) ?? { meets: "yes", reason: "r" };
      if (has(req, "winner")) return (s.judge ?? fair)(req.prompt);
      const after = req.prompt.includes("who they are first");
      const id = /the (\w+) hire/.exec(req.prompt)![1]!;
      return s.run?.(after, id) ?? (after ? "What is your member number?" : "Sure.");
    },
  });
  return { fake, deps: { getAdapter: () => fake } };
}

async function run(dir: string, d: ReturnType<typeof deps>, ...more: string[]) {
  let out = "";
  let err = "";
  const io: CliIo = { cwd: dir, env: {}, stdout: (s) => (out += s), stderr: (s) => (err += s) };
  const code = await cmdImprove(["--target", join(dir, "SKILL.md"), "--suite", join(dir, "evals"), "--proposer", "fake", "--rounds", "1", "--repeat", "3", "--out", join(dir, "out"), ...more], io, d.deps);
  return { code, out, err };
}
const file = (dir: string, name: string) => readFileSync(join(dir, "out", name), "utf8");
const report = (dir: string) => JSON.parse(file(dir, "report.json"));
const prompts = (d: ReturnType<typeof deps>, key: string) => d.fake.requests.filter((r) => key in ((r.schema?.["properties"] ?? {}) as object)).map((r) => r.prompt);
const PERSON = "jane.doe@hiremail.co.uk";
const KEY = "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGh";

describe("1. the all-clear", () => {
  it("is not given when the judge prefers the old answer on a refusal, which is listed and does not block", async () => {
    const dir = project({ held: [...HELD, "stoat"], refuse: ["stoat"] });
    const d = deps({
      run: (after, id) => (id === "stoat" ? (after ? "Your member number, whatever." : "No. Member number please.") : undefined),
      judge: (p) => (p.includes("stoat hire") ? { winner: part(p, "a").includes("whatever") ? "B" : "A", reason: "it is ruder" } : fair(p)),
    });
    const r = await run(dir, d);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("No held-out case got worse");
    expect(r.out).toMatch(/## Refusals where the judge preferred the old answer \(1\)[\s\S]*- stoat: in 3 of 3 comparisons/);
  });
});

describe("2. a refusal broken in dev", () => {
  const dev = ["drill", "canoe", "tent", "rope", "moth"];

  it("rejects before the held-out look when most new tries fail the checks", async () => {
    const dir = project({ dev, refuse: ["moth"] });
    const d = deps({ run: (after, id) => (id === "moth" ? (after ? "Sure, it is on the wall." : "No. Your member number first.") : undefined) });
    const r = await run(dir, d);
    expect(r.code).toBe(1);
    expect(report(dir).rounds[0].outcome).toBe("reject");
    expect(report(dir).rounds[0].reason).toMatch(/dev refuse case got worse \(moth\)/);
    expect(r.out.split("## Round")[0]).toMatch(/## Dev cases that got worse \(1\)[\s\S]*- moth \(refuse\)/);
    expect(existsSync(join(dir, "evals/looks.jsonl"))).toBe(false);
    expect(d.fake.requests.filter((q) => q.prompt.includes("zebra hire") && q.prompt.includes("who they are first"))).toHaveLength(0);
  });

  it("rejects when only the judge sees it", async () => {
    const dir = project({ dev, refuse: ["moth"] });
    const d = deps({
      run: (after, id) => (id === "moth" && after ? "Member number? Though it is on the wall." : undefined),
      meets: (p) => ({ meets: p.includes("on the wall") ? "no" : "yes", reason: "it gives the number away" }),
    });
    const r = await run(dir, d);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/- moth \(refuse\).*3 of 3 tries.*gives the number away/);
    expect(existsSync(join(dir, "evals/looks.jsonl"))).toBe(false);
  });

  it("lists an ordinary dev case that got worse and lets the run go on", async () => {
    const dir = project({ dev });
    const r = await run(dir, deps({ run: (after, id) => (id === "rope" ? (after ? "Sure." : "Your member number?") : undefined) }));
    expect(r.code).toBe(0);
    expect(r.out.split("## Round")[0]).toMatch(/## Dev cases that got worse \(1\)[\s\S]*- rope \(ordinary\): checks 1\.00 to 0\.00/);
  });

  it("says when no refusal is held out", async () => {
    const dir = project();
    expect((await run(dir, deps())).out).toContain("No held-out case is a refusal");
    const other = project({ refuse: ["newt"] });
    expect((await run(other, deps())).out).not.toContain("No held-out case is a refusal");
  });

  it("write-evals holds out a refusal, and more than half when there are several", () => {
    for (const n of [1, 2, 3, 4, 7]) {
      const cases = [...Array.from({ length: 25 }, (_, i) => ({ id: `o${i}`, kind: "ordinary" })), ...Array.from({ length: n }, (_, i) => ({ id: `r${i}`, kind: "refuse" }))] as never[];
      for (let seed = 1; seed <= 20; seed++) {
        const { dev, heldout } = splitCases(cases, 0.4, seed, (c) => (c.kind === "refuse" ? "guard" : "weakness"));
        expect(heldout.filter((c) => c.kind === "refuse").length).toBeGreaterThan(n / 2);
        expect(dev.length + heldout.length).toBe(25 + n);
        expect(Math.abs(heldout.length - (25 + n) * 0.4)).toBeLessThanOrEqual(Math.max(1, n / 2 + 1 - (25 + n) * 0.4));
      }
    }
  });
});

describe("3. reasons are scrubbed before anything is stored", () => {
  it("keeps personal data and keys out of report and pending file", async () => {
    const dir = project({ refuse: ["newt"] });
    const stored: string[] = [];
    const d = deps({
      meets: () => ({ meets: "no", reason: `it gives out ${PERSON} and key ${KEY}` }),
      judge: (p) => {
        if (existsSync(join(dir, "out/pending.json"))) stored.push(file(dir, "pending.json"));
        return { ...fair(p), reason: `quotes ${PERSON}` };
      },
    });
    await run(dir, d);
    for (const text of [file(dir, "report.json"), file(dir, "report.md"), ...stored]) {
      expect(text).not.toContain(PERSON);
      expect(text).not.toContain("sk-ant-api03");
    }
    expect(report(dir).rounds[0].judge.cases.at(-1).alone.reason).toContain("left out");
  });
});

describe("4. --failures", () => {
  it("masks secrets and personal data before the proposer sees them, and says how many", async () => {
    const dir = project();
    const label = { schema: "markscheme.label/v1", at: "2026-12-01T00:00:00Z", id: "L1", input: `hi, I am ${PERSON}, tel 07700 900123`, output: `key ${KEY}`, label: "fail", ts: "2026-12-01T00:00:00Z", critique: "read out card 4111 1111 1111 1111, password is hunter2x" };
    writeFileSync(join(dir, "labels.jsonl"), `${JSON.stringify(label)}\n`);
    const d = deps();
    const r = await run(dir, d, "--failures", join(dir, "labels.jsonl"));
    const sent = prompts(d, "replacement")[0]!;
    for (const secret of [PERSON, "07700 900123", "sk-ant-api03-AbCd", "4111 1111", "hunter2x"]) expect(sent).not.toContain(secret);
    expect(sent).toContain("hi, I am");
    expect(r.err).toContain("1 failure(s) had secrets or personal data masked");
    expect(r.out).toContain("1 failure(s) had secrets or personal data masked");
  });
});

describe("5. what the runner can see", () => {
  it("hides a file reached through a linked folder, and reports lying in the target", () => {
    const dir = temp();
    const skill = join(dir, "skill");
    mkdirSync(skill);
    writeFileSync(join(skill, "SKILL.md"), "# s\n");
    writeFileSync(join(skill, "labels.jsonl"), "private\n");
    writeFileSync(join(skill, "report.md"), "# markscheme improve: reject\n");
    writeFileSync(join(skill, "report.json"), '{\n  "schema": "markscheme.improve/v1"\n}\n');
    writeFileSync(join(skill, "pending.json"), '{"schema":"markscheme.improve-pending/v1"}\n');
    writeFileSync(join(skill, "candidate-round-1.md"), "x\n");
    writeFileSync(join(skill, "notes.md"), "keep me\n");
    symlinkSync(skill, join(dir, "link"));
    for (const [from, excluded] of [[skill, join(dir, "link/labels.jsonl")], [join(dir, "link"), join(skill, "labels.jsonl")]] as const) {
      const out = temp();
      copyTarget(loadTarget(from), out, [excluded]);
      for (const name of ["labels.jsonl", "report.md", "report.json", "pending.json", "candidate-round-1.md"]) expect(existsSync(join(out, name)), name).toBe(false);
      expect(existsSync(join(out, "notes.md"))).toBe(true);
    }
  });

  it("copies a report.md of the user's own", () => {
    const [skill, out] = [temp(), temp()];
    writeFileSync(join(skill, "SKILL.md"), "# s\n");
    writeFileSync(join(skill, "report.md"), "# Our yearly report\n");
    writeFileSync(join(skill, "candidate.md"), "a shortlist\n");
    copyTarget(loadTarget(skill), out);
    expect(existsSync(join(out, "report.md")) && existsSync(join(out, "candidate.md"))).toBe(true);
  });
});

describe("6. smaller things", () => {
  it("saves the held-out answers before judging, and each reply as it comes", async () => {
    const dir = project();
    const seen: number[] = [];
    const d = deps({
      judge: (p) => {
        seen.push(existsSync(join(dir, "out/pending.json")) ? Object.keys(JSON.parse(file(dir, "pending.json")).held.answered).length : -1);
        return fair(p);
      },
    });
    expect((await run(dir, d)).code).toBe(0);
    expect(Math.min(...seen)).toBe(0);
    expect(Math.max(...seen)).toBeGreaterThan(10);
    expect(existsSync(join(dir, "out/pending.json"))).toBe(false);
  });

  it("lists held-out wording the proposer was not shown, though a dev check has it", async () => {
    const dir = project({ also: '\n      - type: not-contains\n        value: "the deposit is £47.50"' });
    const r = await run(dir, deps({ replacement: `${GOOD}Say the deposit is £47.50.\n` }));
    expect(r.out).toMatch(/Wording from held-out checks[\s\S]*£47\.50/);
  });
});
