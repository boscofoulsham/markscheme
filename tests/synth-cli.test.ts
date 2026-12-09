import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { main } from "../src/cli.ts";
import { cmdSynth } from "../src/synth/index.ts";
import type { CliIo } from "../src/types.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIMS = "examples/synth/dimensions.yml";
const FIXTURE = "examples/synth/fixture.json";

function io(env: Record<string, string> = {}, cwd = ROOT): CliIo & { out: () => string; err: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return { stdout: (t) => out.push(t), stderr: (t) => err.push(t), env, cwd, out: () => out.join(""), err: () => err.join("") };
}

function tempOut(name = "synth-review.yml"): string {
  return join(mkdtempSync(join(tmpdir(), "ms-synth-cli-")), name);
}

interface ReviewDoc {
  generation: string;
  sampling: string;
  candidates: Array<{ id: string; input: string; vars: Record<string, string>; assert: unknown[] }>;
  removed?: Array<{ id: string; similar_to: string; reason: string }>;
  failures?: Array<{ id: string; reason: string }>;
}

const readDoc = (path: string) => parseYaml(readFileSync(path, "utf8")) as ReviewDoc;

describe("markscheme synth with the bundled example", () => {
  it("generates from the mock fixture, removes two duplicates and reports coverage and diversity", async () => {
    const out = tempOut();
    const cli = io();
    expect(await main(["synth", "--dimensions", DIMS, "--judge", `mock:${FIXTURE}`, "--out", out], cli)).toBe(0);
    const text = cli.out();
    expect(text).toContain("markscheme synth: 24 tuples from 3 dimensions (persona x scenario x difficulty)");
    expect(text).toContain("Sampling: all 24 combinations (the full cross product is within --count 30)");
    expect(text).toContain("  value pairs: 26 of 26 (100%)");
    expect(text).toContain("Generation: 24 of 24 inputs written by mock:examples/synth/fixture.json");
    expect(text).toContain("Near-duplicates (word 3-gram Jaccard at or above 0.8): 2 removed");
    expect(text).toContain("  synth-student-repeat-task-ambiguous: same words as synth-student-repeat-task-plain (similarity 1.00)");
    expect(text).toContain("Diversity of the 22 kept inputs");
    expect(text).toContain(`Wrote 22 candidates to ${out}.`);
    expect(cli.err()).toBe("");
    const doc = readDoc(out);
    expect(doc.generation).toBe("generated 24 of 24 inputs");
    expect(doc.candidates).toHaveLength(22);
    expect(doc.candidates.every((c) => c.input !== "" && c.assert.length === 0)).toBe(true);
    expect(doc.removed?.map((r) => r.reason)).toEqual(["near-duplicate", "same words"]);
  });

  it("matches the example output shown in docs/synth.md, line for line", async () => {
    const docs = readFileSync(join(ROOT, "docs/synth.md"), "utf8");
    const block = /```text\n\$ node src\/cli\.ts synth (.*)\n([\s\S]*?)```/.exec(docs);
    expect(block).not.toBeNull();
    const [, command, shown] = block as RegExpExecArray;
    const args = (command as string).split(" ");
    const outAt = args.indexOf("--out") + 1;
    const out = tempOut();
    args[outAt] = out;
    const cli = io();
    expect(await cmdSynth(args, cli)).toBe(0);
    expect(cli.out().replace(out, "synth-review.yml")).toBe(shown);
  });

  it("samples with --count and is reproducible from --seed", async () => {
    const [a, b] = [tempOut(), tempOut()];
    for (const out of [a, b]) {
      expect(await cmdSynth(["--dimensions", DIMS, "--judge", `mock:${FIXTURE}`, "--count", "12", "--seed", "7", "--out", out], io())).toBe(0);
    }
    expect(readFileSync(a, "utf8")).toBe(readFileSync(b, "utf8"));
    expect(readDoc(a).sampling).toBe("stratified sample of 12 from 24 combinations");
  });

  it("prints a JSON report with --json", async () => {
    const cli = io();
    expect(await cmdSynth(["--dimensions", DIMS, "--judge", `mock:${FIXTURE}`, "--count", "12", "--json", "--out", tempOut()], cli)).toBe(0);
    const report = JSON.parse(cli.out()) as {
      schema: string;
      sampling: unknown;
      coverage: { missing: string[] };
      generation: { generated: number };
      dedupe: { threshold: number; removed: unknown[] };
      diversity: { meanPairwiseDistance: unknown };
      candidates: number;
    };
    expect(report.schema).toBe("markscheme.synth-report/v1");
    expect(report.sampling).toEqual({ mode: "sampled", crossProduct: 24, tuples: 12 });
    expect(report.coverage.missing).toEqual([]);
    expect(report.generation.generated).toBe(12);
    expect(report.dedupe.threshold).toBe(0.8);
    expect(typeof report.diversity.meanPairwiseDistance).toBe("number");
    expect(report.candidates).toBe(12 - report.dedupe.removed.length);
  });
});

