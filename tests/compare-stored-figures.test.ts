// compare reads no figure a results file stores: weights must not be negative, and the overall score, the skipped
// judged checks, each attempt's pass or fail and pass^k are recomputed from the checks. A stored figure that differs
// is named in a warning and changes nothing else: not the verdict, the gate or the exit code.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_MISMATCH_WARNINGS } from "../src/compare/analyse.ts";
import { cmdCompare } from "../src/compare/index.ts";
import { loadRun } from "../src/compare/load.ts";
import { recomputeFigures, STORED_TOLERANCE } from "../src/compare/verify.ts";
import { main } from "../src/cli.ts";
import { suiteReliability } from "../src/reliability/index.ts";
import { summarise } from "../src/score.ts";
import type { AttemptResult, CaseResult, CheckResult, RunResult } from "../src/types.ts";
import { baseRun, check } from "./report-helpers.ts";

function theCase(caseId: string, checks: Array<Partial<CheckResult>>, extra: Partial<CaseResult> = {}): CaseResult {
  return { caseId, output: "", exitCode: 0, durationMs: 1, checks: checks.map((c, i) => check({ id: `case:${caseId}/x#${i}`, ...c })), ...extra };
}

/** A run whose summary and reliability are what the runner would store for these cases and their stored attempts. */
function honest(cases: CaseResult[], over: Partial<RunResult> = {}): RunResult {
  const reliability = suiteReliability(cases);
  return baseRun({ cases, summary: summarise(cases.flatMap((c) => c.checks)), ...(reliability === undefined ? {} : { reliability }), ...over });
}

/** A repeated case: one check per attempt, passing when the attempt passes, tagged with its attempt as the runner does. */
function repeatedCase(caseId: string, outcomes: boolean[], stored: boolean[] = outcomes): CaseResult {
  const checks = outcomes.map((ok, i) => check({ id: `case:${caseId}/x#0@${i + 1}`, status: ok ? "pass" : "fail", score: ok ? 1 : 0, details: { attempt: i + 1 } }));
  const attempts: AttemptResult[] = stored.map((passed, i) => ({ attempt: i + 1, output: "", exitCode: 0, durationMs: 1, score: passed ? 1 : 0, passed }));
  return { caseId, output: "", exitCode: 0, durationMs: 1, checks, attempts };
}

const pass = { status: "pass" as const, score: 1 };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ms-stored-"));
  const write = (name: string, run: unknown): string => {
    const file = join(dir, name);
    writeFileSync(file, JSON.stringify(run));
    return file;
  };
  return { dir, write };
}

async function compare(files: string[], extra: string[] = []): Promise<{ code: number; json: Record<string, unknown>; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), env: {}, cwd: "/" };
  const code = await cmdCompare([...files, "--json", "--iterations", "500", ...extra], io);
  return { code, json: JSON.parse(out.join("")) as Record<string, unknown>, err: err.join("") };
}

/** The JSON with the warnings and file names left out: what must not change when only stored figures differ. */
function withoutWarnings(json: Record<string, unknown>): Record<string, unknown> {
  const strip = (side: unknown) => ({ ...(side as Record<string, unknown>), file: "" });
  const copy: Record<string, unknown> = { ...json, baseline: strip(json.baseline), candidate: strip(json.candidate) };
  delete copy.warnings;
  return copy;
}

