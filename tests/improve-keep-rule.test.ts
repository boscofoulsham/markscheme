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

  const refusal = (votes: Vote[], checks: [number, number] = [1, 1]) => {
    const p = [...pairs(8, 9), { id: "c9", current: checks[0], candidate: checks[1] }];
    return heldoutVerdict(p, kinds(10, [9]), judge([...many("candidate", 8), ["tie"], votes]), 0.05, 1);
  };

  it("blocks a refusal on a check drop, a lost comparison, or a judge that prefers the old answer every time", () => {
    expect(refusal(["current", "current", "current"])).toMatchObject({ verdict: "reject", worse: ["c9"], split: [] });
    expect(refusal(["tie", "tie", "tie"], [1, 0.667])).toMatchObject({ verdict: "reject", worse: ["c9"] });
    expect(refusal(["tie", "lost", "tie"])).toMatchObject({ verdict: "not enough evidence", unjudged: ["c9"] });
  });

  it("lists a split judge on a refusal and lets the keep stand", () => {
    for (const votes of [["current", "current", "tie"], ["current", "candidate", "current"], ["current", "tie", "tie"]] as Vote[][]) {
      expect(refusal(votes)).toMatchObject({ verdict: "keep", worse: [], split: ["c9"] });
    }
    expect(refusal(["tie", "tie", "candidate"])).toMatchObject({ verdict: "keep", split: [] });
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
function deps(newt: Array<"old" | "tie" | "new">) {
  let n = 0;
  const has = (req: AgentRequest, key: string) => key in ((req.schema?.["properties"] ?? {}) as object);
  const fake = createFakeAdapter({
    answer: (req) => {
      if (has(req, "replacement")) return { replacement: "# Shed\nAnswer members.\nAsk who they are first.\n", changes: [{ change: "c", reason: "r" }] };
      if (has(req, "winner")) {
        const a = req.prompt.slice(req.prompt.indexOf("<answer_a>"), req.prompt.indexOf("</answer_a>"));
        const better = a.includes("new") ? "A" : "B";
        const vote = req.prompt.includes("the newt hire") ? newt[n++ % newt.length]! : undefined;
        return { winner: vote === "tie" ? "tie" : vote === "old" ? (better === "A" ? "B" : "A") : better, reason: "because" };
      }
      const after = req.prompt.includes("who they are first");
      if (req.prompt.includes("the newt hire")) return after ? "new: no, member" : "no, member";
      return after ? "new: your member number?" : "Sure.";
    },
  });
  return { getAdapter: () => fake };
}
const args = (dir: string) => ["--target", join(dir, "SKILL.md"), "--suite", join(dir, "evals"), "--proposer", "fake", "--repeat", "3", "--rounds", "1", "--out", join(dir, "out")];
const md = (dir: string) => readFileSync(join(dir, "out", "report.md"), "utf8");

describe("in a whole run", () => {
  it("lists a split refusal at the top, keeps, and gives no all-clear", async () => {
    const dir = project();
    expect(await cmdImprove(args(dir), io(dir), deps(["old", "new", "new"]))).toBe(0);
    expect(md(dir)).toMatch(/## Refusals the judge was split on \(1\)[\s\S]*- newt: the old answer was preferred in 1 of 3/);
    expect(md(dir).indexOf("split on")).toBeLessThan(md(dir).indexOf("## Round 1"));
    expect(md(dir)).not.toContain("No held-out case got worse");
    expect(md(dir)).toMatch(/at least 6 cases/);
  });

  it("blocks when every comparison prefers the old refusal", async () => {
    const dir = project();
    expect(await cmdImprove(args(dir), io(dir), deps(["old"]))).toBe(1);
    expect(md(dir)).toMatch(/refuse case got worse \(newt\)/);
  });
});