describe("markscheme synth without a judge", () => {
  it("with --judge none, writes every tuple with an empty input and a clear note, exit 0", async () => {
    const out = tempOut();
    const cli = io();
    expect(await cmdSynth(["--dimensions", DIMS, "--judge", "none", "--count", "8", "--out", out], cli)).toBe(0);
    expect(cli.out()).toContain("Generation skipped: no judge. Every candidate has an empty input for you to write.");
    expect(cli.out()).not.toContain("Diversity");
    const text = readFileSync(out, "utf8");
    expect(text).toContain("generation: \"generation skipped: no judge\"");
    expect(text.match(/# generation skipped: no judge\. Write this input by hand\./g)).toHaveLength(8);
    expect(readDoc(out).candidates.every((c) => c.input === "")).toBe(true);
  });

  it("with no API key, skips generation without any network call and suggests the mock", async () => {
    const cli = io({});
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw new Error("no network in tests");
    }) as typeof fetch;
    try {
      expect(await cmdSynth(["--dimensions", DIMS, "--count", "4", "--out", tempOut()], cli)).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(calls).toBe(0);
    expect(cli.out()).toContain("Generation skipped: no judge (anthropic:claude-haiku-5-5 is not available).");
    expect(cli.err()).toContain("Set ANTHROPIC_API_KEY to generate inputs, or use --judge mock:<fixture.json>");
  });
});

describe("markscheme synth failures and refusals", () => {
  it("exits 1 when some generation calls fail, and still writes the file with the reasons", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-synth-fail-"));
    const fixture = join(dir, "fixture.json");
    writeFileSync(fixture, JSON.stringify({ bySubstring: { "difficulty=plain;": { input: "How do I share a list?" } }, default: { $error: "rate limited" } }));
    const out = join(dir, "review.yml");
    const cli = io();
    expect(await cmdSynth(["--dimensions", resolve(ROOT, DIMS), "--judge", `mock:${fixture}`, "--count", "4", "--out", out], cli)).toBe(1);
    const doc = readDoc(out);
    expect(doc.failures?.length).toBeGreaterThan(0);
    expect(doc.failures?.every((f) => f.reason === "mock: rate limited")).toBe(true);
    expect(cli.out()).toMatch(/failed: synth-[a-z-]+: mock: rate limited/);
  });

  const usage: Array<[string, string[], RegExp]> = [
    ["no --dimensions", [], /synth needs --dimensions/],
    ["a bad --count", ["--dimensions", DIMS, "--count", "0"], /--count must be a whole number from 1 to 1000/],
    ["too large a --count", ["--dimensions", DIMS, "--count", "1001"], /--count must be a whole number from 1 to 1000/],
    ["a --count below the largest dimension", ["--dimensions", DIMS, "--count", "3"], /--count 3 cannot cover every value: the largest dimension has 4 values\. Use --count 4 or more\./],
    ["a --dedupe of 0", ["--dimensions", DIMS, "--dedupe", "0"], /--dedupe must be a number above 0 and at most 1/],
    ["a --dedupe above 1", ["--dimensions", DIMS, "--dedupe", "1.5"], /--dedupe must be a number above 0 and at most 1/],
    ["a bad --seed", ["--dimensions", DIMS, "--seed", "x"], /--seed must be a whole number/],
    ["an unknown flag", ["--dimensions", DIMS, "--colour"], /Unknown option '--colour'/],
    ["a missing dimensions file", ["--dimensions", "nope.yml"], /cannot read nope\.yml \(ENOENT\)/],
    ["an unknown judge provider", ["--dimensions", DIMS, "--judge", "gpt"], /Unknown judge provider "gpt"/],
    ["a missing mock fixture", ["--dimensions", DIMS, "--judge", "mock:nope.json"], /cannot read fixture file "nope\.json"/],
    ["a suite file as --out", ["--dimensions", DIMS, "--judge", "none", "--out", "examples/agent-suite/MARKSCHEME.yml"], /synth never writes into a markscheme\.yml/],
    ["the dimensions file as --out", ["--dimensions", DIMS, "--judge", "none", "--out", DIMS, "--force"], /is an input of this command/],
  ];
  for (const [what, args, message] of usage) {
    it(`exits 2 for ${what}`, async () => {
      const cli = io();
      expect(await main(["synth", ...args], cli)).toBe(2);
      expect(cli.err()).toMatch(message);
      expect(cli.out()).toBe("");
    });
  }

  it("exits 2 for an invalid dimensions file, listing each problem", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-synth-bad-"));
    writeFileSync(join(dir, "dims.yml"), "dimensions:\n  persona: [a, a]\n  '2nd': [x]\n");
    const cli = io({}, dir);
    expect(await main(["synth", "--dimensions", "dims.yml", "--judge", "none"], cli)).toBe(2);
    expect(cli.err()).toContain("Invalid dimensions file (dims.yml):\n  - dimensions.persona: value \"a\" is listed twice\n  - dimensions.2nd: dimension names start with a letter");
  });

  it("refuses to replace an existing file without --force, and replaces it with --force", async () => {
    const out = tempOut();
    writeFileSync(out, "keep me\n");
    const cli = io();
    expect(await main(["synth", "--dimensions", DIMS, "--judge", "none", "--out", out], cli)).toBe(2);
    expect(cli.err()).toContain("already exists. Use --force to replace it");
    expect(readFileSync(out, "utf8")).toBe("keep me\n");
    expect(await main(["synth", "--dimensions", DIMS, "--judge", "none", "--out", out, "--force"], io())).toBe(0);
    expect(readFileSync(out, "utf8")).toMatch(/^# Candidate inputs from markscheme synth/);
  });

  it("prints help with -h and exits 0", async () => {
    const cli = io();
    expect(await main(["synth", "-h"], cli)).toBe(0);
    expect(cli.out()).toMatch(/^Usage: markscheme synth --dimensions <dims\.yml>/);
  });
});