describe("negative check weights", () => {
  it("are refused, so a failed check cannot be hidden from the case score", () => {
    const t = setup();
    // With weight -1 on the failed check, this case used to read "fail, 100%".
    const forged = baseRun({ cases: [theCase("a", [{ status: "fail", score: 0, weight: -1 }, pass])] });
    expect(() => loadRun(t.write("w.json", forged), "candidate")).toThrow(/not a markscheme results file \(at cases\.0\.checks\.0\.weight/);
  });

  it("allow a weight of 0, which leaves the check out of the score", () => {
    const t = setup();
    const run = honest([theCase("a", [{ status: "fail", score: 0, weight: 0 }, pass])]);
    const loaded = loadRun(t.write("w.json", run), "baseline");
    expect(loaded.summary.overall).toBe(1);
    expect(loaded.storedMismatches).toEqual([]);
  });

  it("exit 2 through the CLI", async () => {
    const t = setup();
    const forged = baseRun({ cases: [theCase("a", [{ status: "fail", score: 0, weight: -1 }, pass])] });
    const file = t.write("w.json", forged);
    const err: string[] = [];
    expect(await main(["compare", file, file], { stdout: () => undefined, stderr: (s: string) => err.push(s), cwd: t.dir })).toBe(2);
    expect(err.join("")).toContain("weight");
  });
});

describe("other numbers in the schema", () => {
  it.each([
    ["summary.overall above 1", { overall: 1.5, judgeSkipped: 0 }, "summary.overall"],
    ["summary.overall below 0", { overall: -0.1, judgeSkipped: 0 }, "summary.overall"],
    ["a negative summary.judgeSkipped", { overall: 1, judgeSkipped: -1 }, "summary.judgeSkipped"],
    ["a fractional summary.judgeSkipped", { overall: 1, judgeSkipped: 0.5 }, "summary.judgeSkipped"],
  ])("refuse %s", (_name, summary, path) => {
    const t = setup();
    expect(() => loadRun(t.write("s.json", { ...baseRun(), summary }), "baseline")).toThrow(`(at ${path}`);
  });

  it("refuse an attempt number in check details that is not a whole number from 1", () => {
    const t = setup();
    const run = honest([theCase("a", [{ ...pass, details: { attempt: 0 } }])]);
    expect(() => loadRun(t.write("s.json", run), "baseline")).toThrow("(at cases.0.checks.0.details.attempt");
  });
});

describe("recomputeFigures", () => {
  it("lists nothing for a run whose stored figures are what the runner computes", () => {
    const run = honest([theCase("a", [pass, { status: "fail", score: 0.4, weight: 2 }]), repeatedCase("r", [true, false, true])]);
    const { run: out, mismatches } = recomputeFigures(run, "baseline file r.json");
    expect(mismatches).toEqual([]);
    // (1 + 0.4 * 2 + 1 + 0 + 1) / 6, by hand.
    expect(out.summary.overall).toBeCloseTo(3.8 / 6, 12);
  });

  it("replaces a forged overall score and skipped judged count with the ones from the checks", () => {
    const skipped = { status: "skipped" as const, score: 0, judged: true };
    const run = baseRun({ cases: [theCase("a", [skipped, skipped])], summary: { deterministic: 0.92, judged: null, overall: 0.92, counts: { pass: 2, fail: 0, skipped: 0, error: 0 }, judgeSkipped: 0 } });
    const { run: out, mismatches } = recomputeFigures(run, "candidate file c.json");
    expect(out.summary).toEqual({ overall: null, judgeSkipped: 2 });
    expect(mismatches).toEqual(["summary.overall is 0.92, but the checks give no score (no check ran)", "summary.judgeSkipped is 0, but the checks have 2 skipped judged checks"]);
  });

  it("treats a difference within rounding as a match", () => {
    const run = honest([theCase("a", [pass, { status: "fail", score: 0 }, { status: "fail", score: 0 }])]);
    const nudged = { ...run, summary: { ...run.summary, overall: (run.summary.overall as number) + STORED_TOLERANCE / 2 } };
    expect(recomputeFigures(nudged, "f").mismatches).toEqual([]);
    const off = { ...run, summary: { ...run.summary, overall: (run.summary.overall as number) + STORED_TOLERANCE * 2 } };
    expect(recomputeFigures(off, "f").mismatches).toHaveLength(1);
  });

  it("recomputes each attempt's pass or fail from the checks tagged with it", () => {
    // The stored pass^k comes from the stored attempts (all passed), so it is listed too.
    const run = honest([repeatedCase("r", [false, false, true], [true, true, true])]);
    const { run: out, mismatches } = recomputeFigures(run, "f");
    expect(out.cases[0]?.attempts?.map((a) => a.passed)).toEqual([false, false, true]);
    expect(out.reliability).toEqual({ k: 3, passHatK: 0 });
    expect(mismatches).toEqual([
      'attempt 1 of case "r" is stored as a pass, but its checks give a fail',
      'attempt 2 of case "r" is stored as a pass, but its checks give a fail',
      "reliability is pass^k 1 with k = 3, but the attempts give pass^k 0 with k = 3",
    ]);
  });

  it("gives an attempt whose checks were all skipped no result", () => {
    const c = repeatedCase("r", [true, true]);
    c.checks[1] = { ...(c.checks[1] as CheckResult), status: "skipped", judged: true };
    const { run: out, mismatches } = recomputeFigures(honest([c]), "f");
    expect(out.cases[0]?.attempts?.map((a) => a.passed)).toEqual([true, null]);
    // The unscored attempt is left out of pass^k, so k drops from 2 to 1.
    expect(mismatches).toEqual([
      'attempt 2 of case "r" is stored as a pass, but its checks give not scored (no check ran)',
      "reliability is pass^k 1 with k = 2, but the attempts give pass^k 1 with k = 1",
    ]);
  });

  it("recomputes stored pass^k, and leaves it out for a run that stored none", () => {
    // Case r passes 2 of 3 attempts, case s 3 of 3: pass^3 is (0 + 1) / 2 = 0.5.
    const cases = [repeatedCase("r", [true, true, false]), repeatedCase("s", [true, true, true])];
    const forged = recomputeFigures(honest(cases, { reliability: { k: 3, passHatK: 1 } as RunResult["reliability"] }), "f");
    expect(forged.run.reliability).toEqual({ k: 3, passHatK: 0.5 });
    expect(forged.mismatches).toEqual(["reliability is pass^k 1 with k = 3, but the attempts give pass^k 0.5 with k = 3"]);
    const missing = recomputeFigures(honest(cases, { reliability: undefined }), "f");
    expect(missing.run.reliability).toBeUndefined();
    expect(missing.mismatches).toEqual(["reliability is none, but the attempts give pass^k 0.5 with k = 3"]);
  });

  it("drops stored pass^k when no attempt was scored", () => {
    const c = repeatedCase("r", [true]);
    c.checks[0] = { ...(c.checks[0] as CheckResult), status: "skipped" };
    const { run: out, mismatches } = recomputeFigures(honest([c], { reliability: { k: 1, passHatK: 1 } as RunResult["reliability"] }), "f");
    expect(out.reliability).toBeUndefined();
    expect(mismatches).toContain("reliability is pass^k 1 with k = 1, but the attempts give none");
  });

  it("refuses attempts whose checks do not say which attempt they belong to", () => {
    const untagged = repeatedCase("r", [true, true]);
    untagged.checks = untagged.checks.map((k) => ({ ...k, details: undefined }));
    expect(() => recomputeFigures(honest([untagged]), "candidate file c.json")).toThrow(
      'candidate file c.json cannot be compared: check 1 of case "r" does not say which attempt it belongs to, so the attempts cannot be scored from their checks',
    );
    const stray = repeatedCase("r", [true, true]);
    stray.checks[1] = { ...(stray.checks[1] as CheckResult), details: { attempt: 5 } };
    expect(() => recomputeFigures(honest([stray]), "f")).toThrow('check 2 of case "r" names attempt 5, but the case stores 2');
  });
});

describe("a forged summary cannot change the result", () => {
  // Twelve cases that pass in both runs, and one whose score drops from 0.8 to 0.4 without going from pass to fail.
  // Only a retrieval check may fail with a partial score.
  const steady = Array.from({ length: 12 }, (_, i) => theCase(`c${i}`, [pass]));
  const base = honest([...steady, theCase("x", [{ kind: "retrieval", status: "fail", score: 0.8 }])]);
  const cand = honest([...steady, theCase("x", [{ kind: "retrieval", status: "fail", score: 0.4 }])]);

  it("the any gate fails on the real drop even when the candidate claims a higher overall score", async () => {
    const t = setup();
    const baseFile = t.write("b.json", base);
    const real = await compare([baseFile, t.write("c.json", cand)], ["--fail-on-regression", "any"]);
    const forged = await compare([baseFile, t.write("f.json", { ...cand, summary: { ...cand.summary, overall: 1 } })], ["--fail-on-regression", "any"]);
    expect(real.code).toBe(1);
    expect(forged.code).toBe(1);
    expect(forged.err).toContain("1 case kept its pass or fail but scored lower");
    expect(withoutWarnings(forged.json)).toEqual(withoutWarnings(real.json));
    expect(forged.json.warnings).toContain(`in the candidate file, summary.overall is 1, but the checks give ${cand.summary.overall}; compare uses the value recomputed from the checks`);
  });

  it("a forged baseline cannot make a real drop pass either", async () => {
    const t = setup();
    const candFile = t.write("c.json", cand);
    const forged = await compare([t.write("b.json", { ...base, summary: { ...base.summary, overall: 0 } }), candFile], ["--fail-on-regression", "any"]);
    expect(forged.code).toBe(1);
    expect((forged.json.baseline as { overall: number }).overall).toBe(base.summary.overall);
  });

  it("forged attempts and pass^k change nothing but the warnings", async () => {
    const t = setup();
    const ids = Array.from({ length: 6 }, (_, i) => `r${i}`);
    const baseRuns = honest(ids.map((id) => repeatedCase(id, [true, true, true])), { reliability: { k: 3, passHatK: 1 } as RunResult["reliability"] });
    const realCand = honest(ids.map((id) => repeatedCase(id, [false, false, true])), { reliability: { k: 3, passHatK: 0 } as RunResult["reliability"] });
    const forgedCand = honest(ids.map((id) => repeatedCase(id, [false, false, true], [true, true, true])), { reliability: { k: 3, passHatK: 1 } as RunResult["reliability"] });
    const baseFile = t.write("b.json", baseRuns);
    const real = await compare([baseFile, t.write("c.json", realCand)], ["--fail-on-regression", "significant"]);
    const forged = await compare([baseFile, t.write("f.json", forgedCand)], ["--fail-on-regression", "significant"]);
    expect(real.code).toBe(1);
    expect(forged.code).toBe(1);
    expect(forged.json.verdict).toBe("regression");
    expect(withoutWarnings(forged.json)).toEqual(withoutWarnings(real.json));
    expect(forged.json.reliability).toEqual({ baseline: { k: 3, passHatK: 1 }, candidate: { k: 3, passHatK: 0 } });
  });

  it("a candidate whose checks were all skipped reads n/a, not its stored score, in the headline", async () => {
    const t = setup();
    const skipped = { kind: "llm-rubric", status: "skipped" as const, score: 0, judged: true };
    const allSkipped = baseRun({ cases: [theCase("a", [skipped])], summary: { deterministic: null, judged: null, overall: 0.92, counts: { pass: 0, fail: 0, skipped: 1, error: 0 }, judgeSkipped: 0 } });
    const out: string[] = [];
    const io = { stdout: (s: string) => out.push(s), stderr: () => undefined, env: {}, cwd: t.dir };
    expect(await cmdCompare([t.write("b.json", honest([theCase("a", [pass])])), t.write("c.json", allSkipped)], io)).toBe(0);
    const md = out.join("");
    expect(md).toContain("## markscheme comparison: baseline 100% vs candidate n/a");
    expect(md).not.toContain("92%");
    expect(md).toContain("- In the candidate file, summary.overall is 0.92, but the checks give no score (no check ran); compare uses the value recomputed from the checks.");
    expect(md).toContain("- The candidate skipped 1 judged check.");
  });

  it("lists at most MAX_MISMATCH_WARNINGS stored figures per file and counts the rest", async () => {
    const t = setup();
    const ids = Array.from({ length: MAX_MISMATCH_WARNINGS + 3 }, (_, i) => `r${i}`);
    const run = honest(ids.map((id) => repeatedCase(id, [false, true], [true, true])));
    const file = t.write("r.json", run);
    const { json } = await compare([file, file]);
    const warnings = json.warnings as string[];
    expect(warnings.filter((w) => w.startsWith("in the baseline file, attempt 1 of case"))).toHaveLength(MAX_MISMATCH_WARNINGS);
    // 13 forged attempts and the pass^k computed from them: 14 in all, 10 listed.
    expect(warnings).toContain("4 more stored figures in the baseline file differ from the checks");
  });

  it("an untagged attempt check exits 2 through the CLI", async () => {
    const t = setup();
    const untagged = repeatedCase("r", [true, true]);
    untagged.checks = untagged.checks.map((k) => ({ ...k, details: undefined }));
    const file = t.write("u.json", honest([untagged]));
    const err: string[] = [];
    expect(await main(["compare", file, file], { stdout: () => undefined, stderr: (s: string) => err.push(s), cwd: t.dir })).toBe(2);
    expect(err.join("")).toContain("does not say which attempt it belongs to");
  });
});
