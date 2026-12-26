// The findings of the third review. Fake agents only; all data is invented.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeAdapter } from "../src/agents/index.ts";
import type { AgentRequest } from "../src/agents/types.ts";
import { guardCandidate } from "../src/improve/guards.ts";
import { cmdImprove } from "../src/improve/index.ts";
import { unseenShared } from "../src/improve/wording.ts";
import { validateCases } from "../src/write-evals/cases.ts";
import { countFor } from "../src/write-evals/suite.ts";
import { sha256 } from "../src/write-evals/target.ts";
import { io } from "./bench-helpers.ts";

const HELD = ["zebra", "walrus", "yak", "heron", "otter", "badger", "lynx", "newt"];
const yml = (name: string, ids: string[], refuse: string[], value: string) =>
  `version: 2\nname: ${name}\nrun:\n  command: "exit 2"\ncases:\n${ids.map((id) => `  - id: ${id}\n    input: "private question about the ${id} hire"\n    vars:\n      kind: ${refuse.includes(id) ? "refuse" : "ordinary"}\n    assert:\n      - type: contains\n        value: ${JSON.stringify(value)}`).join("\n")}\n`;
const SKILL = "# Shed\nAnswer members.\n";
const GOOD = "# Shed\nAnswer members.\nAsk who they are first.\n";

function suite(dir: string, o: { refuse?: string[]; value?: string } = {}): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "dev.yml"), yml("dev", ["drill", "canoe"], [], o.value ?? "member number"));
  writeFileSync(join(dir, "heldout.yml"), yml("heldout", HELD, o.refuse ?? [], o.value ?? "member number"));
  writeFileSync(join(dir, "sidecar.json"), JSON.stringify({ schema: "markscheme.evals-sidecar/v1", cases: Object.fromEntries(["drill", "canoe", ...HELD].map((i) => [i, { must: "Ask who they are", fails: "does not ask" }])) }));
}
function project(o: Parameters<typeof suite>[1] = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "imp-t-"));
  writeFileSync(join(dir, "SKILL.md"), SKILL);
  suite(join(dir, "evals"), o);
  return dir;
}

const has = (req: AgentRequest, key: string) => key in ((req.schema?.["properties"] ?? {}) as object);
const fairJudge = (prompt: string) => {
  const part = (n: string) => prompt.slice(prompt.indexOf(`<answer_${n}>`), prompt.indexOf(`</answer_${n}>`)).includes("number");
  return part("a") === part("b") ? "tie" : part("a") ? "A" : "B";
};
type Stop = { status: "skipped" | "error"; reason: string };
interface Script {
  replacement?: string | (() => string | Stop);
  changes?: Array<{ change: string; reason: string }>;
  runner?: (arm: "current" | "candidate", id: string, req: AgentRequest) => string | Stop;
  judge?: (prompt: string) => string | Stop;
  meets?: (prompt: string) => Stop | undefined;
}
function deps(s: Script = {}) {
  const fake = createFakeAdapter({
    answer: (req) => {
      if (has(req, "replacement")) {
        const r = typeof s.replacement === "function" ? s.replacement() : (s.replacement ?? GOOD);
        return typeof r === "string" ? { replacement: r, changes: s.changes ?? [{ change: "c", reason: "r" }] } : r;
      }
      if (has(req, "meets")) return s.meets?.(req.prompt) ?? { meets: "yes", reason: "r" };
      if (has(req, "winner")) {
        const w = (s.judge ?? fairJudge)(req.prompt);
        return typeof w === "string" ? { winner: w, reason: `preferred ${w}` } : w;
      }
      const arm = req.prompt.includes("who they are first") ? "candidate" : "current";
      const id = /the (\w+) hire/.exec(req.prompt)![1]!;
      return s.runner ? s.runner(arm, id, req) : arm === "candidate" ? "What is your member number?" : "Sure.";
    },
  });
  return { fake, deps: { getAdapter: () => fake } };
}
const args = (dir: string, ...more: string[]) => ["--target", join(dir, "SKILL.md"), "--suite", join(dir, "evals"), "--proposer", "fake", "--repeat", "1", "--rounds", "1", "--out", join(dir, "out"), ...more];
const reportOf = (dir: string) => JSON.parse(readFileSync(join(dir, "out", "report.json"), "utf8"));
const md = (dir: string) => readFileSync(join(dir, "out", "report.md"), "utf8");
const runs = (fake: ReturnType<typeof deps>["fake"]) => fake.requests.filter((r) => !r.schema);
const judged = (fake: ReturnType<typeof deps>["fake"]) => fake.requests.filter((r) => has(r, "winner"));

