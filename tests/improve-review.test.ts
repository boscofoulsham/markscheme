// One test per finding of the review of improve. Fake agents only.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeAdapter } from "../src/agents/index.ts";
import type { AgentRequest } from "../src/agents/types.ts";
import { judgePairs, thresholdFor } from "../src/improve/gate.ts";
import { cmdImprove } from "../src/improve/index.ts";
import { blindJudge } from "../src/improve/judge.ts";
import { unifiedDiff } from "../src/improve/patch.ts";
import { io } from "./bench-helpers.ts";

const HELD = ["zebra", "walrus", "yak", "heron", "otter", "badger", "lynx", "newt"];
const yml = (name: string, ids: string[]) =>
  `version: 2\nname: ${name}\nrun:\n  command: "exit 2"\ncases:\n${ids.map((id) => `  - id: ${id}\n    input: "private question about the ${id} hire"\n    assert:\n      - type: contains\n        value: "member number"`).join("\n")}\n`;
const SKILL = "# Shed\nAnswer members.\n";
const GOOD = "# Shed\nAnswer members.\nAsk who they are first.\n";

function suiteIn(dir: string): string {
  mkdirSync(join(dir, "evals"), { recursive: true });
  writeFileSync(join(dir, "evals", "dev.yml"), yml("dev", ["drill", "canoe"]));
  writeFileSync(join(dir, "evals", "heldout.yml"), yml("heldout", HELD));
  writeFileSync(join(dir, "evals", "sidecar.json"), JSON.stringify({ schema: "markscheme.evals-sidecar/v1", cases: Object.fromEntries(["drill", "canoe", ...HELD].map((i) => [i, { must: "Ask who they are", fails: "does not ask" }])) }));
  return dir;
}
function project(text = SKILL, prefix = "imp-rev-"): string {
  const dir = suiteIn(mkdtempSync(join(tmpdir(), prefix)));
  writeFileSync(join(dir, "SKILL.md"), text);
  return dir;
}
const has = (req: AgentRequest, key: string) => key in ((req.schema?.["properties"] ?? {}) as object);
const judged = (prompt: string) => {
  const a = prompt.slice(prompt.indexOf("<answer_a>"), prompt.indexOf("</answer_a>"));
  const b = prompt.slice(prompt.indexOf("<answer_b>"), prompt.indexOf("</answer_b>"));
  return { winner: a.includes("number") === b.includes("number") ? "tie" : a.includes("number") ? "A" : "B", reason: "r" };
};
const TIMEOUT = { status: "error" as const, reason: "timed out after 300 s", ms: 1 };
type Arm = "current" | "candidate";
/** `behave` sees each runner call with how many times this arm has been asked this case. */
function deps(behave: (arm: Arm, id: string, n: number) => string | typeof TIMEOUT, replacement = GOOD) {
  const count = new Map<string, number>();
  const fake = createFakeAdapter({
    answer: (req) => {
      if (has(req, "replacement")) return { replacement, changes: [{ change: "c", reason: "r" }] };
      if (has(req, "winner")) return judged(req.prompt);
      const arm: Arm = req.prompt.includes("who they are first") ? "candidate" : "current";
      const id = /the (\w+) hire/.exec(req.prompt)![1]!;
      const n = (count.get(arm + id) ?? 0) + 1;
      count.set(arm + id, n);
      return behave(arm, id, n);
    },
  });
  return { fake, deps: { getAdapter: () => fake } };
}
const better = (arm: Arm) => (arm === "candidate" ? "What is your member number?" : "Sure.");
const args = (dir: string, ...more: string[]) => ["--target", join(dir, "SKILL.md"), "--suite", join(dir, "evals"), "--proposer", "fake", "--repeat", "1", "--rounds", "1", "--out", join(dir, "out"), ...more];
const reportOf = (dir: string) => JSON.parse(readFileSync(join(dir, "out", "report.json"), "utf8"));

