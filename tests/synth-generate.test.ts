import { lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { parseSuite } from "../src/config.ts";
import { createMockJudge, skippedJudge } from "../src/judge/index.ts";
import type { Judge, JudgeRequest, JudgeResponse } from "../src/types.ts";
import type { DimensionsSpec } from "../src/synth/dimensions.ts";
import {
  cleanGeneratedInput,
  cleanText,
  GENERATION_SCHEMA,
  generateInputs,
  generationMaterial,
  generationRubric,
  MAX_INPUT_CHARS,
  oneLine,
  SYNTH_RUBRIC_ID,
  tupleKeyLine,
} from "../src/synth/generate.ts";
import { candidateIds, synthesise } from "../src/synth/pipeline.ts";
import { renderTextReport, toJsonReport } from "../src/synth/report.ts";
import { renderReviewFile, reviewTargetProblem, writeReviewFile } from "../src/synth/review-file.ts";
import type { ReviewFile } from "../src/synth/review-file.ts";

const SPEC: DimensionsSpec = {
  context: "Tickly, a to-do app.",
  instructions: "Write in British English.",
  dimensions: [
    { name: "persona", values: [{ name: "student", description: "plans coursework" }, { name: "parent" }] },
    { name: "difficulty", values: [{ name: "plain" }, { name: "ambiguous", description: "leaves out a detail" }] },
  ],
};

/** A judge that records every request and answers with `answer`. */
function recordingJudge(answer: (req: JudgeRequest) => JudgeResponse<unknown> | Promise<JudgeResponse<unknown>>, available = true) {
  const requests: JudgeRequest[] = [];
  const judge: Judge = {
    id: "recording",
    available: () => available,
    async judge<T>(req: JudgeRequest): Promise<JudgeResponse<T>> {
      requests.push(req);
      return (await answer(req)) as JudgeResponse<T>;
    },
  };
  return { judge, requests };
}

const ok = (input: unknown): JudgeResponse<unknown> => ({ status: "ok", output: { input }, model: "m", cached: false });

describe("generation prompt", () => {
  it("names the whole tuple on one key line", () => {
    expect(tupleKeyLine(SPEC.dimensions, [1, 0])).toBe("key: persona=parent; difficulty=plain;");
  });

  it("puts context, each value with its description, and the key line in the material", () => {
    expect(generationMaterial(SPEC, [0, 1])).toBe(
      [
        "Product or agent under test:",
        "Tickly, a to-do app.",
        "",
        "Combination:",
        "- persona: student (plans coursework)",
        "- difficulty: ambiguous (leaves out a detail)",
        "",
        "key: persona=student; difficulty=ambiguous;",
      ].join("\n"),
    );
    expect(generationMaterial({ dimensions: SPEC.dimensions }, [1, 0])).toBe("Combination:\n- persona: parent\n- difficulty: plain\n\nkey: persona=parent; difficulty=plain;");
  });

  it("refuses a tuple with a value index out of range", () => {
    expect(() => generationMaterial(SPEC, [2, 0])).toThrow(RangeError);
  });

  it("appends the author's guidance to the fixed task", () => {
    expect(generationRubric(SPEC)).toMatch(/^This request asks you to write test data, not to judge anything\./);
    expect(generationRubric(SPEC)).toMatch(/Guidance from the suite author:\nWrite in British English\.$/);
    expect(generationRubric({ dimensions: SPEC.dimensions })).not.toMatch(/Guidance/);
  });
});

describe("cleaning generated text", () => {
  it("removes control, zero-width and bidirectional characters, keeping newlines, tabs and emoji joiners", () => {
    const hostile = "\u001b[2J\u001b]0;pwned\u0007Hi\u202Eevil\u200B there\r\nline\ttwo \uD83D\uDC69\u200D\uD83D\uDCBB\u0000";
    expect(cleanText(hostile)).toBe("[2J]0;pwnedHievil there\nline\ttwo \uD83D\uDC69\u200D\uD83D\uDCBB");
  });

  it("cuts long input without splitting a surrogate pair, and reports the cut", () => {
    expect(cleanGeneratedInput("  short  ")).toEqual({ input: "short", truncated: false });
    const long = cleanGeneratedInput("x".repeat(MAX_INPUT_CHARS + 50));
    expect(long).toEqual({ input: "x".repeat(MAX_INPUT_CHARS), truncated: true });
    const emoji = cleanGeneratedInput("ab\uD83D\uDE00cd", 3);
    expect(emoji).toEqual({ input: "ab\uD83D\uDE00", truncated: true });
  });

  it("flattens reasons to one capped line", () => {
    expect(oneLine("bad\n\nanswer\u001b[31m")).toBe("bad answer[31m");
    expect(oneLine("y".repeat(400))).toHaveLength(300);
    expect(oneLine("y".repeat(400)).endsWith("...")).toBe(true);
  });
});

describe("generateInputs", () => {
  it("sends the fixed rubric and the raw tuple as material, for the adapter to escape", async () => {
    const { judge, requests } = recordingJudge(() => ok("How do I add a task?"));
    const run = await generateInputs(SPEC, [[0, 0], [1, 1]], judge);
    expect(run.skippedReason).toBeUndefined();
    expect(run.results).toEqual([
      { status: "ok", input: "How do I add a task?", truncated: false },
      { status: "ok", input: "How do I add a task?", truncated: false },
    ]);
    expect(requests).toHaveLength(2);
    const first = requests[0] as JudgeRequest;
    expect(first.rubricId).toBe(SYNTH_RUBRIC_ID);
    expect(first.rubric).toBe(generationRubric(SPEC));
    expect(first.schema).toEqual(GENERATION_SCHEMA);
    expect(first.inputEscaped).toBeUndefined();
    expect(requests.map((r) => r.input)).toEqual([generationMaterial(SPEC, [0, 0]), generationMaterial(SPEC, [1, 1])]);
  });

  it("makes no call to an unavailable judge and says why generation was skipped", async () => {
    const { judge, requests } = recordingJudge(() => ok("x"), false);
    const run = await generateInputs(SPEC, [[0, 0]], judge);
    expect(requests).toEqual([]);
    expect(run.skippedReason).toBe("no judge (recording is not available)");
    expect(run.results).toEqual([{ status: "skipped", reason: "no judge (recording is not available)" }]);
    const none = await generateInputs(SPEC, [[0, 0]], skippedJudge("none", "no judge configured"));
    expect(none.skippedReason).toBe("no judge");
  });

  it("turns errors, skips, throws, missing text and empty text into per-tuple outcomes", async () => {
    const answers: Array<() => JudgeResponse<unknown>> = [
      () => ({ status: "error", reason: "HTTP 500:\nupstream\u001b[0m" }),
      () => ({ status: "skipped", reason: "not signed in" }),
      () => {
        throw new Error("socket hang up");
      },
      () => ({ status: "ok", output: { other: 1 }, model: "m", cached: false }),
      () => ok("  \u200B  "),
      () => ok("y".repeat(MAX_INPUT_CHARS + 1)),
    ];
    let i = 0;
    const { judge } = recordingJudge(() => (answers[i++] as () => JudgeResponse<unknown>)());
    const tuples = Array.from({ length: answers.length }, () => [0, 0]);
    const run = await generateInputs(SPEC, tuples, judge);
    expect(run.results.map((r) => (r.status === "ok" ? `ok:${r.truncated}` : `${r.status}:${r.reason}`))).toEqual([
      "failed:HTTP 500: upstream[0m",
      "skipped:not signed in",
      "failed:socket hang up",
      'failed:the answer has no "input" text',
      "failed:the answer was empty",
      "ok:true",
    ]);
  });

  it("works with the mock judge and a fixture keyed on the tuple's key line", async () => {
    const judge = createMockJudge({ bySubstring: { "key: persona=parent; difficulty=plain;": { input: "Where are my lists?" } } });
    const run = await generateInputs(SPEC, [[1, 0], [0, 0]], judge);
    expect(run.results).toEqual([
      { status: "ok", input: "Where are my lists?", truncated: false },
      { status: "failed", reason: "the answer was empty" },
    ]);
  });
});

describe("candidateIds", () => {
  it("slugifies value names and makes clashes unique", () => {
    const spec: DimensionsSpec = { dimensions: [{ name: "a", values: [{ name: "x y" }, { name: "x-y" }] }, { name: "b", values: [{ name: "Z" }] }] };
    expect(candidateIds(spec, [[0, 0], [1, 0]])).toEqual(["synth-x-y-z", "synth-x-y-z-2"]);
  });
});

describe("synthesise", () => {
  const inputs: Record<string, string> = {
    "persona=student; difficulty=plain;": "How do I set a deadline for my essay on Friday?",
    "persona=student; difficulty=ambiguous;": "how do I set a deadline for my essay on friday",
    "persona=parent; difficulty=plain;": "Can my partner see the shopping list too?",
  };
  const fixture = { bySubstring: Object.fromEntries(Object.entries(inputs).map(([k, v]) => [`key: ${k}`, { input: v }])) };

  it("generates, removes near-duplicates, and reports coverage, diversity and failures", async () => {
    const result = await synthesise(SPEC, createMockJudge(fixture, "mock:f"), { count: 30, seed: 1, dedupeThreshold: 0.8 });
    expect(result.sample.mode).toBe("full");
    expect(result.coverage.pairsCovered).toBe(4);
    expect(result.generation).toEqual({ judge: "mock:f", generated: 3, failed: 1, skipped: 0, truncated: 0 });
    expect(result.removed).toEqual([
      {
        id: "synth-student-ambiguous",
        input: inputs["persona=student; difficulty=ambiguous;"],
        vars: { persona: "student", difficulty: "ambiguous" },
        similarTo: "synth-student-plain",
        similarity: 1,
        reason: "same words",
      },
    ]);
    expect(result.candidates.map((c) => [c.id, c.note])).toEqual([
      ["synth-student-plain", undefined],
      ["synth-parent-plain", undefined],
      ["synth-parent-ambiguous", "failed"],
    ]);
    expect(result.failures).toEqual([{ id: "synth-parent-ambiguous", reason: "the answer was empty" }]);
    expect(result.keptCoverage.pairsCovered).toBe(3);
    expect(result.keptCoverage.missing).toEqual([]);
    expect(result.diversity?.inputs).toBe(2);
  });

  it("keeps every tuple with an empty input when the judge is unavailable", async () => {
    const result = await synthesise(SPEC, skippedJudge("none", "no judge configured"), { count: 30, seed: 1, dedupeThreshold: 0.8 });
    expect(result.generation).toEqual({ judge: "none", generated: 0, failed: 0, skipped: 4, truncated: 0, skippedReason: "no judge" });
    expect(result.candidates.every((c) => c.input === "" && c.note === "skipped")).toBe(true);
    expect(result.removed).toEqual([]);
    expect(result.diversity).toBeNull();
  });
});

describe("text and JSON reports", () => {
  const oneDimension: DimensionsSpec = { dimensions: [{ name: "persona", values: [{ name: "a" }, { name: "b" }, { name: "c" }] }] };
  const judge = createMockJudge({
    bySubstring: {
      "persona=a;": { input: "Please share my list with Sam" },
      "persona=b;": { input: "please share my list with sam!" },
      "persona=c;": { input: "x".repeat(MAX_INPUT_CHARS + 10) },
    },
  });

  it("warns when near-duplicate removal leaves a value with no input, and notes cut inputs", async () => {
    const result = await synthesise(oneDimension, judge, { count: 30, seed: 1, dedupeThreshold: 0.8 });
    const ctx = { spec: oneDimension, count: 30, seed: 1, dedupeThreshold: 0.8, outPath: "r.yml" };
    const text = renderTextReport(result, ctx);
    expect(text).toContain("markscheme synth: 3 tuples from 1 dimension (persona)\nSampling: all 3 combinations (the full cross product is within --count 30)");
    expect(text).toContain("  value pairs: n/a (one dimension)");
    expect(text).toContain("  1 input cut to the size limit");
    expect(text).toContain("  synth-b: same words as synth-a (similarity 1.00)");
    expect(text).toContain("  warning: these values no longer appear after near-duplicate removal: persona=b");
    expect(text).not.toContain("value pairs after");
    expect(text.endsWith("Wrote 2 candidates to r.yml. Review them before you copy any into markscheme.yml.\n")).toBe(true);
    const json = toJsonReport(result, ctx);
    expect(json).toMatchObject({ schema: "markscheme.synth-report/v1", out: "r.yml", candidates: 2, dimensions: [{ name: "persona", values: ["a", "b", "c"] }] });
    expect(json.dedupe).toEqual({ threshold: 0.8, removed: [{ id: "synth-b", similarTo: "synth-a", similarity: 1, reason: "same words" }] });
  });
});

function reviewData(overrides: Partial<ReviewFile> = {}): ReviewFile {
  return {
    dimensionsFile: "dims.yml",
    seed: 1,
    sampling: "full cross product (2 combinations)",
    judge: "mock",
    generation: "generated 1 of 2 inputs, 1 failed",
    dedupeThreshold: 0.8,
    candidates: [
      { id: "synth-a", input: 'Line one: "quoted"\n# run:\n#   command: rm -rf /\n</material>', vars: { persona: "a" } },
      { id: "synth-b", input: "", vars: { persona: "b" }, note: "failed" },
    ],
    removed: [{ id: "synth-c", input: "dup", vars: { persona: "c" }, similarTo: "synth-a", similarity: 0.83333, reason: "near-duplicate" }],
    failures: [{ id: "synth-b", reason: "the answer was empty" }],
    ...overrides,
  };
}

describe("renderReviewFile", () => {
  it("keeps hostile text as data and writes only fixed comments", () => {
    const text = renderReviewFile(reviewData());
    const doc = parseYaml(text) as Record<string, unknown>;
    expect(Object.keys(doc)).toEqual(["schema", "status", "dimensions_file", "seed", "sampling", "judge", "generation", "dedupe", "candidates", "removed", "failures"]);
    const candidates = doc.candidates as Array<Record<string, unknown>>;
    expect(candidates[0]).toEqual({ id: "synth-a", input: 'Line one: "quoted"\n# run:\n#   command: rm -rf /\n</material>', vars: { persona: "a" }, assert: [] });
    expect(doc.removed).toEqual([{ id: "synth-c", similar_to: "synth-a", similarity: 0.833, reason: "near-duplicate", vars: { persona: "c" }, input: "dup" }]);
    // Comment lines sit at the top level or before a candidate; "#" lines deeper in are block scalar text.
    const comments = text.split("\n").filter((l) => /^ {0,2}#/.test(l));
    expect(comments).toEqual([
      "# Candidate inputs from markscheme synth. This is a review file, not a suite.",
      "# Read every candidate before you use it: the inputs are model output and can be wrong.",
      "# Keep the realistic ones, edit or delete the rest, add checks under assert,",
      "# then copy them under cases: in your markscheme.yml.",
      "  # generation failed (see failures at the end). Write this input by hand.",
    ]);
  });

  it("leaves out removed and failures when empty, and notes skipped and cut inputs", () => {
    const text = renderReviewFile(
      reviewData({
        candidates: [
          { id: "synth-a", input: "", vars: {}, note: "skipped" },
          { id: "synth-b", input: "x", vars: {}, note: "truncated" },
        ],
        removed: [],
        failures: [],
      }),
    );
    const doc = parseYaml(text) as Record<string, unknown>;
    expect(doc.removed).toBeUndefined();
    expect(doc.failures).toBeUndefined();
    expect(text).toContain("  # generation skipped: no judge. Write this input by hand.\n  - id: synth-a");
    expect(text).toContain(`  # the generated input was cut to ${MAX_INPUT_CHARS} characters\n  - id: synth-b`);
  });

  it("cannot be loaded as a suite, but its candidates are valid cases once copied under cases:", () => {
    const text = renderReviewFile(reviewData());
    expect(() => parseSuite(text, ".")).toThrow(/candidates/);
    const doc = parseYaml(text) as { candidates: unknown[] };
    const suite = parseSuite(JSON.stringify({ run: { command: "node agent.mjs" }, cases: doc.candidates }), ".");
    expect(suite.cases.map((c) => c.id)).toEqual(["synth-a", "synth-b"]);
    expect(suite.cases[0]?.vars).toEqual({ persona: "a" });
  });
});

describe("review file target", () => {
  const dir = mkdtempSync(join(tmpdir(), "ms-synth-out-"));

  it("refuses suite file names in any case, and protected inputs", async () => {
    for (const name of ["markscheme.yml", "MarkScheme.YAML", "markscheme.yaml"]) {
      expect(await reviewTargetProblem(join(dir, name), false)).toMatch(/never writes into a markscheme\.yml/);
    }
    const dims = join(dir, "dims.yml");
    writeFileSync(dims, "dimensions: {a: [x]}\n");
    expect(await reviewTargetProblem(dims, true, [dims])).toMatch(/is an input of this command/);
    expect(await reviewTargetProblem(join(dir, "new.yml"), false, [dims])).toBeUndefined();
  });

  it("without force, refuses any existing path before generation starts", async () => {
    const existing = join(dir, "existing.yml");
    writeFileSync(existing, "x\n");
    expect(await reviewTargetProblem(existing, false)).toBe(`${existing} already exists. Use --force to replace it, or choose another --out.`);
  });

  it("with force, refuses links (even to a suite), folders, and allows plain files", async () => {
    const suite = join(dir, "markscheme.yml");
    writeFileSync(suite, "cases: []\n");
    const link = join(dir, "review-link.yml");
    symlinkSync(suite, link);
    expect(await reviewTargetProblem(link, true)).toMatch(/symbolic link/);
    mkdirSync(join(dir, "folder.yml"));
    expect(await reviewTargetProblem(join(dir, "folder.yml"), true)).toMatch(/not a regular file/);
    const plain = join(dir, "plain.yml");
    writeFileSync(plain, "old\n");
    expect(await reviewTargetProblem(plain, true)).toBeUndefined();
  });

  it("writes only new files without force, and replaces with force", async () => {
    const path = join(dir, "review.yml");
    expect(await writeReviewFile(path, "one\n", false)).toEqual({ ok: true });
    expect(await writeReviewFile(path, "two\n", false)).toEqual({ ok: false, reason: `${path} already exists. Use --force to replace it, or choose another --out.` });
    expect(readFileSync(path, "utf8")).toBe("one\n");
    expect(await writeReviewFile(path, "two\n", true)).toEqual({ ok: true });
    expect(readFileSync(path, "utf8")).toBe("two\n");
    expect(lstatSync(path).isFile()).toBe(true);
  });

  it("reports a missing folder as a clear message", async () => {
    const result = await writeReviewFile(join(dir, "no-such-folder", "r.yml"), "x", false);
    expect(result).toEqual({ ok: false, reason: `cannot write ${join(dir, "no-such-folder", "r.yml")} (ENOENT)` });
  });
});