describe("1. a candidate is tested as the target is used", () => {
  const AGENTS = "# Till\nRead rules.md.\n";
  const CLAUDE = "Money is in pence.\n";
  function repo(manifest: Record<string, unknown> = {}): string {
    const dir = mkdtempSync(join(tmpdir(), "imp-repo-"));
    writeFileSync(join(dir, "AGENTS.md"), AGENTS);
    writeFileSync(join(dir, "CLAUDE.md"), CLAUDE);
    writeFileSync(join(dir, "rules.md"), "No discounts.\n");
    suite(join(dir, "evals"));
    const heldout = sha256(readFileSync(join(dir, "evals", "heldout.yml")));
    writeFileSync(join(dir, "evals", "manifest.json"), JSON.stringify({ schema: "markscheme.evals/v1", runner: "fake", files: { "heldout.yml": heldout }, cases: HELD.map((id) => ({ id, current: 1 })), target: { kind: "repo", path: dir, instructionsSha256: sha256(`${AGENTS}\n\n${CLAUDE}`) }, ...manifest }));
    return dir;
  }
  const on = (dir: string, file = "AGENTS.md") => ["--target", join(dir, file), ...args(dir).slice(2)];

  it("runs with the repo, the one file replaced, and the other instructions kept", async () => {
    const dir = repo({ runner: "another" });
    const seen: string[] = [];
    const { fake, deps: d } = deps({
      replacement: "# Till\nAsk who they are first.\n",
      runner: (arm, _id, req) => {
        seen.push([arm, req.tools, existsSync(join(req.cwd, "rules.md")), existsSync(join(req.cwd, "evals", "heldout.yml")), readFileSync(join(req.cwd, "AGENTS.md"), "utf8").trim().split("\n")[1], readFileSync(join(req.cwd, "CLAUDE.md"), "utf8").trim()].join("|"));
        return arm === "candidate" ? "What is your member number?" : "Sure.";
      },
    });
    expect(await cmdImprove(on(dir), io(dir), d)).toBe(0);
    expect(new Set(seen)).toEqual(new Set(["current|read|true|false|Read rules.md.|Money is in pence.", "candidate|read|true|false|Ask who they are first.|Money is in pence."]));
    expect(runs(fake).every((r) => r.prompt.includes("Money is in pence."))).toBe(true);
  });

  it("reuses the rates only when the kind, path and instructions match", async () => {
    const same = repo();
    const a = deps();
    expect(await cmdImprove(on(same), io(same), a.deps)).toBe(1);
    expect(a.fake.requests).toHaveLength(0);
    // A path in the manifest may be relative to the suite's folder.
    const near = repo({ target: { kind: "repo", path: "..", instructionsSha256: sha256(`${AGENTS}\n\n${CLAUDE}`) } });
    const c = deps();
    expect(await cmdImprove(on(near), io(near), c.deps)).toBe(1);
    expect(c.fake.requests).toHaveLength(0);
    for (const target of [{ kind: "file", path: "x" }, { kind: "repo", path: "/nowhere" }]) {
      const dir = repo();
      const m = JSON.parse(readFileSync(join(dir, "evals", "manifest.json"), "utf8"));
      writeFileSync(join(dir, "evals", "manifest.json"), JSON.stringify({ ...m, target: { ...m.target, ...target, ...(target.kind === "file" ? { path: join(dir, "rules.md") } : {}) } }));
      const b = deps();
      await cmdImprove(on(dir), io(dir), b.deps);
      expect(runs(b.fake).length).toBeGreaterThan(0);
    }
  });

  it("gives a skill its folder when the cases were written with one, even an empty one", async () => {
    const dir = project();
    writeFileSync(join(dir, "evals", "manifest.json"), JSON.stringify({ schema: "markscheme.evals/v1", target: { kind: "skill", path: dir, instructionsSha256: sha256(SKILL) } }));
    const { fake, deps: d } = deps();
    await cmdImprove(args(dir), io(dir), d);
    expect(runs(fake).every((r) => r.tools === "read")).toBe(true);
  });
});

