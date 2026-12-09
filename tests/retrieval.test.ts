import { describe, expect, it } from "vitest";
import { ConfigError, parseSuite } from "../src/config.ts";
import { evaluateRetrieval, parseRetrievalOutput, retrievalScores, summariseRetrieval } from "../src/assertions/retrieval.ts";
import { runSuite } from "../src/runner.ts";
import type { CheckResult, RetrievalMetric, RetrievalSpec } from "../src/types.ts";

const ALL: RetrievalMetric[] = ["recall_at_k", "mrr", "ndcg_at_k"];
const spec = (over: Partial<RetrievalSpec> & { expected: string[] }): RetrievalSpec => ({
  k: 10,
  metrics: [...ALL],
  min: { recall_at_k: 0.5, mrr: 0.5, ndcg_at_k: 0.5 },
  ...over,
});
const out = (...ids: string[]) => JSON.stringify({ results: ids.map((id) => ({ id })) });

describe("retrievalScores (hand-computed vectors)", () => {
  const cases: Array<[string, string[], string[], number, [number, number, number]]> = [
    ["A", ["d3", "d1", "d7", "d2", "d9"], ["d1", "d2", "d4"], 5, [0.6667, 0.5, 0.4982]],
    ["B", ["a"], ["a"], 3, [1, 1, 1]],
    ["C", ["x", "y", "z"], ["a"], 3, [0, 0, 0]],
    ["D (MRR not cut at k)", ["b", "c", "d", "e", "f", "g", "a"], ["a"], 5, [0, 0.1429, 0]],
    ["E (duplicates dropped)", ["a", "a", "b"], ["a", "b"], 2, [1, 1, 1]],
    ["F", ["a"], ["a", "b"], 10, [0.5, 1, 0.6131]],
    ["G (empty)", [], ["a"], 5, [0, 0, 0]],
  ];
  for (const [name, ranked, relevant, k, [r, m, n]] of cases) {
    it(name, () => {
      const s = retrievalScores(ranked, relevant, k);
      expect(s.recall_at_k).toBeCloseTo(r, 4);
      expect(s.mrr).toBeCloseTo(m, 4);
      expect(s.ndcg_at_k).toBeCloseTo(n, 4);
    });
  }

  it("drops duplicates keeping the first occurrence, so a repeat does not push others down", () => {
    const s = retrievalScores(["x", "x", "x", "a"], ["a"], 2);
    expect(s.recall_at_k).toBe(1);
    expect(s.mrr).toBeCloseTo(0.5, 6);
  });

  it("compares ids exactly: case and whitespace matter", () => {
    expect(retrievalScores(["A", " a"], ["a"], 5)).toEqual({ recall_at_k: 0, mrr: 0, ndcg_at_k: 0 });
  });

  it("returns zeros for no relevant ids or a k below 1 instead of dividing by zero", () => {
    expect(retrievalScores(["a"], [], 5)).toEqual({ recall_at_k: 0, mrr: 0, ndcg_at_k: 0 });
    expect(retrievalScores(["a"], ["a"], 0)).toEqual({ recall_at_k: 0, mrr: 0, ndcg_at_k: 0 });
  });

  it("caps IDCG at k when more ids are relevant than k", () => {
    const s = retrievalScores(["a", "b"], ["a", "b", "c", "d"], 2);
    expect(s.recall_at_k).toBe(0.5);
    expect(s.ndcg_at_k).toBeCloseTo(1, 6);
  });
});

