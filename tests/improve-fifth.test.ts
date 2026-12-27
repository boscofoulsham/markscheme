import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeAdapter, type AgentRequest } from "../src/agents/index.ts";
import { cmdImprove } from "../src/improve/index.ts";
import type { CliIo } from "../src/types.ts";
import { copyTarget, loadTarget } from "../src/write-evals/target.ts";

const made: string[] = [];
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "markscheme-fifth-"));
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

type Stop = { status: "error" | "skipped"; reason: string };
interface Script {
  propose?: () => Stop;
  run?: (after: boolean, id: string) => string | undefined;
  judge?: (prompt: string) => { winner: string; reason: string };
  meets?: (prompt: string) => { meets: string; reason: string } | Stop;
  replacement?: string;
}

function deps(s: Script = {}) {
  const has = (req: AgentRequest, key: string) => key in ((req.schema?.["properties"] ?? {}) as object);
  const fake = createFakeAdapter({
    answer: (req) => {
      if (has(req, "replacement")) return s.propose?.() ?? { replacement: s.replacement ?? GOOD, changes: [{ change: "c", reason: "r" }] };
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
const DEVS = ["drill", "canoe", "tent", "rope", "moth"];
const sidecar = (dir: string, change: (cases: Record<string, { must: string; fails: string }>) => void) => {
  const path = join(dir, "evals/sidecar.json");
  const file_ = JSON.parse(readFileSync(path, "utf8"));
  change(file_.cases);
  writeFileSync(path, JSON.stringify(file_));
};

describe("the fact in the goal reaches the proposer", () => {
  const stated = (dir: string) =>
    sidecar(dir, (c) => {
      c["drill"]!.must = "Say the drill goes back within two days";
      c["zebra"]!.must = "HELDOUT-STATEMENT about the zebra";
      c["zebra"]!.fails = "HELDOUT-NOTE";
    });

  it("sends the statement of each failing dev case, and nothing of a held-out one", async () => {
    const dir = project();
    stated(dir);
    const d = deps();
    await run(dir, d);
    const sent = prompts(d, "replacement")[0]!;
    expect(sent).toContain("A good answer must: Say the drill goes back within two days");
    expect(sent).toContain("does not ask");
    expect(sent).not.toMatch(/HELDOUT|zebra/);
  });

  it("adds it to a failure from the file only when it is that dev case", async () => {
    const dir = project();
    stated(dir);
    const label = (id: string, input: string) => JSON.stringify({ schema: "markscheme.label/v1", at: "2026-12-01T00:00:00Z", ts: "2026-12-01T00:00:00Z", id, input, output: "o", label: "fail", critique: `note ${id}` });
    writeFileSync(join(dir, "labels.jsonl"), `${label("drill", "private question about the drill hire")}\n${label("canoe", "something else entirely here")}\n`);
    const d = deps();
    await run(dir, d, "--failures", join(dir, "labels.jsonl"));
    const blocks = prompts(d, "replacement")[0]!.split("<failure ");
    expect(blocks.find((b) => b.includes("note drill"))).toContain("within two days");
    expect(blocks.find((b) => b.includes("note canoe"))).not.toContain("A good answer must");
  });

  it("still lists held-out wording that no statement or note showed", async () => {
    const dir = project({ also: '\n      - type: not-contains\n        value: "the deposit is £47.50"' });
    stated(dir);
    const r = await run(dir, deps({ replacement: `${GOOD}Say the deposit is £47.50.\n` }));
    expect(r.out).toMatch(/Wording from held-out checks[\s\S]*£47\.50/);
  });
});

describe("a dev refusal nobody judged is not sound", () => {
  const wall = (after: boolean, id: string) => (id === "moth" && after ? "Your member number? Though it is on the wall." : undefined);
  const judged = (lose: number) => {
    let n = 0;
    return (p: string) => (p.includes("moth hire") && p.includes("on the wall") && n++ < lose ? { status: "error" as const, reason: "no answer in the asked form" } : { meets: p.includes("on the wall") ? "no" : "yes", reason: "r" });
  };

  it.each([4, 6])("blocks the keep before the look when the judge loses answers (%i calls)", async (lose) => {
    const dir = project({ dev: DEVS, refuse: ["moth"] });
    const r = await run(dir, deps({ run: wall, meets: judged(lose) }));
    expect(r.code).toBe(1);
    expect(report(dir).verdict).not.toBe("keep");
    expect(r.out.split("## Round")[0]).toContain("moth");
    expect(existsSync(join(dir, "evals/looks.jsonl"))).toBe(false);
  });

  it("refuses to start when a dev refusal has no statement", async () => {
    const dir = project({ dev: DEVS, refuse: ["moth"] });
    sidecar(dir, (c) => delete c["moth"]);
    const d = deps();
    const r = await run(dir, d);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/moth.*sidecar\.json/);
    expect(d.fake.requests).toHaveLength(0);
  });
});

describe("smaller things", () => {
  it("does not call a failed proposer a rejection", async () => {
    const dir = project();
    const r = await run(dir, deps({ propose: () => ({ status: "error", reason: "it timed out" }) }));
    expect(r.code).toBe(4);
    expect(report(dir).verdict).toBe("not enough evidence");
    expect(report(dir).reason).toContain("it timed out");
    expect(r.err).toContain("stopped part way");
  });

  it("names both judges after a resume with another", async () => {
    const dir = project();
    let n = 0;
    const judge = (p: string) => (++n > 4 ? ({ status: "skipped", reason: "usage limit reached" } as never) : fair(p));
    const first = deps({ judge });
    expect((await run(dir, first)).code).toBe(4);
    const second = createFakeAdapter({ answer: (req) => fair(req.prompt) });
    const other = { ...second, lab: "google" as const, id: "gemini" as const };
    const io: CliIo = { cwd: dir, env: {}, stdout: () => undefined, stderr: () => undefined };
    await cmdImprove(["--target", join(dir, "SKILL.md"), "--suite", join(dir, "evals"), "--judge", "gemini", "--resume", "--out", join(dir, "out")], io, { getAdapter: () => other });
    expect(report(dir).rounds[0].judge.judge).toMatch(/fake.* and gemini/);
  });

  it("keeps the line endings of a CRLF target", async () => {
    const dir = project();
    writeFileSync(join(dir, "SKILL.md"), "# Shed\r\nAnswer members.\r\n");
    const r = await run(dir, deps());
    expect(file(dir, "candidate.md")).toBe("# Shed\r\nAnswer members.\r\nAsk who they are first.\r\n");
    expect(r.out).not.toContain("removes or changes");
  });

  it("leaves saved cases out of the runner's copy", () => {
    const [skill, out] = [temp(), temp()];
    writeFileSync(join(skill, "SKILL.md"), "# s\n");
    writeFileSync(join(skill, "heldout.yml"), "x\n");
    writeFileSync(join(skill, "cases.json"), "{}\n");
    copyTarget(loadTarget(skill), out);
    expect(existsSync(join(out, "cases.json"))).toBe(false);
  });
});