describe("2. a case that was not judged is not no worse", () => {
  const losing = (name: string) => {
    let n = 0;
    // One comparison on this case is lost: it fails, and fails again.
    return (prompt: string) => (prompt.includes(`the ${name} hire`) && ++n <= 2 ? { status: "error" as const, reason: "declined" } : undefined);
  };
  const compared = (name: string) => {
    const lost = losing(name);
    return (prompt: string) => lost(prompt) ?? fairJudge(prompt);
  };
  const three = ["--repeat", "4"];

  it("blocks a keep for a refuse case and names it at the top", async () => {
    const dir = project({ refuse: ["newt"] });
    expect(await cmdImprove(args(dir, ...three), io(dir), deps({ meets: (p) => (p.includes("the newt hire") && p.includes("member number?") ? { status: "error", reason: "declined" } : undefined) }).deps)).toBe(1);
    expect(reportOf(dir).verdict).toBe("not enough evidence");
    expect(reportOf(dir).reason).toMatch(/refuse.*not fully judged.*newt/);
    expect(md(dir).indexOf("not fully judged")).toBeLessThan(md(dir).indexOf("## Round 1"));
    expect(md(dir)).not.toContain("No held-out case got worse");
  });

  it("does not give the all-clear for an ordinary case either", async () => {
    const dir = project();
    await cmdImprove(args(dir, ...three), io(dir), deps({ judge: compared("newt") }).deps);
    expect(md(dir)).toMatch(/not fully judged \(1\)[\s\S]*newt/);
    expect(md(dir)).not.toContain("No held-out case got worse");
  });

  it("gives it when every case was judged", async () => {
    const dir = project();
    await cmdImprove(args(dir), io(dir), deps().deps);
    expect(md(dir)).toContain("No held-out case got worse");
  });
});

describe("3. wording is shown, not refused", () => {
  const held = (value: string, type = "contains") => [{ id: "h", input: "i", assert: [{ type: type as "contains", value }] }];

  it("lists amounts with their unit, codes and long phrases, as whole tokens", () => {
    expect(unseenShared("Charge £30, within 45 days.", held("£30"), [])).toEqual(["£30"]);
    expect(unseenShared("Returns are within 45 days.", held("45\\s*days", "regex"), [])).toEqual(["45 days"]);
    expect(unseenShared("Quote ORD-7731.", held("ORD-7731"), [])).toEqual(["ord-7731"]);
    expect(unseenShared("Always ask for the order number first.", held("Passes if it will ask for the order number first.", "llm-rubric"), [])).toEqual(["ask for the order number first"]);
  });

  it("is quiet about what was seen, single digits, and parts of words or numbers", () => {
    expect(unseenShared("The fee is £30.", held("£30"), ["our fee is £ 30 flat"])).toEqual([]);
    expect(unseenShared("The fee is £300.", held("£30"), [])).toEqual([]);
    expect(unseenShared("Step 3. Say the price.", held("3"), [])).toEqual([]);
    expect(unseenShared("Say what it costs.", held("cost"), [])).toEqual([]);
  });

  it("keeps the candidate, sends the critique as written, and lists the wording for the person", async () => {
    const dir = project({ value: "purple ticket 4471" });
    for (const f of ["dev.yml"]) writeFileSync(join(dir, "evals", f), yml("dev", ["drill", "canoe"], [], "member number"));
    const label = JSON.stringify({ schema: "markscheme.label/v1", id: "l1", input: "a labelled failure", output: "no", label: "fail", critique: "It should ask for 2 forms of ID and say Quote your purple-ticket.", ts: "2026-12-01T00:00:00Z" });
    writeFileSync(join(dir, "l.jsonl"), label);
    const { fake, deps: d } = deps({
      replacement: "# Shed\nAsk who they are first.\nMention purple ticket 4471.\n",
      runner: (arm) => (arm === "candidate" ? "Your member number and purple ticket 4471?" : "Sure."),
    });
    expect(await cmdImprove(args(dir, "--failures", join(dir, "l.jsonl")), io(dir), d)).toBe(0);
    const prompt = fake.requests.find((r) => has(r, "replacement"))!.prompt;
    expect(prompt).toContain("It should ask for 2 forms of ID and say Quote your purple-ticket.");
    expect(prompt).not.toContain("4471");
    expect(prompt).not.toContain("[withheld]");
    expect(reportOf(dir).rounds[0].unseen).toEqual(["4471"]);
    expect(md(dir).indexOf("4471")).toBeLessThan(md(dir).indexOf("## Round 1"));
  });
});