describe("parseRetrievalOutput", () => {
  it("reads ids in order and ignores extra fields", () => {
    const r = parseRetrievalOutput(JSON.stringify({ results: [{ id: "a", score: 0.9, text: "x" }, { id: "b" }], extra: 1 }));
    expect(r).toEqual({ ok: true, ids: ["a", "b"] });
  });

  it("keeps ids exactly, without trimming", () => {
    expect(parseRetrievalOutput(out(" a "))).toEqual({ ok: true, ids: [" a "] });
  });

  it("accepts an empty results list", () => {
    expect(parseRetrievalOutput('{"results":[]}')).toEqual({ ok: true, ids: [] });
  });

  it("reads the last non-empty line when logs come before it", () => {
    const stdout = `loading index...\nwarn: slow\n${out("a", "b")}\n\n`;
    expect(parseRetrievalOutput(stdout)).toEqual({ ok: true, ids: ["a", "b"] });
  });

  it("does not guess: logs after the result, or a JSON log line last, fail with a clear reason", () => {
    const after = parseRetrievalOutput(`${out("a")}\ndone in 12ms\n`);
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.reason).toMatch(/whole output or as the last line/);
    const jsonLog = parseRetrievalOutput(`${out("a")}\n{"level":"info","msg":"finished"}\n`);
    expect(jsonLog.ok).toBe(false);
    if (!jsonLog.ok) expect(jsonLog.reason).toMatch(/last line is JSON but has no "results" array/);
  });

  it("accepts pretty-printed JSON of any size as the whole output, but not after log lines", () => {
    const five = { results: ["a", "b", "c", "d", "e"].map((id) => ({ id })) };
    expect(parseRetrievalOutput(JSON.stringify(five, null, 2))).toEqual({ ok: true, ids: ["a", "b", "c", "d", "e"] });
    expect(parseRetrievalOutput(JSON.stringify(five, null, 4))).toEqual({ ok: true, ids: ["a", "b", "c", "d", "e"] });
    expect(parseRetrievalOutput(`loading...\n${JSON.stringify(five, null, 2)}`).ok).toBe(false);
  });

  it("stays fast on hostile output near the 10 MB stdout cap (at most two parses)", () => {
    const hostile = ["{x}\n".repeat(2_500_000), '{"results":[x}\n'.repeat(650_000), "[".repeat(5_000_000) + "]".repeat(5_000_000)];
    for (const stdout of hostile) {
      const started = performance.now();
      expect(parseRetrievalOutput(stdout).ok).toBe(false);
      // Generous budget so slow or busy CI machines do not flake (a run took 2.6 s); quadratic parsing took tens of seconds.
      expect(performance.now() - started).toBeLessThan(10_000);
    }
  }, 30_000);

  it("accepts pretty-printed JSON over several lines", () => {
    expect(parseRetrievalOutput(JSON.stringify({ results: [{ id: "a" }] }, null, 2))).toEqual({ ok: true, ids: ["a"] });
  });

  const bad: Array<[string, string, RegExp]> = [
    ["empty output", "  \n", /empty/],
    ["garbage", "not json at all", /no result found/],
    ["results is a string", '{"results":"x"}', /"results" array/],
    ["missing results", '{"hits":[]}', /"results" array/],
    ["top-level array", '[{"id":"a"}]', /"results" array/],
    ["null", "null", /"results" array/],
    ["numeric id", '{"results":[{"id":3}]}', /results\[0\]\.id must be a string \(got number\)/],
    ["missing id on second result", '{"results":[{"id":"a"},{"text":"x"}]}', /results\[1\]/],
    ["result is not an object", '{"results":["a"]}', /results\[0\]/],
    ["null result", '{"results":[null]}', /results\[0\]/],
  ];
  for (const [name, stdout, re] of bad) {
    it(`rejects ${name}`, () => {
      const r = parseRetrievalOutput(stdout);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(re);
    });
  }
});

