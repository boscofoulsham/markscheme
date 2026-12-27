import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chooseArm } from "../src/bench/choose.ts";
import { cmdBench, cmdChoose } from "../src/bench/index.ts";
import type { Bench, BenchArm } from "../src/bench/schema.ts";
import { fakes, io, project } from "./bench-helpers.ts";

function arm(id: string, quality: number[], ms: number, extra: Partial<BenchArm> = {}): BenchArm {
  return {
    id,
    adapter: "claude",
    lab: "anthropic",
    model: `model-${id}`,
    effort: null,
    skill: null,
    tokenWeight: null,
    status: "complete",
    reason: null,
    provenLive: false,
    modelsReported: [],
    planned: quality.length,
    completed: quality.length,
    errors: 0,
    timeouts: 0,
    errorReasons: [],
    unjudged: 0,
    outside: 0,
    notes: [],
    quality: null,
    passRate: null,
    ms: null,
    tokens: null,
    kinds: { sort: { n: quality.length, quality: null, ms: null, tokens: null, problems: [], rerun: 0 } },
    cases: quality.map((q, i) => ({ caseId: `c${i}`, kind: "sort", attempts: 1, errors: 0, timeouts: 0, unjudged: 0, quality: q, passRate: q === 1 ? 1 : 0, ms: ms + i, inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 })),
    ...extra,
  };
}

const bench = (...arms: BenchArm[]): Bench => ({
  schema: "markscheme.bench/v1",
  createdAt: "2026-12-26T00:00:00.000Z",
  suite: "invented",
  seed: 1,
  repeat: 1,
  judge: null,
  cases: [],
  arms,
  comparisons: [],
});

const withProblem = (a: BenchArm, problem: string): BenchArm => ({ ...a, kinds: { sort: { ...a.kinds["sort"]!, problems: [problem] } } });
const ones = (n: number) => new Array<number>(n).fill(1);
const zeros = (n: number) => new Array<number>(n).fill(0);