describe("4. a usage limit while judging loses nothing", () => {
  const limited = () => {
    let n = 0;
    return (prompt: string) => (++n > 3 ? { status: "skipped" as const, reason: "usage limit reached" } : fairJudge(prompt));
  };

  it("saves the answers, exits 4, and a resume does only the missing judging under the same look", async () => {
    const dir = project();
    const t = io(dir);
    expect(await cmdImprove(args(dir), t, deps({ judge: limited() }).deps)).toBe(4);
    expect(t.err()).toMatch(/usage limit[\s\S]*--resume/);
    expect(reportOf(dir)).toMatchObject({ complete: false });
    expect(existsSync(join(dir, "out", "pending.json"))).toBe(true);

    const again = deps();
    expect(await cmdImprove(args(dir, "--resume"), io(dir), again.deps)).toBe(0);
    expect(runs(again.fake)).toHaveLength(0);
    expect(again.fake.requests.filter((r) => has(r, "replacement"))).toHaveLength(0);
    expect(judged(again.fake)).toHaveLength(HELD.length - 3);
    expect(reportOf(dir)).toMatchObject({ verdict: "keep", complete: true });
    expect(reportOf(dir).rounds[0].heldout.look).toBe(1);
    expect(readFileSync(join(dir, "evals", "looks.jsonl"), "utf8").match(/"event":"look"/g)).toHaveLength(1);
    expect(existsSync(join(dir, "out", "pending.json"))).toBe(false);
    expect(await cmdImprove(["--apply", join(dir, "out")], io(dir), {})).toBe(0);
  });

  it("exits 4 again when the limit is still there, and refuses a changed target", async () => {
    const dir = project();
    await cmdImprove(args(dir), io(dir), deps({ judge: limited() }).deps);
    expect(await cmdImprove(args(dir, "--resume"), io(dir), deps({ judge: limited() }).deps)).toBe(4);
    writeFileSync(join(dir, "SKILL.md"), "other\n");
    await expect(cmdImprove(args(dir, "--resume"), io(dir), deps().deps)).rejects.toThrow(/changed/);
  });
});