describe("evaluateRetrieval", () => {
  it("scores vector A with the contract details and message", () => {
    const v = evaluateRetrieval(spec({ expected: ["d1", "d2", "d4"], k: 5 }), out("d3", "d1", "d7", "d2", "d9"));
    expect(v.status).toBe("fail");
    expect(v.message).toBe("recall@5 0.667, MRR 0.500, nDCG@5 0.498 (min 0.5): below minimum for nDCG@5");
    expect(v.score).toBeCloseTo((0.6667 + 0.5 + 0.4982) / 3, 4);
    expect(v.details).toMatchObject({
      k: 5,
      scored: ALL,
      min: { recall_at_k: 0.5, mrr: 0.5, ndcg_at_k: 0.5 },
      retrieved: ["d3", "d1", "d7", "d2", "d9"],
      relevant: ["d1", "d2", "d4"],
      hits: ["d1", "d2"],
      firstRelevantRank: 2,
    });
    const m = (v.details as { metrics: Record<string, number> }).metrics;
    expect(m.recall_at_k).toBeCloseTo(0.6667, 4);
    expect(m.mrr).toBeCloseTo(0.5, 4);
    expect(m.ndcg_at_k).toBeCloseTo(0.4982, 4);
  });

  it("passes with a meets-every-minimum message", () => {
    const v = evaluateRetrieval(spec({ expected: ["a"], k: 3 }), out("a"));
    expect(v).toMatchObject({ status: "pass", score: 1, message: "recall@3 1.000, MRR 1.000, nDCG@3 1.000 (min 0.5): meets every minimum" });
    expect(v.details).toMatchObject({ hits: ["a"], firstRelevantRank: 1 });
  });

  it("vector G: empty results fail with score 0 but still report details", () => {
    const v = evaluateRetrieval(spec({ expected: ["a"] }), '{"results":[]}');
    expect(v.status).toBe("fail");
    expect(v.score).toBe(0);
    expect(v.details).toMatchObject({ retrieved: [], hits: [], firstRelevantRank: null });
  });

  it("reports firstRelevantRank beyond k and an empty hits list", () => {
    const v = evaluateRetrieval(spec({ expected: ["a"], k: 5 }), out("b", "c", "d", "e", "f", "g", "a"));
    expect(v.details).toMatchObject({ firstRelevantRank: 7, hits: [], retrieved: ["b", "c", "d", "e", "f"] });
    expect((v.details as { metrics: { mrr: number } }).metrics.mrr).toBeCloseTo(0.1429, 4);
  });

  it("deduplicates the ranked list and the expected list", () => {
    const v = evaluateRetrieval(spec({ expected: ["a", "b", "a"], k: 2 }), out("a", "a", "b"));
    expect(v.status).toBe("pass");
    expect(v.score).toBeCloseTo(1, 6);
    expect(v.details).toMatchObject({ relevant: ["a", "b"], retrieved: ["a", "b"] });
  });

  it("caps the retrieved list at 20 entries", () => {
    const ids = Array.from({ length: 30 }, (_, i) => `id${i}`);
    const v = evaluateRetrieval(spec({ expected: ["id25"], k: 30 }), out(...ids));
    expect((v.details as { retrieved: string[] }).retrieved).toEqual(ids.slice(0, 20));
    expect(v.details).toMatchObject({ hits: ["id25"], firstRelevantRank: 26 });
  });

  it("scores only the listed metrics but computes all three", () => {
    const v = evaluateRetrieval(spec({ expected: ["d1", "d2", "d4"], k: 5, metrics: ["mrr"], min: { recall_at_k: 0.5, mrr: 0.5, ndcg_at_k: 0.5 } }), out("d3", "d1", "d7", "d2", "d9"));
    expect(v.status).toBe("pass");
    expect(v.score).toBeCloseTo(0.5, 6);
    expect(v.details).toMatchObject({ scored: ["mrr"] });
    expect((v.details as { metrics: Record<string, number> }).metrics.recall_at_k).toBeCloseTo(0.6667, 4);
  });

  it("does not fail on an unlisted metric that is below its minimum", () => {
    const v = evaluateRetrieval(spec({ expected: ["a", "b"], k: 5, metrics: ["mrr"] }), out("a"));
    expect(v.status).toBe("pass");
  });

  it("applies per-metric minimums and names every failing metric", () => {
    const s = spec({ expected: ["d1", "d2", "d4"], k: 5, metrics: ["recall_at_k", "mrr"], min: { recall_at_k: 0.9, mrr: 0.4, ndcg_at_k: 0 } });
    const v = evaluateRetrieval(s, out("d3", "d1", "d7", "d2", "d9"));
    expect(v.status).toBe("fail");
    expect(v.message).toBe("recall@5 0.667, MRR 0.500, nDCG@5 0.498 (not scored) (min recall@5 0.9, MRR 0.4): below minimum for recall@5");
  });

  it("passes when a metric is exactly equal to its minimum", () => {
    const v = evaluateRetrieval(spec({ expected: ["a", "b"], k: 10, metrics: ["recall_at_k"], min: { recall_at_k: 0.5, mrr: 0, ndcg_at_k: 0 } }), out("a"));
    expect(v.status).toBe("pass");
    const below = evaluateRetrieval(spec({ expected: ["a", "b"], k: 10, metrics: ["recall_at_k"], min: { recall_at_k: 0.51, mrr: 0, ndcg_at_k: 0 } }), out("a"));
    expect(below.status).toBe("fail");
  });

  it("tolerates floating point noise at the boundary", () => {
    const third = 1 / 3;
    const v = evaluateRetrieval(spec({ expected: ["a", "b", "c"], metrics: ["recall_at_k"], min: { recall_at_k: third, mrr: 0, ndcg_at_k: 0 } }), out("a"));
    expect(v.status).toBe("pass");
  });

  it("fails with score 0 and a clear message when the output cannot be used", () => {
    for (const stdout of ["garbage", '{"results":"x"}', '{"results":[{"id":3}]}', ""]) {
      const v = evaluateRetrieval(spec({ expected: ["a"] }), stdout);
      expect(v.status).toBe("fail");
      expect(v.score).toBe(0);
      expect(v.message).toMatch(/^retrieval: /);
      expect(v.details).toMatchObject({ k: 10, metrics: { recall_at_k: 0, mrr: 0, ndcg_at_k: 0 }, retrieved: [], relevant: ["a"], hits: [], firstRelevantRank: null });
      expect(v.details?.parseError).toEqual(expect.any(String));
    }
  });

  it("uses the last line when the agent logs before the JSON", () => {
    const v = evaluateRetrieval(spec({ expected: ["a"], k: 3 }), `starting\nindexed 12 docs\n${out("a")}\n`);
    expect(v.status).toBe("pass");
  });
});

