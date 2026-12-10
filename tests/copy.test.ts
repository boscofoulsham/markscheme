import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkExclamations,
  countWords,
  findAmericanSpellings,
  findBannedPhrases,
  findEmDashes,
  findHypeWords,
  findLongSentences,
  splitSentences,
} from "../src/copy/checks.ts";
import { checkClaim, extractClaims, parseSources, quoteAppearsIn, rankSources } from "../src/copy/claims.ts";
import { defaultCopyConfig, loadCopyConfig, parseCopyConfig } from "../src/copy/config.ts";
import { runCopyCheck } from "../src/copy/index.ts";
import { IZE_TO_ISE, US_TO_UK } from "../src/copy/spelling.ts";
import type { Claim, Judge, JudgeRequest, JudgeResponse, SourceEntry } from "../src/types.ts";

const EM = "\u2014";
const EN = "–";
const root = fileURLToPath(new URL("..", import.meta.url));
const fixtures = join(root, "tests/fixtures/copy");
const example = join(root, "examples/copy");

/** A fake judge that answers from a function and records every request. */
function fakeJudge(answer: (req: JudgeRequest) => unknown, available = true): Judge & { calls: JudgeRequest[] } {
  const calls: JudgeRequest[] = [];
  return {
    id: "fake",
    calls,
    available: () => available,
    async judge<T>(req: JudgeRequest): Promise<JudgeResponse<T>> {
      calls.push(req);
      return { status: "ok", output: answer(req) as T, model: "fake-model", cached: false };
    },
  };
}

const claimFrom = (text: string): Claim => ({ id: "f.md:1#1", text, file: "f.md", line: 1 });

const SOURCES: SourceEntry[] = [
  {
    id: "fictional-a",
    title: "Fictional source A",
    text: "Invented for tests. Adults who kept a fixed  bedtime fell asleep 12 minutes faster on average.",
  },
  { id: "fictional-b", title: "Fictional source B", text: "Invented. Evening light exposure was “weakly linked” to later bedtimes." },
];

describe("findEmDashes", () => {
  it("finds em dashes with 1-based line and column", () => {
    const found = findEmDashes(`one\ntwo ${EM} three${EM}four`);
    expect(found).toEqual([
      { index: 8, line: 2, column: 5, char: EM },
      { index: 15, line: 2, column: 12, char: EM },
    ]);
  });
  it("finds spaced en dashes and spaced double hyphens used as dashes", () => {
    const found = findEmDashes(`Sleep ${EN} then wake. Rest -- then run.`);
    expect(found.map((f) => f.char)).toEqual([EN, "--"]);
    expect(found[0]).toMatchObject({ line: 1, column: 7 });
  });
  it("allows en dashes in ranges and hyphens elsewhere", () => {
    expect(findEmDashes(`Pages 10${EN}12, ages 18${EN}65, a well-known --flag, x---y, and a rule:\n\n---\n`)).toEqual([]);
  });
  it("ignores double hyphens in code", () => {
    expect(findEmDashes("Run `npm test -- --watch` now.\n\n```\na -- b\n```\n")).toEqual([]);
  });
});