describe("H1 lost tries", () => {
  it("counts a candidate's lost try as failed", async () => {
    const dir = project();
    // Right on tries 1 and 2 of 3 now; the candidate times out on those, retries included, and is right on the last.
    const { deps: d } = deps((arm, id, n) => {
      if (!HELD.includes(id)) return better(arm);
      if (arm === "current") return n < 3 ? "Your member number?" : "Sure.";
      return n < 5 ? TIMEOUT : "What is your member number?";
    });
    expect(await cmdImprove(args(dir, "--repeat", "3"), io(dir), d)).toBe(1);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(SKILL);
    expect(reportOf(dir).rounds[0].lost).toMatchObject({ candidate: { heldout: 16 }, current: { heldout: 0 } });
    expect(readFileSync(join(dir, "out", "report.md"), "utf8")).toMatch(/Lost tries.*current.*0 held-out.*candidate.*16 held-out/);
  });

  it("retries a lost try once", async () => {
    const dir = project();
    // Each version loses one held-out try of each case: the current one first answers once to show what it fails.
    const { deps: d } = deps((arm, _id, n) => (n === (arm === "candidate" ? 1 : 2) ? TIMEOUT : better(arm)));
    expect(await cmdImprove(args(dir), io(dir), d)).toBe(0);
    expect(reportOf(dir).rounds[0].lost).toMatchObject({ candidate: { heldout: 0 }, current: { heldout: 0 } });
  });

  it("does not keep a candidate that has to be asked twice far more often than the current version", async () => {
    const dir = project();
    const { deps: d } = deps((arm, _id, n) => (arm === "candidate" && n === 1 ? TIMEOUT : better(arm)));
    expect(await cmdImprove(args(dir), io(dir), d)).toBe(1);
    expect(reportOf(dir)).toMatchObject({ verdict: "not enough evidence" });
    expect(reportOf(dir).reason).toMatch(/lost on the first try/);
    expect(reportOf(dir).rounds[0].lost).toMatchObject({ candidate: { heldout: 0, retried: 8 }, current: { retried: 0 } });
  });

  it("gives no verdict when the current version loses held-out tries", async () => {
    const dir = project();
    const { fake, deps: d } = deps((arm, id) => (arm === "current" && id === "yak" ? TIMEOUT : better(arm)));
    expect(await cmdImprove(args(dir), io(dir), d)).toBe(1);
    expect(reportOf(dir)).toMatchObject({ verdict: "not enough evidence" });
    expect(reportOf(dir).reason).toMatch(/no verdict.*current version lost 1/);
    expect(fake.requests.filter((r) => has(r, "winner"))).toHaveLength(0);
  });

  it("never counts a lost comparison for the candidate, and gives no verdict when too many are lost", async () => {
    const cases = HELD.map((id) => ({ id, input: id, must: "m", current: ["no", "no"], candidate: ["number", "number"] }));
    const judge = (lose: (call: number) => boolean) => {
      let calls = 0;
      return { adapter: createFakeAdapter({ answer: (req) => (lose(++calls) ? TIMEOUT : judged(req.prompt)) }) };
    };
    // Every third call fails, retry included: well over the share that may be lost.
    expect(await blindJudge(cases, [judge((n) => n % 3 !== 0)], 1, 1000)).toMatchObject({ status: "skipped", reason: expect.stringMatching(/lost/) });
    // One comparison lost twice: that case cannot count for the candidate.
    let seen = "";
    const one = { adapter: createFakeAdapter({ answer: (req) => (req.prompt.includes("<request>\nyak\n") && (seen ||= req.prompt) === req.prompt ? TIMEOUT : judged(req.prompt)) }) };
    expect(await blindJudge(cases, [one], 1, 1000)).toMatchObject({ status: "ok", wins: 7, losses: 0, lost: 1 });
  });

  it("counts a candidate that gave no answer against it", async () => {
    const cases = HELD.map((id) => ({ id, input: id, must: "m", current: ["no"], candidate: [undefined] }));
    expect(await blindJudge(cases, [{ adapter: createFakeAdapter({ answer: "" }) }], 1, 1000)).toMatchObject({ status: "ok", wins: 0, losses: 8 });
  });
});

describe("H3 files in --out", () => {
  it("refuses before spending when a file of that name is not its own", async () => {
    const dir = project();
    writeFileSync(join(dir, "report.md"), "MY QUARTERLY REPORT\n");
    for (const force of [[], ["--force"]]) {
      const { fake, deps: d } = deps(better);
      await expect(cmdImprove(args(dir, "--out", dir, ...force), io(dir), d)).rejects.toThrow(/report\.md/);
      expect(fake.requests).toHaveLength(0);
    }
    expect(readFileSync(join(dir, "report.md"), "utf8")).toBe("MY QUARTERLY REPORT\n");
  });

  it("replaces its own earlier report only with --force", async () => {
    const dir = project();
    await cmdImprove(args(dir), io(dir), deps(better).deps);
    await expect(cmdImprove(args(dir), io(dir), deps(better).deps)).rejects.toThrow(/--force/);
    await cmdImprove(args(dir, "--force"), io(dir), deps(better).deps);
    expect(readdirSync(join(dir, "out")).sort()).toEqual(["candidate-round-1.md", "candidate.md", "candidate.patch", "report.json", "report.md"]);
  });
});