describe("details for very long ids", () => {
  it("shortens listed ids by code point without splitting a surrogate pair, but compares in full", () => {
    const emoji = "\u{1F600}";
    const long = emoji.repeat(300);
    const spec: RetrievalSpec = { expected: [long], k: 5, metrics: ["recall_at_k"], min: { recall_at_k: 0.5, mrr: 0.5, ndcg_at_k: 0.5 } };
    const v = evaluateRetrieval(spec, out(long));
    expect(v.status).toBe("pass");
    const listedId = (v.details?.hits as string[])[0] as string;
    expect(Array.from(listedId.replace(/\.\.\.$/, ""))).toHaveLength(200);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(listedId)).toBe(false);
  });
});

describe("summariseRetrieval", () => {
  const check = (over: Partial<CheckResult> & { metrics?: Record<string, number>; k?: number }): CheckResult => ({
    id: "c",
    kind: "retrieval",
    status: "pass",
    score: 1,
    weight: 1,
    judged: false,
    message: "",
    details: { k: over.k ?? 5, metrics: over.metrics ?? { recall_at_k: 1, mrr: 1, ndcg_at_k: 1 } },
    ...(over.status ? { status: over.status } : {}),
    ...(over.kind ? { kind: over.kind } : {}),
  });

  it("is undefined when there are no retrieval checks", () => {
    expect(summariseRetrieval([])).toBeUndefined();
    expect(summariseRetrieval([check({ kind: "contains" })])).toBeUndefined();
  });

  it("is undefined when every retrieval check was skipped", () => {
    expect(summariseRetrieval([check({ status: "skipped" }), check({ status: "skipped" })])).toBeUndefined();
  });

  it("counts errored checks (timeouts, crashes) as zero so they cannot flatter the means", () => {
    const timedOut: CheckResult = { id: "t", kind: "retrieval", status: "error", score: 0, weight: 1, judged: false, message: "command timed out" };
    const s = summariseRetrieval([check({ metrics: { recall_at_k: 1, mrr: 1, ndcg_at_k: 1 } }), timedOut]);
    expect(s).toEqual({ checks: 2, errored: 1, k: 5, recall_at_k: 0.5, mrr: 0.5, ndcg_at_k: 0.5 });
  });

  it("averages the three metrics over pass and fail checks", () => {
    const s = summariseRetrieval([
      check({ metrics: { recall_at_k: 1, mrr: 1, ndcg_at_k: 1 } }),
      check({ status: "fail", metrics: { recall_at_k: 0.5, mrr: 0, ndcg_at_k: 0.25 } }),
    ]);
    expect(s).toEqual({ checks: 2, errored: 0, k: 5, recall_at_k: 0.75, mrr: 0.5, ndcg_at_k: 0.625 });
  });

  it("reports k as null when cases differ", () => {
    expect(summariseRetrieval([check({ k: 5 }), check({ k: 10 })])?.k).toBeNull();
  });

  it("excludes skipped checks and other kinds from the means", () => {
    const s = summariseRetrieval([
      check({ metrics: { recall_at_k: 1, mrr: 1, ndcg_at_k: 1 } }),
      check({ status: "skipped", metrics: { recall_at_k: 0, mrr: 0, ndcg_at_k: 0 } }),
      check({ kind: "contains", metrics: { recall_at_k: 0, mrr: 0, ndcg_at_k: 0 } }),
    ]);
    expect(s).toEqual({ checks: 1, errored: 0, k: 5, recall_at_k: 1, mrr: 1, ndcg_at_k: 1 });
  });

  it("counts a check with missing details as zero", () => {
    const c: CheckResult = { id: "c", kind: "retrieval", status: "fail", score: 0, weight: 1, judged: false, message: "retrieval: bad" };
    expect(summariseRetrieval([c])).toEqual({ checks: 1, errored: 0, k: null, recall_at_k: 0, mrr: 0, ndcg_at_k: 0 });
  });
});