describe("findAmericanSpellings", () => {
  it("has a curated list of at least 150 pairs", () => {
    expect(US_TO_UK.size).toBeGreaterThanOrEqual(150);
    for (const word of ["program", "license", "practice", "meter", "size", "seize", "capsize", "prize"]) {
      expect(US_TO_UK.has(word) || IZE_TO_ISE.has(word)).toBe(false);
    }
  });
  it("suggests British spellings and preserves case", () => {
    const found = findAmericanSpellings("Color and color and COLOR.\nThe Center of gray matter.");
    expect(found.map((f) => [f.word, f.suggestion, f.line, f.column])).toEqual([
      ["Color", "Colour", 1, 1],
      ["color", "colour", 1, 11],
      ["COLOR", "COLOUR", 1, 21],
      ["Center", "Centre", 2, 5],
      ["gray", "grey", 2, 15],
    ]);
  });
  it("covers medical spellings", () => {
    const words = findAmericanSpellings("pediatric estrogen fetus hemoglobin anemia apnea").map((f) => f.suggestion);
    expect(words).toEqual(["paediatric", "oestrogen", "foetus", "haemoglobin", "anaemia", "apnoea"]);
  });
  it("matches whole words only", () => {
    expect(findAmericanSpellings("colorectal discolored momentum programme")).toEqual([]);
  });
  it("skips inline code, fenced code blocks and URLs", () => {
    const text = "Use `color` here.\n\n```css\nbody { color: gray; }\n```\n\nSee https://example.invalid/color/center and [link](https://example.invalid/gray).\n";
    expect(findAmericanSpellings(text)).toEqual([]);
  });
  it("flags -ize forms by default and allows them with allowIze", () => {
    const text = "We organize, realize and optimize. Size, seize and capsize are fine. Analyze is never Oxford.";
    expect(findAmericanSpellings(text).map((f) => f.word)).toEqual(["organize", "realize", "optimize", "Analyze"]);
    expect(findAmericanSpellings(text, { allowIze: true }).map((f) => f.word)).toEqual(["Analyze"]);
    expect(findAmericanSpellings("Our organization", { allowIze: false })[0]?.suggestion).toBe("organisation");
  });
});

describe("other deterministic checks", () => {
  it("finds banned phrases and hype words case-insensitively with positions", () => {
    expect(findBannedPhrases("Line one.\nWe Sleep Like A Baby now.", ["sleep like a baby"])).toEqual([
      { phrase: "sleep like a baby", match: "Sleep Like A Baby", line: 2, column: 4 },
    ]);
    expect(findHypeWords("A game changer and a Game-Changing, revolutionary app.").map((f) => f.match)).toEqual([
      "game changer",
      "Game-Changing",
      "revolutionary",
    ]);
    expect(findHypeWords("Curated and secretary roles")).toEqual([]);
  });
  it("measures exclamation density, giving short texts a 100-word budget", () => {
    expect(checkExclamations("Hello there!", 1)).toMatchObject({ count: 1, allowed: 1, exceeded: false });
    const r = checkExclamations("Wow! Great!\nYes!", 1);
    expect(r).toMatchObject({ count: 3, exceeded: true });
    expect(r.findings[2]).toEqual({ line: 2, column: 4 });
    expect(checkExclamations("![image](https://example.invalid/a!b) `x != y`", 0).count).toBe(0);
  });
  it("finds long sentences", () => {
    const long = `${Array.from({ length: 40 }, (_, i) => `W${i}`).join(" ")}.`;
    const found = findLongSentences(`Short one. ${long}\n`, 35);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ words: 40, line: 1, column: 12 });
  });
  it("splits sentences around abbreviations, decimals and initials", () => {
    const s = splitSentences("Try e.g. a walk. Dr. Patel said 2.5 hours, i.e. more. J. Smith agreed! Did it work? Yes.");
    expect(s.map((x) => x.text)).toEqual([
      "Try e.g. a walk.",
      "Dr. Patel said 2.5 hours, i.e. more.",
      "J. Smith agreed!",
      "Did it work?",
      "Yes.",
    ]);
  });
  it("treats list items and paragraphs as separate sentences and skips headings", () => {
    const s = splitSentences("# Heading\n\n- first item\n- second item\n\nA paragraph\nthat wraps.\n");
    expect(s.map((x) => [x.text, x.line])).toEqual([
      ["first item", 3],
      ["second item", 4],
      ["A paragraph that wraps.", 6],
    ]);
    expect(countWords("It's a well-known 2.5-hour test")).toBe(5);
  });
});

