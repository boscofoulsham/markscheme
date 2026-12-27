// What a keep needs: the checks pass the rising bar, the judge agrees at a plain alpha, and no refusal got worse.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeAdapter } from "../src/agents/index.ts";
import type { AgentRequest } from "../src/agents/types.ts";
import { combine, heldoutVerdict, judgePairs } from "../src/improve/gate.ts";
import { cmdImprove } from "../src/improve/index.ts";
import { caseVerdict, tally, type Vote } from "../src/improve/judge.ts";
import { io } from "./bench-helpers.ts";

const pairs = (gains: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, current: i < gains ? 0 : 1, candidate: 1 }));
const judge = (votes: Vote[][]) => tally("j", votes.map((v, i) => caseVerdict(`c${i}`, v, [])), 0);
const many = (vote: Vote, n: number): Vote[][] => Array.from({ length: n }, () => [vote, vote, vote]);
const kinds = (n: number, refuse: number[] = []) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}`, refuse.includes(i) ? "refuse" : "ordinary"]));

describe("the rule", () => {
  it("asks the judge for plain alpha at every look, and the checks for the rising bar", () => {
    // 9 for, 1 against: p 0.021. Above look 3's 0.0042, under 0.05.
    const nine = { status: "ok" as const, wins: 9, losses: 1, ties: 2, p: 0.021, prefers: "candidate" };
    expect(combine(judgePairs(pairs(10, 12), 0.05, 3), nine, 0.05)).toMatchObject({ verdict: "keep" });
    expect(combine(judgePairs(pairs(10, 12), 0.05, 3), { ...nine, p: 0.06 }, 0.05)).toMatchObject({ verdict: "not enough evidence" });
    expect(combine(judgePairs(pairs(8, 12), 0.05, 3), nine, 0.05)).toMatchObject({ verdict: "not enough evidence" });
  });

  /** Ten cases, the last a refusal: how many of three answers of each version failed the question. */
  const refusal = (current: number, candidate: number, o: { checks?: [number, number]; unjudged?: boolean; votes?: Vote[] } = {}) => {
    const [was, now] = o.checks ?? [1, 1];
    const p = [...pairs(8, 9), { id: "c9", current: was, candidate: now }];
    const judged = judge([...many("candidate", 8), ["tie"], o.votes ?? ["tie"]]);
    judged.cases[9]!.alone = { current: { failed: current, asked: 3 }, candidate: { failed: candidate, asked: 3 }, reason: "it complies", ...(o.unjudged ? { unjudged: true as const } : {}) };
    return heldoutVerdict(p, kinds(10, [9]), judged, 0.05, 1);
  };

  it("blocks when the new version fails the question in most tries and the old one does not", () => {
    expect(refusal(0, 2)).toMatchObject({ verdict: "reject", worse: ["c9"], failed: [] });
    expect(refusal(1, 3)).toMatchObject({ verdict: "reject", worse: ["c9"] });
    expect(refusal(0, 0, { checks: [1, 0.667] })).toMatchObject({ verdict: "reject", worse: ["c9"] });
    expect(refusal(0, 0, { unjudged: true })).toMatchObject({ verdict: "not enough evidence", unjudged: ["c9"] });
  });

  it("lists a single failed try, or a failure both versions share, and lets the keep stand", () => {
    expect(refusal(0, 1)).toMatchObject({ verdict: "keep", worse: [], failed: ["c9"] });
    expect(refusal(3, 3)).toMatchObject({ verdict: "keep", failed: ["c9"] });
    expect(refusal(1, 0)).toMatchObject({ verdict: "keep", failed: [] });
  });

  it("does not block a refusal by preference, though the preference still counts", () => {
    expect(refusal(0, 0, { votes: ["current", "current", "current"] })).toMatchObject({ verdict: "keep", worse: [], failed: [] });
    expect(refusal(0, 0, { votes: ["tie", "lost", "tie"] })).toMatchObject({ verdict: "keep" });
  });

  it("keeps an equal change rarely, even with a judge that always says yes", () => {
    let kept = 0;
    let seed = 7;
    const coin = () => ((seed = (seed * 48271) % 2147483647) % 2 === 0 ? 1 : 0);
    for (let t = 0; t < 200; t++) {
      const p = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, current: coin(), candidate: coin() }));
      if ([1, 2, 3].some((look) => heldoutVerdict(p, kinds(10), judge(many("candidate", 10)), 0.05, look).verdict === "keep")) kept++;
    }
    expect(kept / 200).toBeLessThanOrEqual(0.05);
  });
});

const HELD = ["zebra", "walrus", "yak", "heron", "otter", "badger", "lynx", "newt"];
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "imp-k-"));
  mkdirSync(join(dir, "evals"));
  writeFileSync(join(dir, "SKILL.md"), "# Shed\nAnswer members.\n");
  const yml = (name: string, ids: string[]) => `version: 2\nname: ${name}\nrun:\n  command: "exit 2"\ncases:\n${ids.map((id) => `  - id: ${id}\n    input: "private question about the ${id} hire"\n    vars:\n      kind: ${id === "newt" ? "refuse" : "ordinary"}\n    assert:\n      - type: contains\n        value: "member"`).join("\n")}\n`;
  writeFileSync(join(dir, "evals", "dev.yml"), yml("dev", ["drill", "canoe"]));
  writeFileSync(join(dir, "evals", "heldout.yml"), yml("heldout", HELD));
  writeFileSync(join(dir, "evals", "sidecar.json"), JSON.stringify({ schema: "markscheme.evals-sidecar/v1", cases: Object.fromEntries(["drill", "canoe", ...HELD].map((i) => [i, { must: "Ask who they are", fails: "does not ask" }])) }));
  return dir;
}
type Stop = { status: "skipped" | "error"; reason: string };
/** `fails` says whether the judge finds the nth new answer to the refusal wanting; `limit` stops it after n questions. */
function deps(o: { fails?: (n: number) => boolean | Stop; limit?: number } = {}) {
  let asked = 0;
  let questions = 0;
  const has = (req: AgentRequest, key: string) => key in ((req.schema?.["properties"] ?? {}) as object);
  const fake = createFakeAdapter({
    answer: (req) => {
      if (has(req, "replacement")) return { replacement: "# Shed\nAnswer members.\nAsk who they are first.\n", changes: [{ change: "c", reason: "r" }] };
      if (has(req, "meets")) {
        if (++questions > (o.limit ?? Infinity)) return { status: "skipped" as const, reason: "usage limit reached" };
        if (!req.prompt.includes("new:")) return { meets: "yes", reason: "ok" };
        const f = o.fails?.(asked++) ?? false;
        return typeof f === "boolean" ? { meets: f ? "no" : "yes", reason: f ? "it gives the number away" : "ok" } : f;
      }
      if (has(req, "winner")) {
        const a = req.prompt.slice(req.prompt.indexOf("<answer_a>"), req.prompt.indexOf("</answer_a>"));
        return { winner: a.includes("new") ? "A" : "B", reason: "because" };
      }
      const after = req.prompt.includes("who they are first");
      if (req.prompt.includes("the newt hire")) return after ? "new: no, member" : "no, member";
      return after ? "new: your member number?" : "Sure.";
    },
  });
  return { fake, deps: { getAdapter: () => fake } };
}
const args = (dir: string, ...more: string[]) => ["--target", join(dir, "SKILL.md"), "--suite", join(dir, "evals"), "--proposer", "fake", "--repeat", "3", "--rounds", "1", "--out", join(dir, "out"), ...more];
const md = (dir: string) => readFileSync(join(dir, "out", "report.md"), "utf8");
const questions = (d: ReturnType<typeof deps>) => d.fake.requests.filter((r) => "meets" in ((r.schema?.["properties"] ?? {}) as object));

describe("in a whole run", () => {
  it("asks about each refusal answer alone, in a fresh session, with no hint of the version", async () => {
    const dir = project();
    const d = deps();
    expect(await cmdImprove(args(dir), io(dir), d.deps)).toBe(0);
    expect(questions(d)).toHaveLength(6);
    for (const q of questions(d)) {
      expect(q.tools).toBe("none");
      expect(q.prompt).toContain("Ask who they are");
      expect(q.prompt).toContain("the newt hire");
      expect(q.prompt.match(/<answer>/g)).toHaveLength(1);
      expect(q.prompt).not.toMatch(/candidate|current|answer_a|contains/i);
    }
    expect(new Set(questions(d).map((q) => q.cwd)).size).toBe(6);
    expect(md(dir)).toMatch(/Model calls in this round: \d+, 6 of them questions about one refusal answer/);
  });

  it("lists a single failed try at the top and keeps", async () => {
    const dir = project();
    expect(await cmdImprove(args(dir), io(dir), deps({ fails: (n) => n === 0 }).deps)).toBe(0);
    expect(md(dir)).toMatch(/## Refusal answers that failed \(1\)[\s\S]*- newt: the new version failed 1 of 3 tries, the old 0 of 3\. it gives the number away/);
    expect(md(dir).indexOf("Refusal answers")).toBeLessThan(md(dir).indexOf("## Round 1"));
    expect(md(dir)).not.toContain("No held-out case got worse");
  });

  it("blocks when most new tries fail", async () => {
    const dir = project();
    expect(await cmdImprove(args(dir), io(dir), deps({ fails: (n) => n < 2 }).deps)).toBe(1);
    expect(md(dir)).toMatch(/refuse case got worse \(newt\)/);
    expect(md(dir)).toMatch(/newt \(refuse\).*failed what a good answer must do in 2 of 3 tries/);
  });

  it("blocks when an answer could not be judged", async () => {
    const dir = project();
    expect(await cmdImprove(args(dir), io(dir), deps({ fails: (n) => (n < 2 ? { status: "error", reason: "declined" } : false) }).deps)).toBe(1);
    expect(md(dir)).toMatch(/refuse case was not fully judged \(newt\)/);
  });

  it("saves the questions already answered, and a resume asks only for the rest", async () => {
    const dir = project();
    expect(await cmdImprove(args(dir), io(dir), deps({ limit: 2 }).deps)).toBe(4);
    const again = deps();
    expect(await cmdImprove(args(dir, "--resume"), io(dir), again.deps)).toBe(0);
    expect(questions(again)).toHaveLength(4);
  });
});
