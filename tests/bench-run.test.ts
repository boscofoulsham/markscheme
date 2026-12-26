import { existsSync, readdirSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cmdBench } from "../src/bench/index.ts";
import { parseBench } from "../src/bench/schema.ts";
import { planAttempts } from "../src/bench/run.ts";
import { caseIdOf, fakes, io, project } from "./bench-helpers.ts";

const TWO = `arms:
  - id: a
    adapter: claude
    model: big
  - id: b
    adapter: codex
    model: other
    effort: high
`;

const readBench = (dir: string) => parseBench(readFileSync(join(dir, "out", "bench.json"), "utf8"));
const args = (p: { suite: string; arms: string }, ...more: string[]) => ["--suite", p.suite, "--arms", p.arms, "--out", "out", ...more];

describe("plan", () => {
  it("interleaves arms case by case and depends on the seed", () => {
    const plan = planAttempts(["a", "b", "c"], ["x", "y", "z"], 2, 1);
    expect(plan).toHaveLength(18);
    for (let i = 0; i < plan.length; i += 3) {
      const block = plan.slice(i, i + 3);
      expect(new Set(block.map((t) => t.caseId)).size).toBe(1);
      expect(block.map((t) => t.armId).sort()).toEqual(["a", "b", "c"]);
    }
    expect(planAttempts(["a", "b", "c"], ["x", "y", "z"], 2, 1)).toEqual(plan);
    expect(planAttempts(["a", "b", "c"], ["x", "y", "z"], 2, 2)).not.toEqual(plan);
  });
});