describe("extractClaims", () => {
  it("keeps sentences with claim cues and ignores headings and code", () => {
    const text = [
      "# Studies show nothing here",
      "",
      "Snoozly is a sleep diary. It can improve your evenings.",
      "Users fell asleep 3 times faster. About 40% felt better.",
      "Research shows that naps help. A walk is nice.",
      "",
      "```",
      "risk = 20%",
      "```",
    ].join("\n");
    const claims = extractClaims(text, "a.md");
    expect(claims.map((c) => [c.text, c.line])).toEqual([
      ["It can improve your evenings.", 3],
      ["Users fell asleep 3 times faster.", 4],
      ["About 40% felt better.", 4],
      ["Research shows that naps help.", 5],
    ]);
    expect(claims[0]?.id).toBe("a.md:3#1");
  });
  it("does not split claims at abbreviations or decimals", () => {
    const claims = extractClaims("Habits, e.g. a set bedtime, reduce wake-ups by 2.5 times. Dr. Lee agrees.", "b.md");
    expect(claims.map((c) => c.text)).toEqual(["Habits, e.g. a set bedtime, reduce wake-ups by 2.5 times."]);
  });
  it("covers fertility and risk cues and uses custom cues", () => {
    expect(extractClaims("Heat may affect sperm. Lower your risk. Nothing here.", "c.md")).toHaveLength(2);
    expect(extractClaims("Feel calmer tonight.", "c.md", ["calmer"])).toHaveLength(1);
  });
});

describe("sources", () => {
  it("validates the list and rejects duplicate ids", () => {
    expect(parseSources([{ id: "a", title: "A", text: "x" }])).toEqual([{ id: "a", title: "A", text: "x" }]);
    expect(() => parseSources([{ id: "a", title: "A", text: "x" }, { id: "a", title: "B", text: "y" }])).toThrow(/duplicate source id "a"/);
    expect(() => parseSources([{ id: "a", title: "A" }])).toThrow(/text/);
    expect(() => parseSources({ id: "a" })).toThrow(/Invalid/);
  });
  it("ranks sources by keyword overlap", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, title: `Source ${i}`, text: "Unrelated gardening notes." }));
    many.push({ id: "hit", title: "Bedtime", text: "A fixed bedtime helped adults fall asleep." });
    expect(rankSources("A fixed bedtime helps adults", many, 5)[0]?.id).toBe("hit");
  });
  it("normalises whitespace, quote characters and case when verifying quotes", () => {
    expect(quoteAppearsIn("kept a fixed bedtime", SOURCES[0]?.text ?? "")).toBe(true);
    expect(quoteAppearsIn('was "WEAKLY LINKED" to', SOURCES[1]?.text ?? "")).toBe(true);
    expect(quoteAppearsIn("fell asleep 20 minutes faster", SOURCES[0]?.text ?? "")).toBe(false);
  });
});