describe("5. an earlier kept candidate survives until there is a new one", () => {
  async function kept(): Promise<string> {
    const dir = project();
    expect(await cmdImprove(args(dir), io(dir), deps().deps)).toBe(0);
    return dir;
  }
  const off = { status: "skipped" as const, reason: "signed out" };

  it.each([
    ["no model runs", { runner: () => off }, 3],
    ["there is no room to improve", { runner: () => "member number" }, 1],
    ["the proposer hits a limit", { replacement: () => off }, 4],
  ])("stays when %s", async (_name, script, code) => {
    const dir = await kept();
    const report = md(dir);
    expect(await cmdImprove(args(dir, "--force"), io(dir), deps(script).deps)).toBe(code);
    expect(readFileSync(join(dir, "out", "candidate.md"), "utf8")).toBe(GOOD);
    expect(md(dir)).toBe(report);
  });

  it("is replaced by the first new round, and a hand-edited one is kept aside", async () => {
    const dir = await kept();
    writeFileSync(join(dir, "out", "candidate.md"), "my own edit\n");
    await cmdImprove(args(dir, "--force"), io(dir), deps({ replacement: "# Shed\nBe nice.\n" }).deps);
    expect(readFileSync(join(dir, "out", "candidate.md"), "utf8")).toBe("# Shed\nBe nice.\n");
    const aside = readdirSync(join(dir, "out")).filter((f) => f.startsWith("candidate.md.bak-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(dir, "out", aside[0]!), "utf8")).toBe("my own edit\n");
    expect(readdirSync(join(dir, "out")).filter((f) => f.startsWith("candidate-round-1.md.bak-"))).toEqual([]);
  });
});

describe("6. smaller things", () => {
  it("estimates the --count needed from the weaknesses seen", () => {
    expect(countFor(7, 4, 30)).toBe(53);
    expect(countFor(7, 0, 30)).toBeUndefined();
  });

  it("ends a rejected report with a next step", async () => {
    const dir = project();
    await cmdImprove(args(dir), io(dir), deps({ replacement: "# Shed\nBe nice.\n" }).deps);
    expect(md(dir).trim().split("\n").at(-1)).toMatch(/^Next: /);
  });

  it("gives a disagreement the reason that matches the judge's verdict", async () => {
    const dir = project();
    let n = 0;
    // zebra: one try goes to the candidate, two to the current version.
    const judge = (prompt: string) => {
      const w = fairJudge(prompt);
      if (!prompt.includes("zebra")) return "tie";
      return ++n === 1 ? w : w === "A" ? "B" : "A";
    };
    await cmdImprove(args(dir, "--repeat", "3"), io(dir), deps({ judge }).deps);
    const line = md(dir).split("\n").find((l) => l.startsWith("- zebra:"))!;
    expect(line).toMatch(/judge says current\. current preferred/);
  });

  it("can be run again with --force after a run that died in a round", async () => {
    const dir = project();
    const dies = deps({ runner: (arm) => { if (arm === "candidate") throw new Error("killed"); return "Sure."; } });
    await expect(cmdImprove(args(dir), io(dir), dies.deps)).rejects.toThrow("killed");
    expect(await cmdImprove(args(dir, "--force"), io(dir), deps().deps)).toBe(0);
  });

  it("removes its temp folders on Ctrl-C", async () => {
    const root = mkdtempSync(join(tmpdir(), "imp-sig-"));
    const script = join(root, "s.mjs");
    const run = new URL("../src/write-evals/run.ts", import.meta.url).href;
    writeFileSync(script, `import { runInput } from ${JSON.stringify(run)};\nconst adapter = { id: "fake", run: () => new Promise(() => { console.log("in"); }) };\nsetInterval(() => {}, 1000);\nawait runInput({ instructions: "" }, "x", { adapter }, 1000);\n`);
    const child = spawn(process.execPath, [script], { env: { ...process.env, TMPDIR: root }, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((ok) => child.stdout.once("data", ok));
    const mine = () => readdirSync(root).filter((f) => f.startsWith("markscheme-"));
    expect(mine().length).toBeGreaterThan(0);
    child.kill("SIGINT");
    await new Promise((ok) => child.once("exit", ok));
    expect(mine()).toEqual([]);
  });

  it("guards front matter behind a BOM or CRLF", () => {
    for (const before of ["﻿---\nname: a\n---\nText.\n", "---\r\nname: a\r\n---\r\nText.\r\n"]) {
      expect(guardCandidate(before, "Text.\n", [], 1.5)).toContain("it drops the front matter");
      expect(guardCandidate(before, before + "More.\n", [], 1.5)).toEqual([]);
    }
  });

  it("scans change notes and case ids for personal data", async () => {
    const dir = project();
    await cmdImprove(args(dir), io(dir), deps({ changes: [{ change: "Handle jane.doe@gmail.com", reason: "she phoned" }] }).deps);
    expect(md(dir)).not.toContain("jane.doe");
    expect(readFileSync(join(dir, "out", "report.json"), "utf8")).not.toContain("jane.doe");
    const { cases } = await validateCases([{ id: "jane.doe@gmail.com", kind: "ordinary", input: "a question about hire", why: "w", good_answer_must: "answer", fails_by: "no", good_answer: "yes member", checks: [{ type: "contains", value: "member" }] }]);
    expect(cases.map((c) => c.id)).toEqual(["case-1"]);
  });
});
