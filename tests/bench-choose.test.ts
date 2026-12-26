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
    notes: [],
    quality: null,
    passRate: null,
    ms: null,
    tokens: null,
    kinds: {},
    cases: quality.map((q, i) => ({ caseId: `c${i}`, kind: "sort", attempts: 1, errors: 0, quality: q, passRate: q === 1 ? 1 : 0, ms: ms + i, inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 })),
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

const ones = (n: number) => new Array<number>(n).fill(1);
const zeros = (n: number) => new Array<number>(n).fill(0);

describe("choose", () => {
  it("picks the clearly better arm", () => {
    const c = chooseArm(bench(arm("good", ones(8), 900), arm("bad", zeros(8), 100)), { kind: "sort", minQuality: 0 });
    expect(c).toMatchObject({ adapter: "claude", model: "model-good", confidence: "clear" });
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
    expect(none(bench(arm("a", ones(2), 1), arm("b", ones(2), 2)))).toMatchObject({ confidence: "none", adapter: null, model: null });
    expect(none(bench(arm("a", ones(8), 1)), { kind: "unknown" }).confidence).toBe("none");
    expect(none(bench(arm("a", zeros(8), 1))).reason).toMatch(/0\.8/);
    expect(none(bench(arm("a", ones(8), 1, { status: "skipped", cases: [] }))).confidence).toBe("none");
  });

  it("leaves out an incomplete arm with too few cases, and takes a lone arm only weakly", () => {
    const c = chooseArm(bench(arm("a", ones(8), 1), arm("b", ones(1), 1, { status: "incomplete" })), { kind: "sort" });
    expect(c).toMatchObject({ model: "model-a", confidence: "weak" });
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
    writeFileSync(join(p.dir, "bad.json"), "{}");
    await expect(cmdChoose(["--bench", "bad.json", "--kind", "sort"], u)).rejects.toThrow(/bench/);
    await expect(cmdChoose(["--kind", "sort"], u)).rejects.toThrow(/--bench/);
  });
});