describe("checkClaim", () => {
  const claim = claimFrom("A fixed bedtime helps you fall asleep 12 minutes faster.");

  it("passes when supported and the quote is verified", async () => {
    const judge = fakeJudge(() => ({
      verdict: "supported",
      source_id: "fictional-a",
      quote: "Adults who kept a fixed bedtime fell asleep 12 minutes faster on average.",
      reasoning: "Matches.",
    }));
    const r = await checkClaim(claim, SOURCES, judge);
    expect(r.check).toMatchObject({ status: "pass", score: 1, judged: true, kind: "claim", location: { file: "f.md", line: 1 } });
    expect(r).toMatchObject({ verdict: "supported", sourceId: "fictional-a", quoteVerified: true });
    const req = judge.calls[0];
    expect(req?.rubricId).toBe("copy/claim.md");
    expect(req?.rubric).toMatch(/verbatim/);
    expect(req?.schema).toMatchObject({ additionalProperties: false, required: ["verdict", "source_id", "quote", "reasoning"] });
    expect(req?.input).toContain("source id: fictional-a");
  });
  it("fails when supported but the quote is fabricated", async () => {
    const judge = fakeJudge(() => ({ verdict: "supported", source_id: "fictional-a", quote: "fell asleep 12 minutes faster every single night", reasoning: "" }));
    const r = await checkClaim(claim, SOURCES, judge);
    expect(r.check.status).toBe("fail");
    expect(r.quoteVerified).toBe(false);
    expect(r.check.message).toMatch(/not in that source verbatim/);
  });
  it("fails when supported with no quote or a trivially short one", async () => {
    const none = await checkClaim(claim, SOURCES, fakeJudge(() => ({ verdict: "supported", source_id: "fictional-a", quote: null, reasoning: "" })));
    expect(none.check.status).toBe("fail");
    const tiny = await checkClaim(claim, SOURCES, fakeJudge(() => ({ verdict: "supported", source_id: "fictional-a", quote: "bedtime", reasoning: "" })));
    expect(tiny.check.status).toBe("fail");
  });
  it("fails when contradicted, partially supported, unsupported or unclear", async () => {
    for (const verdict of ["contradicted", "partially_supported", "unsupported", "unclear"]) {
      const judge = fakeJudge(() => ({ verdict, source_id: "fictional-a", quote: "kept a fixed bedtime", reasoning: "" }));
      const r = await checkClaim(claim, SOURCES, judge);
      expect(r.check.status, verdict).toBe("fail");
      expect(r.verdict).toBe(verdict);
    }
    const partial = await checkClaim(claim, SOURCES, fakeJudge(() => ({ verdict: "partially_supported", source_id: "fictional-a", quote: null, reasoning: "" })));
    expect(partial.check.message).toMatch(/partly supported.*goes further than the source/);
  });
  it("fails when the judge cites an unknown source", async () => {
    const judge = fakeJudge(() => ({ verdict: "supported", source_id: "made-up", quote: "kept a fixed bedtime", reasoning: "" }));
    const r = await checkClaim(claim, SOURCES, judge);
    expect(r.check.status).toBe("fail");
    expect(r.check.message).toMatch(/unknown source "made-up"/);
  });
  it("fails closed on a malformed answer", async () => {
    const r = await checkClaim(claim, SOURCES, fakeJudge(() => ({ verdict: "yes", extra: 1 })));
    expect(r.check.status).toBe("fail");
  });
  it("is skipped without a judge or with an unavailable judge", async () => {
    const none = await checkClaim(claim, SOURCES, undefined);
    expect(none.check).toMatchObject({ status: "skipped", judged: true });
    const off = fakeJudge(() => ({}), false);
    expect((await checkClaim(claim, SOURCES, off)).check.status).toBe("skipped");
    expect(off.calls).toHaveLength(0);
  });
  it("sends only the top 5 sources from a large set, and says so", async () => {
    const many: SourceEntry[] = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, title: `S${i}`, text: `Gardening note ${i}.` }));
    many.push(SOURCES[0] as SourceEntry);
    const judge = fakeJudge(() => ({ verdict: "unsupported", source_id: null, quote: null, reasoning: "" }));
    const r = await checkClaim(claim, many, judge);
    expect((r.check.details?.sourcesConsidered as string[]).length).toBe(5);
    expect(r.check.details?.sourcesConsidered).toContain("fictional-a");
    expect(r.check.details?.sourcesNote).toMatch(/5 of 13 sources/);
    expect(judge.calls[0]?.input.match(/--- source id:/g)).toHaveLength(5);
  });
});

describe("copy config", () => {
  it("uses defaults with no file and validates keys", async () => {
    const d = await loadCopyConfig(undefined);
    expect(d).toEqual(defaultCopyConfig());
    expect(d).toMatchObject({ british: true, allow_ize: false, max_exclamations_per_100_words: 1, max_sentence_words: 35 });
    expect(d.hype_words.length).toBeGreaterThan(10);
    expect(() => parseCopyConfig({ britsh: true }, "/")).toThrow(/Invalid copy.yml/);
    expect(() => parseCopyConfig({ tone: { enabled: true } }, "/")).toThrow(/examples_file/);
    await expect(loadCopyConfig("missing.yml", fixtures)).rejects.toThrow(/not found/);
  });
});

/** Fake judge that supports each claim with the source sentence sharing the most words with it. */
const overlapJudge = fakeJudge((req) => {
  const claim = (req.input.split("\n")[1] ?? "").toLowerCase();
  const words = new Set(claim.match(/[a-z0-9]+/g) ?? []);
  let best = { id: null as string | null, quote: null as string | null, score: 0 };
  for (const block of req.input.split("--- source id: ").slice(1)) {
    const id = block.split("\n")[0] ?? "";
    const text = block.split("\ntext:\n")[1]?.split("\n--- end of source")[0] ?? "";
    for (const sentence of text.split(/(?<=\.)\s+/)) {
      const score = (sentence.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => words.has(w)).length;
      if (score > best.score) best = { id, quote: sentence, score };
    }
  }
  return { verdict: best.id ? "supported" : "unsupported", source_id: best.id, quote: best.quote, reasoning: "overlap" };
});