describe("M1 a symlinked target", () => {
  it("writes the real file, keeps the link and the mode", async () => {
    const dir = project();
    writeFileSync(join(dir, "AGENTS.md"), SKILL);
    chmodSync(join(dir, "AGENTS.md"), 0o640);
    symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
    expect(await cmdImprove(args(dir, "--target", join(dir, "CLAUDE.md")), io(dir), deps(better).deps)).toBe(0);
    expect(await cmdImprove(["--apply", "out"], io(dir), {})).toBe(0);
    expect(lstatSync(join(dir, "CLAUDE.md")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe(GOOD);
    expect(statSync(join(dir, "AGENTS.md")).mode & 0o777).toBe(0o640);
  });
});

describe("M2 nothing ran", () => {
  it("stops with the reason and exit 3 when every run errors", async () => {
    const dir = project();
    const t = io(dir);
    expect(await cmdImprove(args(dir), t, deps(() => ({ status: "error", reason: "model not found", ms: 1 })).deps)).toBe(3);
    expect(t.err()).toMatch(/model not found/);
    expect(t.out()).not.toMatch(/no failure to learn from/);
  });
});

describe("M4 a skill with other files", () => {
  it("lets the runner read them, without the suite", async () => {
    const dir = project();
    mkdirSync(join(dir, "references"));
    writeFileSync(join(dir, "references", "policy.md"), "p");
    const seen: boolean[] = [];
    const { deps: d, fake } = deps(better);
    const run = fake.run.bind(fake);
    fake.run = async (req) => {
      if (!req.schema) seen.push(req.tools === "read" && existsSync(join(req.cwd, "references", "policy.md")) && !existsSync(join(req.cwd, "evals")));
      return run(req);
    };
    expect(await cmdImprove(args(dir), io(dir), d)).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
  });
});

describe("M5 and the looks", () => {
  it("claims no smallest difference", async () => {
    const dir = project();
    await cmdImprove(args(dir), io(dir), deps(better).deps);
    const md = readFileSync(join(dir, "out", "report.md"), "utf8");
    expect(md).not.toMatch(/smallest difference/);
    expect(md).toMatch(/at least 7 cases/);
  });

  it("spends alpha as 1 / (k (k + 1)), so that all looks together stay under alpha", () => {
    expect([1, 2, 3].map((k) => thresholdFor(0.05, k))).toEqual([0.025, 0.05 / 6, 0.05 / 12]);
    const six = Array.from({ length: 6 }, (_, i) => ({ id: `${i}`, current: 0, candidate: 1 }));
    expect(judgePairs(six, 0.05, 1).verdict).toBe("not enough evidence");
  });
});

describe("M6 the patch", () => {
  const apply = (before: string, after: string) => {
    const dir = mkdtempSync(join(tmpdir(), "patch nl-"));
    writeFileSync(join(dir, "my skill.md"), before);
    writeFileSync(join(dir, "p"), unifiedDiff("my skill.md", before, after));
    execFileSync("git", ["apply", "p"], { cwd: dir });
    expect(readFileSync(join(dir, "my skill.md"), "utf8")).toBe(after);
  };
  it("applies with or without a final newline on either side", () => {
    apply("a\nb", "a\nb\nc\n");
    apply("a\nb", "a\nc");
    apply("a\nb\n", "a\nb");
    apply("a\nb\nc", "z\nb\nc");
  });

  it("prints a command that survives a path with spaces", async () => {
    const dir = project("# Shed\nAnswer members.", "imp rev ");
    const t = io(dir);
    await cmdImprove(args(dir), t, deps(better).deps);
    expect(t.out()).toContain(`markscheme improve --apply '${join(dir, "out")}'`);
    execFileSync("git", ["apply", join("out", "candidate.patch")], { cwd: dir });
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(GOOD);
  });
});