describe("bench", () => {
  it("scores with the suite's checks and writes bench.json and bench.md", async () => {
    const p = project(TWO);
    const f = fakes({
      claude: { lab: "anthropic" },
      codex: { lab: "openai", answer: (req) => (caseIdOf(req).startsWith("sort") ? { text: "wrong", ms: 300 } : { ms: 300 }) },
    });
    const t = io(p.dir);
    expect(await cmdBench(args(p, "--repeat", "2"), t, f)).toBe(0);
    const bench = readBench(p.dir);
    const [a, b] = bench.arms;
    expect(a!.status).toBe("complete");
    expect(a!.completed).toBe(16);
    expect(a!.quality!.mean).toBe(1);
    expect(b!.quality!.mean).toBe(0.5);
    expect(b!.kinds["sort"]!.quality!.mean).toBe(0);
    expect(a!.ms!.mean).toBe(100);
    expect(a!.tokens!.input.mean).toBe(10);
    expect(a!.tokens!.cachedInput.mean).toBe(3);
    const q = bench.comparisons.find((c) => c.scope === "all" && c.metric === "quality")!;
    expect(q.n).toBe(8);
    expect(q.p).toBeCloseTo(0.125);
    expect(q.verdict).toBe("no clear difference");
    expect(bench.comparisons.find((c) => c.scope === "all" && c.metric === "ms")!.verdict).toBe("a better");
    expect(bench.comparisons.find((c) => c.scope === "all" && c.metric === "tokens")!.verdict).toBe("not comparable");
    const md = readFileSync(join(p.dir, "out", "bench.md"), "utf8");
    expect(md).toContain("not comparable between labs");
    expect(md).toContain("no clear difference");
    expect(md).not.toContain("\u2014");
  });

  it("marks an arm that is not signed in as skipped, never scored or compared", async () => {
    const p = project(TWO);
    const f = fakes({ claude: {}, codex: { signIn: { state: "not_signed_in", reason: "no login found" } } });
    expect(await cmdBench(args(p), io(p.dir), f)).toBe(0);
    const bench = readBench(p.dir);
    expect(bench.arms[1]).toMatchObject({ status: "skipped", reason: "no login found", quality: null, ms: null, tokens: null });
    expect(bench.comparisons).toEqual([]);
    expect(f.calls.every((c) => c.adapter === "claude")).toBe(true);
  });

  it("marks an arm that hits a limit as incomplete, compares shared cases only, and resumes", async () => {
    const p = project(TWO);
    const first = fakes({ claude: {}, codex: { answer: (_r, n) => (n > 3 ? { status: "skipped", reason: "usage limit reached" } : {}) } });
    expect(await cmdBench(args(p, "--concurrency", "1"), io(p.dir), first)).toBe(0);
    let bench = readBench(p.dir);
    expect(bench.arms[1]).toMatchObject({ status: "incomplete", completed: 3, reason: "usage limit reached" });
    expect(bench.comparisons.find((c) => c.metric === "quality")!.n).toBe(3);
    expect(first.calls.filter((c) => c.adapter === "codex")).toHaveLength(4);
    expect(readdirSync(join(p.dir, "out", "attempts")).length).toBeGreaterThanOrEqual(11);

    const second = fakes({ claude: {}, codex: {} });
    expect(await cmdBench(args(p), io(p.dir), second)).toBe(0);
    expect(second.calls.map((c) => c.adapter)).toEqual(["codex", "codex", "codex", "codex", "codex"]);
    bench = readBench(p.dir);
    expect(bench.arms[1]!.status).toBe("complete");
  });

  it("reruns an arm whose configuration changed", async () => {
    const p = project(TWO);
    await cmdBench(args(p), io(p.dir), fakes({ claude: {}, codex: {} }));
    writeFileSync(p.arms, TWO.replace("effort: high", "effort: low"));
    const again = fakes({ claude: {}, codex: {} });
    await cmdBench(args(p), io(p.dir), again);
    expect(again.calls).toHaveLength(8);
    expect(again.calls[0]!.req.effort).toBe("low");
  });

  it("puts the skill text in the prompt and runs each attempt in a fresh copy of the workspace", async () => {
    const p = project(`arms:\n  - id: s\n    adapter: claude\n    skill: skill\n`, { n: 1, kinds: ["sort"] });
    mkdirSync(join(p.dir, "ws"));
    writeFileSync(join(p.dir, "ws", "data.txt"), "invented");
    writeFileSync(p.suite, readFileSync(p.suite, "utf8").replace("    assert:", "    vars:\n      workspace: ws\n    assert:"));
    const seen: string[] = [];
    const f = fakes({
      claude: {
        answer: (req) => {
          seen.push(req.cwd);
          expect(existsSync(join(req.cwd, "data.txt"))).toBe(true);
          expect(existsSync(join(req.cwd, "left.txt"))).toBe(false);
          writeFileSync(join(req.cwd, "left.txt"), "x");
          return {};
        },
      },
    });
    await cmdBench(args(p, "--repeat", "2"), io(p.dir), f);
    expect(f.calls[0]!.req.prompt).toContain("Always answer briefly.");
    expect(f.calls[0]!.req.tools).toBe("write");
    expect(new Set(seen).size).toBe(2);
    expect(seen.some((d) => d === join(p.dir, "ws") || existsSync(d))).toBe(false);
    expect(readBench(p.dir).arms[0]!.skill!.path).toBe("skill");
  });

  it("counts an adapter error as a failed attempt and never ranks an arm that only errored", async () => {
    const p = project(TWO);
    const f = fakes({ claude: {}, codex: { answer: () => ({ status: "error", reason: "timed out", ms: 5 }) } });
    expect(await cmdBench(args(p), io(p.dir), f)).toBe(0);
    const bench = readBench(p.dir);
    expect(bench.arms[1]).toMatchObject({ status: "failed", errors: 8 });
    expect(bench.comparisons).toEqual([]);
  });

  it("exits 1 when nothing could be measured, and refuses bad input", async () => {
    const p = project(TWO);
    const off = { signIn: { state: "not_installed" as const, reason: "none" } };
    expect(await cmdBench(args(p), io(p.dir), fakes({ claude: off, codex: off }))).toBe(1);
    await expect(cmdBench(["--suite", p.suite], io(p.dir), fakes({}))).rejects.toThrow(/--arms/);
    writeFileSync(p.arms, "arms:\n  - id: a\n    adapter: nope\n");
    await expect(cmdBench(args(p), io(p.dir), fakes({}))).rejects.toThrow(/adapter/);
  });
});