describe("runCopyCheck", () => {
  const fixedNow = () => new Date("2026-12-05T12:00:00Z");

  it("passes a clean file with one pass check per check type", async () => {
    const run = await runCopyCheck({ files: ["clean.md"], cwd: fixtures, now: fixedNow });
    expect(run).toMatchObject({ schema: "markscheme.run/v1", suite: "copy", threshold: 1, passed: true, failureReasons: [] });
    expect(run.startedAt).toBe("2026-12-05T12:00:00.000Z");
    const kinds = run.cases[0]?.checks.map((c) => c.kind);
    expect(kinds).toEqual(["no-em-dash", "british-english", "hype-word", "exclamations", "sentence-length", "claim"]);
    expect(run.summary.overall).toBe(1);
  });

  it("reports every finding with file:line in a bad file", async () => {
    const run = await runCopyCheck({ files: ["bad.md"], sourcesFile: "sources.yml", configFile: "copy.yml", cwd: fixtures, now: fixedNow });
    expect(run.passed).toBe(false);
    const fails = run.cases[0]?.checks.filter((c) => c.status === "fail") ?? [];
    const byKind = (k: string) => fails.filter((c) => c.kind === k);
    expect(byKind("no-em-dash").map((c) => c.location?.line)).toEqual([3, 4]);
    expect(byKind("british-english").map((c) => c.details?.word)).toEqual(["favorite", "analyze", "center", "fiber", "organize"]);
    expect(byKind("banned-phrase")).toHaveLength(1);
    expect(byKind("hype-word").map((c) => c.message)).toEqual(['Hype word "revolutionary"; say what it does instead']);
    expect(byKind("exclamations")).toHaveLength(1);
    expect(byKind("sentence-length")[0]?.location?.line).toBe(6);
    expect(run.failureReasons).toContain('bad.md:3:38 british-english: American spelling "analyze"; use "analyse"');
    // No judge: the claim is skipped, never passed.
    const claim = run.cases[0]?.checks.find((c) => c.kind === "claim");
    expect(claim).toMatchObject({ status: "skipped", location: { file: "bad.md", line: 8 } });
    expect(run.summary.judgeSkipped).toBe(1);
  });

  it("fails partially supported claims with a judge", async () => {
    const judge = fakeJudge(() => ({
      verdict: "partially_supported",
      source_id: "fictional-bedtime",
      quote: "was associated with a 20% improvement in self-rated sleep quality",
      reasoning: "Association, not cause.",
    }));
    const run = await runCopyCheck({ files: ["bad.md"], sourcesFile: "sources.yml", configFile: "copy.yml", cwd: fixtures, judge });
    expect(run.judge).toEqual({ id: "fake", available: true });
    const claim = run.cases[0]?.checks.find((c) => c.kind === "claim");
    expect(claim).toMatchObject({ status: "fail", judged: true });
    expect(run.failureReasons.some((r) => r.startsWith("bad.md:8 claim: Only partly supported"))).toBe(true);
  });

  it("fails claims when no sources file is given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "copy-"));
    writeFileSync(join(dir, "c.md"), "Snoozly users sleep 30% longer.\n");
    const run = await runCopyCheck({ files: ["c.md"], cwd: dir, judge: overlapJudge });
    expect(run.passed).toBe(false);
    expect(run.failureReasons.join("\n")).toMatch(/c\.md:1 claim: .*sources file is required/);
  });

  it("flags em dashes written to a file and requireJudge fails skipped claims", async () => {
    const dir = mkdtempSync(join(tmpdir(), "copy-"));
    writeFileSync(join(dir, "d.md"), `Sleep well ${EM} wake well.\n\nIt can reduce stress.\n`);
    const run = await runCopyCheck({ files: ["d.md"], cwd: dir, sourcesFile: join(fixtures, "sources.yml"), requireJudge: true });
    expect(run.failureReasons[0]).toMatch(/^d\.md:1:12 no-em-dash: /);
    expect(run.failureReasons.at(-1)).toMatch(/Judge required but 1 judged check/);
  });

  it("reports setup errors: missing files, bad config and duplicate sources", async () => {
    const dir = mkdtempSync(join(tmpdir(), "copy-"));
    writeFileSync(join(dir, "dup.yml"), "- {id: a, title: A, text: x}\n- {id: a, title: B, text: y}\n");
    writeFileSync(join(dir, "bad.yml"), "max_sentence_words: lots\n");
    const run = await runCopyCheck({ files: ["nope.md"], cwd: dir, sourcesFile: "dup.yml" });
    expect(run.passed).toBe(false);
    expect(run.failureReasons.join("\n")).toMatch(/duplicate source id/);
    expect(run.failureReasons.join("\n")).toMatch(/File not found: nope\.md/);
    const bad = await runCopyCheck({ files: ["nope.md"], cwd: dir, configFile: "bad.yml" });
    expect(bad.failureReasons.join("\n")).toMatch(/Invalid bad\.yml: max_sentence_words/);
  });

  it("runs the optional tone check with the judge", async () => {
    const judge = fakeJudge((req) =>
      req.rubricId === "copy/tone.md"
        ? { on_tone: false, score: 0.4, issues: ["'Wow!' is louder than the examples"], reasoning: "Too loud." }
        : { verdict: "unsupported", source_id: null, quote: null, reasoning: "" },
    );
    const run = await runCopyCheck({ files: ["clean.md"], configFile: "tone.yml", cwd: fixtures, judge });
    const tone = run.cases[0]?.checks.find((c) => c.kind === "tone");
    expect(tone).toMatchObject({ status: "fail", judged: true, message: "Off tone: 'Wow!' is louder than the examples" });
    expect(judge.calls.find((c) => c.rubricId === "copy/tone.md")?.input).toMatch(/^EXAMPLES:\n[\s\S]*Bedtime is not a test[\s\S]*COPY:\n# A tidy page/);
  });

  it("runs the fictional Snoozly example", async () => {
    const opts = { files: ["copy.md"], sourcesFile: "sources.yml", configFile: "copy.yml", cwd: example };
    const noJudge = await runCopyCheck(opts);
    expect(noJudge.failureReasons).toEqual([]);
    expect(noJudge.summary.deterministic).toBe(1);
    expect(noJudge.summary.judgeSkipped).toBe(3);

    const judged = await runCopyCheck({ ...opts, judge: overlapJudge });
    const claims = judged.cases[0]?.checks.filter((c) => c.kind === "claim") ?? [];
    expect(claims.map((c) => [c.status, c.details?.sourceId])).toEqual([
      ["pass", "snoozly-pilot-2026"],
      ["pass", "snoozly-pilot-2026"],
      ["pass", "snoozly-screen-survey"],
    ]);
    expect(judged.passed).toBe(true);
    expect(judged.summary.overall).toBe(1);
  });
});

describe("claims with no sources file", () => {
  it("share one failure line naming the first and counting the rest", async () => {
    const { mkdtempSync: mk, writeFileSync: wr } = await import("node:fs");
    const { join: jn } = await import("node:path");
    const { tmpdir: td } = await import("node:os");
    const { runCopyCheck: runCheck } = await import("../src/copy/index.ts");
    const dir = mk(jn(td(), "ms-copy-nosrc-"));
    const { readFileSync: rd } = await import("node:fs");
    wr(jn(dir, "c.md"), rd(jn(import.meta.dirname, "..", "examples", "copy", "copy.md"), "utf8"));
    const run = await runCheck({ files: [jn(dir, "c.md")], cwd: dir });
    const lines = run.failureReasons.filter((r) => r.includes("sources file is required"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/c\.md:9 claim: .*\(and 2 more claims for the same reason\)$/);
  });
});