describe("retrieval config", () => {
  const parse = (assertYaml: string) => parseSuite(`run: { command: "true" }\ncases:\n  - id: c\n    assert:\n${assertYaml}\n`, ".");
  const specOf = (c: ReturnType<typeof parseSuite>) => c.cases[0]!.assert[0]!.value as RetrievalSpec;
  const issues = (assertYaml: string): string[] => {
    try {
      parse(assertYaml);
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      return (err as ConfigError).issues;
    }
    throw new Error("expected a ConfigError");
  };

  it("applies defaults: k 10, min 0.5, all three metrics", () => {
    const s = specOf(parse("      - { type: retrieval, expected: [a, b] }"));
    expect(s).toEqual({ expected: ["a", "b"], k: 10, metrics: ALL, min: { recall_at_k: 0.5, mrr: 0.5, ndcg_at_k: 0.5 } });
  });

  it("reads the list form with k and min, and dedupes expected and metrics", () => {
    const s = specOf(parse("      - { type: retrieval, expected: [a, b, a], k: 5, metrics: [mrr, recall_at_k, mrr], min: 0.7 }"));
    expect(s).toEqual({ expected: ["a", "b"], k: 5, metrics: ["mrr", "recall_at_k"], min: { recall_at_k: 0.7, mrr: 0.7, ndcg_at_k: 0.7 } });
  });

  it("reads the map form: listed metrics only, with their own minimums", () => {
    const s = specOf(parse("      - type: retrieval\n        expected: [a]\n        metrics: { recall_at_k: 0.9, ndcg_at_k: 0.6 }"));
    expect(s.metrics).toEqual(["recall_at_k", "ndcg_at_k"]);
    expect(s.min.recall_at_k).toBe(0.9);
    expect(s.min.ndcg_at_k).toBe(0.6);
  });

  it("refuses numeric expected ids instead of converting them (007 would silently become 7)", () => {
    expect(issues("      - { type: retrieval, expected: [007, b] }").join("\n")).toMatch(/quote numeric ids/);
    expect(specOf(parse("      - { type: retrieval, expected: ['007'] }")).expected).toEqual(["007"]);
  });

  it("names the problem for bad metric names and minimums", () => {
    expect(issues("      - { type: retrieval, expected: [a], metrics: [precision] }").join("\n")).toMatch(/unknown metric "precision"/);
    expect(issues("      - { type: retrieval, expected: [a], metrics: { precision: 0.5 } }").join("\n")).toMatch(/unknown metric "precision"/);
    expect(issues("      - { type: retrieval, expected: [a], metrics: { mrr: 2 } }").join("\n")).toMatch(/mrr: expected a minimum between 0 and 1/);
    expect(issues("      - { type: retrieval, expected: [a], metrics: mrr }").join("\n")).toMatch(/expected a list of metrics or a map/);
  });

  it("rejects an empty metrics map", () => {
    expect(issues("      - { type: retrieval, expected: [a], metrics: {} }").join("\n")).toMatch(/at least one metric/);
  });

  it("rejects a missing expected", () => {
    expect(issues("      - { type: retrieval }").join("\n")).toMatch(/expected.*non-empty list/);
  });

  it("rejects an empty expected list and empty ids", () => {
    expect(issues("      - { type: retrieval, expected: [] }").join("\n")).toMatch(/non-empty list/);
    expect(issues("      - { type: retrieval, expected: ['a', ''] }").join("\n")).toMatch(/ids must not be empty/);
  });

  it("rejects expected on a non-retrieval assertion", () => {
    expect(issues("      - { type: contains, value: x, expected: [a] }").join("\n")).toMatch(/"expected" is only used by "retrieval"/);
  });

  it("rejects min together with a metrics map", () => {
    expect(issues("      - { type: retrieval, expected: [a], metrics: { mrr: 0.5 }, min: 0.4 }").join("\n")).toMatch(/not both/);
  });

  it("rejects an unknown metric name in either form", () => {
    expect(issues("      - { type: retrieval, expected: [a], metrics: [precision] }").length).toBeGreaterThan(0);
    expect(issues("      - { type: retrieval, expected: [a], metrics: { precision: 0.5 } }").length).toBeGreaterThan(0);
  });

  it("rejects bad k and min values", () => {
    expect(issues("      - { type: retrieval, expected: [a], k: 0 }").join("\n")).toMatch(/more than 0/);
    expect(issues("      - { type: retrieval, expected: [a], k: 2.5 }").join("\n")).toMatch(/whole number/);
    expect(issues("      - { type: retrieval, expected: [a], min: 1.5 }").join("\n")).toMatch(/between 0 and 1/);
  });
});

