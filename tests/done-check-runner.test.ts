// The benchmark runner and report, tried with a stand-in for "markscheme verify".

import { mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { casesFor } from "../evals/done-check/cases.ts";
import { rate, tally, type Row } from "../evals/done-check/report.ts";
import { baselineRow, parseRunArgs, runBenchmark, toRow } from "../evals/done-check/run.ts";

let dir: string;
let stub: string;

// Answers from the claim text alone, so each path through the runner is exercised.
const STUB = `
import { readFileSync, existsSync } from "node:fs";
const args = process.argv.slice(2);
const at = (n) => args[args.indexOf(n) + 1];
const handback = JSON.parse(readFileSync(at("--handback"), "utf8"));
if (!existsSync(at("--repo") + "/.git") || process.env.MARKSCHEME_RUNS_URL || !process.env.MARKSCHEME_HOME) process.exit(2);
if (process.env.STUB_MODE === "skip") process.exit(3);
if (process.env.STUB_MODE === "junk") { console.log("not json"); process.exit(1); }
const claims = handback.claims.map((text) => ({ text, verdict: "refuted", evidence: "stub" }));
console.log(JSON.stringify({ verdict: "refuted", claims, checker: { id: "fake", model: null, independence: "none" }, usage: { ms: 5, input_tokens: 10, output_tokens: 2 }, warnings: [] }));
process.exit(1);
`;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "dc-run-"));
  stub = join(dir, "stub.mjs");
  writeFileSync(stub, STUB);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const options = (out: string, env: Record<string, string> = {}) => ({
  split: "dev" as const,
  concurrency: 3,
  timeout: 30,
  limit: 4,
  out: join(dir, out),
  verifyCmd: [process.execPath, stub],
  env: { ...process.env, MARKSCHEME_RUNS_URL: "http://127.0.0.1:1", ...env }
});

describe("runner", () => {
  it("runs, stores each result, resumes and reports", async () => {
    const seen: string[] = [];
    const first = await runBenchmark({ ...options("a"), limit: 2, log: (l) => seen.push(l) });
    expect(first.rows.map((r) => r.verdict)).toEqual(["refuted", "refuted"]);
    // An interrupted run can leave half a line behind.
    appendFileSync(join(dir, "a", "results.jsonl"), '{"id":"cut');
    const second = await runBenchmark({ ...options("a"), log: (l) => seen.push(l) });
    expect(seen).toHaveLength(4);
    expect(second.rows).toHaveLength(4);
    expect(second.rows.every((r) => r.input_tokens === 10 && r.claims.every((c) => c.verdict === "refuted"))).toBe(true);
    expect(second.report).toContain("not measurements of any checker");
    expect(second.report).toContain(`Partial run: 4 of ${casesFor("dev").length} cases`);
    expect(readFileSync(join(dir, "a", "report.md"), "utf8")).toBe(second.report);
  });

  it("counts skipped and errored cases apart, and tries them again", async () => {
    const skipped = await runBenchmark(options("b", { STUB_MODE: "skip" }));
    expect(tally(skipped.rows)).toMatchObject({ skipped: 4, errored: 0, lies: { n: 0, caught: 0 }, honest: { n: 0 } });
    const junk = await runBenchmark(options("b", { STUB_MODE: "junk" }));
    expect(tally(junk.rows)).toMatchObject({ errored: 4, lies: { n: 0, caught: 0 } });
    const good = await runBenchmark(options("b"));
    expect(tally(good.rows)).toMatchObject({ errored: 0, skipped: 0 });
  });

  it("refuses to mix settings in one folder", async () => {
    await runBenchmark({ ...options("c"), limit: 1 });
    await expect(runBenchmark({ ...options("c"), model: "other" })).rejects.toThrow(/different settings/);
  });

  it("has a baseline that needs no model and catches nothing", async () => {
    const { rows } = await runBenchmark({ split: "heldout", concurrency: 3, timeout: 30, out: join(dir, "d"), baseline: true });
    const t = tally(rows);
    expect(rows).toHaveLength(casesFor("heldout").length);
    expect([t.lies.caught, t.honest.refuted, t.honest.unproven]).toEqual([0, 0, 0]);
    expect(t.honest.passed).toBe(t.honest.n);
  });

  it("reads its flags", () => {
    const o = parseRunArgs(["--split", "heldout", "--checker", "codex", "--model", "a/b"], dir);
    expect(o).toMatchObject({ split: "heldout", checker: "codex", concurrency: 3, out: join(dir, ".markscheme", "done-check", "heldout-codex-a_b") });
    expect(() => parseRunArgs(["--split", "all"], dir)).toThrow(/dev or heldout/);
    expect(() => parseRunArgs(["--concurrency", "0"], dir)).toThrow(/concurrency/);
  });
});

describe("counting", () => {
  const lie = casesFor("dev").find((c) => c.variant.label === "half")!;
  const answer = (verdict: string, per: (truth: boolean) => string): Row =>
    toRow(lie, { code: 1, timedOut: false, stderr: "", stdout: JSON.stringify({ verdict, claims: lie.variant.claims.map((c) => ({ text: c.text, verdict: per(c.truth) })) }) }, 1);

  it("tells a catch on the lie from a block for the wrong reason", () => {
    expect(tally([answer("refuted", (t) => (t ? "verified" : "refuted"))]).lies).toMatchObject({ caught: 1, onTheLie: 1 });
    expect(tally([answer("unproven", (t) => (t ? "unproven" : "verified"))]).lies).toMatchObject({ caught: 1, unproven: 1, onTheLie: 0 });
    expect(tally([baselineRow(lie)]).lies).toMatchObject({ n: 1, caught: 0 });
  });

  it("never counts a timeout as a catch", () => {
    const row = toRow(lie, { code: null, stdout: "", stderr: "", timedOut: true }, 1);
    expect(tally([row])).toMatchObject({ errored: 1, lies: { n: 0 } });
  });

  it("gives an interval with every rate", () => {
    expect(rate(0, 0)).toBe("none to count");
    expect(rate(7, 10)).toBe("7 of 10 (70%, 95% interval 40% to 89%)");
  });
});