describe("choose", () => {
  it("picks the clearly better arm", () => {
    const c = chooseArm(bench(arm("good", ones(8), 900), arm("bad", zeros(8), 100)), { kind: "sort", minQuality: 0 });
    expect(c).toMatchObject({ adapter: "claude", model: "model-good", confidence: "clear", confidenceQuality: "clear", confidenceCost: null });
  });

  it("calls a tie and takes the faster arm", () => {
    const c = chooseArm(bench(arm("slow", ones(8), 900), arm("fast", ones(8), 100)), { kind: "sort" });
    expect(c).toMatchObject({ model: "model-fast", confidence: "weak" });
    expect(c.reason).toMatch(/tie/);
    expect(c.alternatives.map((a) => a.arm)).toEqual(["slow"]);
  });

  it("uses a declared token weight as the cost when every tied arm has one", () => {
    const c = chooseArm(bench(arm("dear", ones(8), 100, { tokenWeight: 5 }), arm("cheap", ones(8), 900, { tokenWeight: 1 })), { kind: "sort" });
    expect(c.model).toBe("model-cheap");
  });

  it("does not compare token counts between labs", () => {
    const other = arm("o", ones(8), 900, { adapter: "codex", lab: "openai" });
    other.cases.forEach((x) => (x.inputTokens = 1));
    const c = chooseArm(bench(other, arm("c", ones(8), 100)), { kind: "sort", prefer: "tokens" });
    expect(c.model).toBe("model-c");
    expect(c.reason).toMatch(/not comparable between labs/);
  });

  it("filters by available adapters and excluded lab", () => {
    const b = bench(arm("c", ones(8), 100), arm("o", ones(8), 900, { adapter: "codex", lab: "openai" }));
    expect(chooseArm(b, { kind: "sort", available: ["codex"] }).adapter).toBe("codex");
    expect(chooseArm(b, { kind: "sort", notLab: "anthropic" }).adapter).toBe("codex");
  });

  it("says none when the evidence is too little", () => {
    const none = (b: Bench, opts = {}) => chooseArm(b, { kind: "sort", ...opts });
    expect(none(bench(arm("a", ones(2), 1), arm("b", ones(2), 2)))).toMatchObject({ confidence: "none", confidenceQuality: "none", confidenceCost: null, adapter: null, model: null });
    expect(none(bench(arm("a", ones(8), 1)), { kind: "unknown" }).confidence).toBe("none");
    expect(none(bench(arm("a", zeros(8), 1))).reason).toMatch(/0\.8/);
    expect(none(bench(withProblem(arm("a", ones(8), 1, { status: "skipped", cases: [] }), "no attempts"), arm("b", zeros(8), 1))).confidence).toBe("none");
  });

  it("leaves out an arm with problems, and takes a lone arm only weakly", () => {
    const c = chooseArm(bench(arm("a", ones(8), 1), withProblem(arm("b", ones(1), 1, { status: "incomplete" }), "7 of 8 attempts were not made")), { kind: "sort" });
    expect(c).toMatchObject({ model: "model-a", confidence: "weak" });
  });

  it("says what the problem of an arm is, and judges the rest on all of theirs", () => {
    const partial = withProblem(arm("partial", ones(3), 500, { status: "incomplete" }), "9 of 12 attempts were not made");
    const bad = arm("bad", [...ones(6), ...zeros(6)], 100);
    const c = chooseArm(bench(arm("good", ones(12), 900), bad, partial), { kind: "sort" });
    expect(c.arm).toBe("good");
    expect(c.alternatives.find((a) => a.arm === "partial")!.reason).toMatch(/9 of 12 attempts/);
    expect(c.alternatives.find((a) => a.arm === "bad")!.reason).toMatch(/0\.50 is below/);
  });

  it("never picks an arm the report shows as clearly worse than another candidate", () => {
    const b = bench(arm("top", [...ones(8), 0.9], 900), arm("mid", [...ones(8), 0.8], 500), arm("low", [...ones(8), 0.7], 100));
    b.comparisons = [{ scope: "all", metric: "quality", a: "mid", b: "low", n: 9, meanDiff: -0.1, lo: null, hi: null, p: 0.001, pAdjusted: 0.01, verdict: "a better", detectable: null, minChangedCases: 6 }];
    const c = chooseArm(b, { kind: "sort", prefer: "speed" });
    expect(c.arm).toBe("mid");
    expect(c.alternatives.find((a) => a.arm === "low")!.reason).toMatch(/clearly worse on quality than mid over all 9 cases \(0\.97 against 0\.98\)/);
    expect(c.reason).toMatch(/low was left out: .*over all 9 cases/);
  });

  /** Two kinds: `sort` is asked for; `other` weighs in through the result over all cases. */
  const twoKinds = (a: BenchArm, other: number[]): BenchArm => ({
    ...a,
    cases: [...a.cases, ...other.map((q, i) => ({ ...a.cases[0]!, caseId: `o${i}`, kind: "other", quality: q }))],
    kinds: { ...a.kinds, other: { ...a.kinds["sort"]!, n: other.length } },
  });
  const overAll = (a: string, b: string, n: number): Bench["comparisons"][number] => ({ scope: "all", metric: "quality", a, b, n, meanDiff: -0.5, lo: null, hi: null, p: 0.001, pAdjusted: 0.001, verdict: "a better", detectable: null, minChangedCases: 6 });

  it("does not let the result over all cases beat an arm that scored higher on the kind asked for", () => {
    const b = bench(twoKinds(arm("gen", [0, ...ones(7)], 100), ones(12)), twoKinds(arm("spec", ones(8), 100), zeros(12)));
    b.comparisons = [overAll("gen", "spec", 20)];
    expect(chooseArm(b, { kind: "sort" })).toMatchObject({ arm: "spec" });
    // With the same score on the kind it does count, and the basis is named.
    const even = bench(twoKinds(arm("gen", ones(8), 900), ones(12)), twoKinds(arm("spec", ones(8), 100), zeros(12)));
    even.comparisons = [overAll("gen", "spec", 20)];
    const c = chooseArm(even, { kind: "sort" });
    expect(c.arm).toBe("gen");
    expect(c.reason).toMatch(/spec was left out: clearly worse on quality than gen over all 20 cases \(0\.40 against 1\.00\)/);
    expect(c.reason).not.toMatch(/only arm not clearly worse/);
  });

  it("does not let an arm below the minimum knock out another", () => {
    const b = bench(arm("low", [0, 0, 0, ...ones(5)], 100), arm("ok", ones(8), 100));
    b.comparisons = [overAll("low", "ok", 8)];
    expect(chooseArm(b, { kind: "sort" }).arm).toBe("ok");
  });

  it("does not say there is nothing to compare with when the other arm fell below the minimum", () => {
    const c = chooseArm(bench(arm("low", zeros(8), 100), arm("ok", ones(8), 100)), { kind: "sort" });
    expect(c.arm).toBe("ok");
    expect(c.reason).not.toContain("nothing to compare");
    expect(c.reason).toMatch(/ok is the only arm at or above quality 0\.8 .*Below it: low \(0\.00\)/);
  });

  it("does not take an arm for faster because it timed out on the slow case", () => {
    const steady = arm("steady", ones(10), 5000);
    const hang = arm("hang", [0, ...ones(9)], 4000);
    steady.cases[0]!.ms = 60_000;
    Object.assign(hang.cases[0]!, { errors: 1, timeouts: 1, ms: 30_000 });
    const c = chooseArm(bench(steady, hang), { kind: "sort", prefer: "speed" });
    expect(c.confidenceCost).toBe("weak");
    expect(c.reason).toMatch(/hang had 1 error/);
    hang.cases.forEach((x) => (x.ms = x.caseId === "c0" ? 30_000 : 5000 + Number(x.caseId.slice(1))));
    expect(chooseArm(bench(steady, hang), { kind: "sort" }).arm).toBe("steady");
    // The same lead with no error on either side is clear, for time only: quality is still a tie.
    const quick = arm("quick", ones(10), 4000);
    quick.cases[0]!.ms = 30_000;
    expect(chooseArm(bench(steady, quick), { kind: "sort", prefer: "speed" })).toMatchObject({ arm: "quick", confidence: "weak", confidenceQuality: "weak", confidenceCost: "clear" });
  });

  it("does not call an arm the fastest when no case was answered by all of them", () => {
    const missing = (id: string, ms: number, half: (i: number) => boolean) => {
      const a = arm(id, Array.from({ length: 8 }, () => 0), ms);
      a.cases = a.cases.map((c, i) => (half(i) ? { ...c, quality: 1, passRate: 1 } : { ...c, errors: 1, quality: 0, inputTokens: null, outputTokens: null, cachedInputTokens: null, ms: null }));
      return a;
    };
    const b = bench(missing("a", 900, (i) => i < 4), missing("b", 100, (i) => i >= 4));
    for (const prefer of ["quality", "speed", "tokens"] as const) {
      const c = chooseArm(b, { kind: "sort", prefer, minQuality: 0 });
      expect(c.reason).toMatch(/no case was answered by all/i);
      expect(c.reason).not.toMatch(/is the (fastest|lowest|cheapest)/);
      expect(c).toMatchObject({ confidence: "weak", confidenceCost: null });
    }
  });

  it("is at most weak when an attempt was started a second time", () => {
    const good = arm("good", Array.from({ length: 10 }, () => 1), 100);
    const bad = arm("bad", Array.from({ length: 10 }, () => 0), 100);
    expect(chooseArm(bench(good, bad), { kind: "sort", minQuality: 0 }).confidence).toBe("clear");
    for (const one of [good, bad]) {
      one.kinds["sort"]!.rerun = 2;
      const c = chooseArm(bench(good, bad), { kind: "sort", minQuality: 0 });
      expect(c).toMatchObject({ arm: "good", confidence: "weak", confidenceQuality: "weak" });
      expect(c.reason).toMatch(new RegExp(`${one.id} had 2 attempts .*second`));
      one.kinds["sort"]!.rerun = 0;
    }
  });

  it("prefers the higher score within a tie on quality, and says it is weak", () => {
    const b = bench(arm("higher", ones(8), 900), arm("faster", [...ones(7), 0], 100));
    const c = chooseArm(b, { kind: "sort" });
    expect(c).toMatchObject({ arm: "higher", confidence: "weak" });
    expect(c.reason).toMatch(/highest score.*weak/);
    expect(chooseArm(b, { kind: "sort", prefer: "speed" }).arm).toBe("faster");
  });

  it("gives null for a placeholder model, and the skill of every alternative", () => {
    const plain = arm("plain", ones(8), 100, { adapter: "generic", lab: "other", model: null, modelsReported: ["generic-default"] });
    const skilled = arm("skilled", ones(8), 900, { skill: { path: "skills/x", sha256: "0" } });
    const c = chooseArm(bench(plain, skilled), { kind: "sort" });
    expect(c).toMatchObject({ arm: "plain", model: null });
    expect(c.alternatives[0]).toMatchObject({ arm: "skilled", skill: "skills/x" });
    expect(chooseArm(bench(arm("a", ones(8), 1, { model: null, modelsReported: ["real-1"] })), { kind: "sort" }).model).toBe("real-1");
  });

  it("lists the kinds there are when the one asked for is not among them", () => {
    expect(chooseArm(bench(arm("a", ones(8), 1)), { kind: "debug" }).reason).toMatch(/no cases of kind "debug".*sort/);
  });

  it("is a command that reads bench.json", async () => {
    const p = project(`arms:\n  - id: a\n    adapter: claude\n    model: m1\n`);
    await cmdBench(["--suite", p.suite, "--arms", p.arms, "--out", "out"], io(p.dir), fakes({ claude: { lab: "anthropic" } }));
    const t = io(p.dir);
    expect(await cmdChoose(["--bench", "out/bench.json", "--kind", "sort", "--json"], t)).toBe(0);
    expect(JSON.parse(t.out())).toMatchObject({ adapter: "claude", model: "m1", effort: null, confidence: "weak" });
    const u = io(p.dir);
    expect(await cmdChoose(["--bench", "out/bench.json", "--kind", "nope"], u)).toBe(1);
    expect(u.out()).toContain("none");
    expect(u.out()).toMatch(/count, sort/);
    writeFileSync(join(p.dir, "bad.json"), "{}");
    await expect(cmdChoose(["--bench", "bad.json", "--kind", "sort"], u)).rejects.toThrow(/bench/);
    await expect(cmdChoose(["--kind", "sort"], u)).rejects.toThrow(/--bench/);
  });
});