describe("retrieval end to end (runSuite)", () => {
  const retrievalCase = (id: string, output: string, expected: string[], k = 5) => ({
    id,
    input: "q",
    output,
    assert: [{ type: "retrieval" as const, value: spec({ expected, k }) }],
  });

  it("adds run.retrieval with the mean metrics over cases", async () => {
    const run = await runSuite({
      version: 1,
      name: "ret",
      threshold: 0.5,
      cases: [retrievalCase("perfect", out("a"), ["a"]), retrievalCase("half", out("x", "a"), ["a", "b"])],
    }, { cwd: "." });
    const c = run.cases.map((x) => x.checks[0]!);
    expect(c.map((x) => x.kind)).toEqual(["retrieval", "retrieval"]);
    expect(run.retrieval).toBeDefined();
    expect(run.retrieval!.checks).toBe(2);
    expect(run.retrieval!.k).toBe(5);
    expect(run.retrieval!.recall_at_k).toBeCloseTo(0.75, 6);
    expect(run.retrieval!.mrr).toBeCloseTo(0.75, 6);
    expect(run.retrieval!.ndcg_at_k).toBeCloseTo((1 + (1 / Math.log2(3)) / (1 + 1 / Math.log2(3))) / 2, 6);
    expect(run.summary.deterministic).toBeCloseTo((1 + (c[1]!.score)) / 2, 6);
  });

  it("counts a bad agent output as a failed check without breaking the run", async () => {
    const run = await runSuite({ version: 1, name: "ret", threshold: 0.5, cases: [retrievalCase("bad", "oops", ["a"])] }, { cwd: "." });
    expect(run.cases[0]!.checks[0]).toMatchObject({ status: "fail", score: 0 });
    expect(run.passed).toBe(false);
    expect(run.retrieval).toMatchObject({ checks: 1, recall_at_k: 0, mrr: 0, ndcg_at_k: 0 });
  });

  it("has no retrieval key when the suite has no retrieval checks", async () => {
    const run = await runSuite({
      version: 1,
      name: "plain",
      threshold: 0.5,
      cases: [{ id: "c", input: "", output: "hello", assert: [{ type: "contains", value: "hello" }] }],
    }, { cwd: "." });
    expect("retrieval" in run).toBe(false);
  });
});
