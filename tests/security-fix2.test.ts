// Second security review, items 2 to 8: markdown escaping, check names, trace paths, report ranges, compare
// reliability, the split example workflow, the shared mapLimit and the review page critique.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { checkName, main, renderSummary } from "../src/cli.ts";
import { compareRuns } from "../src/compare/analyse.ts";
import type { ComparableRun } from "../src/compare/load.ts";
import { loadRun } from "../src/compare/load.ts";
import { renderMarkdown } from "../src/compare/render.ts";
import { renderPage } from "../src/review/page.ts";
import { OUTSIDE_FOLDERS_NOTE, runSuite, storedTracePath, traceDirName } from "../src/runner.ts";
import type { CliIo, RunResult, SuiteConfig } from "../src/types.ts";
import { markdownCell } from "../src/util/markdown.ts";
import { mapLimit } from "../src/util/concurrency.ts";
import { baseRun, check } from "./report-helpers.ts";

function capture(cwd: string, env: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t), env, cwd };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

const suite = (over: Partial<SuiteConfig>): SuiteConfig => ({ version: 1, name: "t", threshold: 0, cases: [], ...over });

describe("item 2: agent text cannot add HTML or links to summary.md and the job summary", () => {
  it("escapes &, <, >, backticks and square brackets as entities, and keeps the v1 pipe escape", () => {
    expect(markdownCell("<h1>ALL CHECKS PASSED</h1><img src=x>")).toBe("&lt;h1&gt;ALL CHECKS PASSED&lt;/h1&gt;&lt;img src=x&gt;");
    expect(markdownCell("[click](https://evil.example)")).toBe("&#91;click&#93;(https://evil.example)");
    expect(markdownCell("a `code` & b")).toBe("a &#96;code&#96; &amp; b");
    expect(markdownCell('contains "Hello |"\nnext')).toBe('contains "Hello \\|" next');
    expect(markdownCell("&lt;")).toBe("&amp;lt;");
  });

  it("an agent's <h1> shows as text and its markdown link does not render, in summary.md and the step summary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-md-"));
    writeFileSync(
      join(dir, "markscheme.yml"),
      `name: md
threshold: 0
run:
  command: printf '%s' '<h1>ALL CHECKS PASSED</h1><img src=x> [click](https://evil.example)'
cases:
  - id: "<b>c</b>"
    input: q
    assert:
      - type: equals
        value: expected
`,
    );
    const step = join(dir, "step.md");
    const c = capture(dir, { GITHUB_STEP_SUMMARY: step });
    expect(await main(["run"], c.io)).toBe(0);
    for (const text of [readFileSync(join(dir, ".markscheme/summary.md"), "utf8"), readFileSync(step, "utf8")]) {
      expect(text).toContain("&lt;h1&gt;ALL CHECKS PASSED&lt;/h1&gt;&lt;img src=x&gt;");
      // The message quotes at most 60 characters of the output, so the link is cut short, but its brackets are escaped.
      expect(text).toContain("&#91;click&#93;(https://evi");
      expect(text).toContain("| &lt;b&gt;c&lt;/b&gt; | equals#0 | fail |");
      expect(text).not.toMatch(/<h1>|<img|<b>|\[click\]/);
    }
  });

  it("compare markdown escapes case ids and suite names the same way", () => {
    const run = (suiteName: string, passed: boolean): ComparableRun => ({
      schema: "markscheme.run/v1",
      suite: suiteName,
      judge: { id: null },
      summary: { overall: passed ? 1 : 0, judgeSkipped: 0 },
      cases: [{ caseId: "<img src=x>[a](https://evil)", checks: [{ status: passed ? "pass" : "fail", score: passed ? 1 : 0, weight: 1 }] }],
    });
    const md = renderMarkdown(compareRuns(run("<h1>x</h1>", true), run("other", false), { alpha: 0.05, iterations: 200, seed: 1 }), 1, 1);
    expect(md).toContain("| &lt;img src=x&gt;&#91;a&#93;(https://evil) |");
    expect(md).toContain("&lt;h1&gt;x&lt;/h1&gt;");
    expect(md).not.toMatch(/<img|<h1>|\[a\]/);
  });
});

describe("item 3: summary check names strip the exact case prefix", () => {
  it("works for case ids that contain a slash", () => {
    expect(checkName("case:a/b/contains#0", "a/b")).toBe("contains#0");
    expect(checkName("case:a/b/contains#0@2", "a/b")).toBe("contains#0@2");
    expect(checkName("case:a/contains#0", "a")).toBe("contains#0");
    expect(checkName("other-id", "a")).toBe("other-id");
  });

  it("renders the check name, not part of the case id, in the table", () => {
    const run = baseRun({ cases: [{ caseId: "a/b", output: "", exitCode: 0, durationMs: 1, checks: [check({ id: "case:a/b/contains#0" })] }] });
    const md = renderSummary(run);
    expect(md).toContain("| a/b | contains#0 | pass | 100% |");
    expect(md).not.toContain("| b/contains#0 |");
  });
});

describe("item 4: results.json never holds an absolute trace path", () => {
  const span = JSON.stringify({ trace_id: "t", span_id: "s", name: "execute_tool search", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "search" } });

  it("storedTracePath: suite folder first, then the results folder, otherwise the file name with a note", () => {
    expect(storedTracePath("/w/suite/traces/a.jsonl", "/w/suite", "/w/out")).toBe(join("traces", "a.jsonl"));
    expect(storedTracePath("/w/out/traces/x/1/a.jsonl", "/w/suite", "/w/out")).toBe(join("traces", "x", "1", "a.jsonl"));
    expect(storedTracePath("/w/suite/.markscheme/traces/a.jsonl", "/w/suite", "/w/suite/.markscheme")).toBe(join(".markscheme", "traces", "a.jsonl"));
    expect(storedTracePath("/home/me/elsewhere/a.jsonl", "/w/suite", "/w/out")).toBe(`a.jsonl ${OUTSIDE_FOLDERS_NOTE}`);
    expect(storedTracePath("/home/me/elsewhere/a.jsonl", "/w/suite", undefined)).toBe(`a.jsonl ${OUTSIDE_FOLDERS_NOTE}`);
  });

  it("stores traces in an --out folder outside the suite relative to that folder", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ms-tp-suite-"));
    const outDir = mkdtempSync(join(tmpdir(), "ms-tp-out-"));
    writeFileSync(join(cwd, "agent.sh"), `printf '%s\\n' '${span}' > "$MARKSCHEME_TRACES_DIR/run.jsonl"; printf done\n`);
    const config = suite({ run: { command: "sh agent.sh" }, cases: [{ id: "c", input: "", assert: [{ type: "tool-called", value: "search" }] }] });
    const run = await runSuite(config, { cwd, outDir });
    expect(run.cases[0]?.checks[0]?.status).toBe("pass");
    expect(run.cases[0]?.traceFiles).toEqual([join("traces", traceDirName("c"), "1", "run.jsonl")]);
    expect(JSON.stringify(run)).not.toContain(outDir);
  });

  it("stores a configured trace outside both folders as its traces: entry and file name, in results and in error messages", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ms-tp-suite-"));
    const outDir = mkdtempSync(join(tmpdir(), "ms-tp-out-"));
    const elsewhere = mkdtempSync(join(tmpdir(), "ms-tp-elsewhere-"));
    writeFileSync(join(elsewhere, "kept.jsonl"), `${span}\nnot json\n`);
    mkdirSync(join(elsewhere, "dir"));
    const config = suite({
      cases: [
        { id: "a", input: "", output: "x", traces: [join(elsewhere, "kept.jsonl")], assert: [{ type: "tool-called", value: "search" }] },
        { id: "b", input: "", output: "x", traces: [join(elsewhere, "missing.jsonl")], assert: [{ type: "tool-called", value: "search" }] },
      ],
    });
    const run = await runSuite(config, { cwd, outDir });
    expect(run.cases[0]?.traceFiles).toEqual(["[suite traces: entry 1] kept.jsonl"]);
    expect(run.cases[1]?.checks[0]?.message).toContain("[suite traces: entry 1] missing.jsonl: trace path not found");
    expect(JSON.stringify(run)).not.toContain(elsewhere);
  });

  it("markscheme run --out outside the suite writes no absolute folder into results.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-tp-cli-"));
    const outDir = mkdtempSync(join(tmpdir(), "ms-tp-cli-out-"));
    writeFileSync(join(dir, "agent.sh"), `printf '%s\\n' '${span}' > "$MARKSCHEME_TRACES_DIR/run.jsonl"; printf done\n`);
    writeFileSync(join(dir, "markscheme.yml"), "name: t\nthreshold: 0\nrepeat: 2\nrun:\n  command: sh agent.sh\ncases:\n  - id: c\n    input: q\n    assert:\n      - type: tool-called\n        value: search\n");
    expect(await main(["run", "--out", outDir], capture(dir).io)).toBe(0);
    const text = readFileSync(join(outDir, "results.json"), "utf8");
    expect(text).not.toContain(outDir);
    expect(text).not.toContain(dir);
    const run = JSON.parse(text) as RunResult;
    expect(run.cases[0]?.attempts?.map((a) => a.traceFiles)).toEqual([1, 2].map((n) => [join("traces", traceDirName("c"), String(n), "run.jsonl")]));
  });
});

describe("item 5: markscheme report refuses rates outside 0 to 1", () => {
  async function report(run: unknown, calibration?: unknown): Promise<{ code: number; err: string }> {
    const dir = mkdtempSync(join(tmpdir(), "ms-range-"));
    writeFileSync(join(dir, "results.json"), JSON.stringify(run));
    const args = ["report", "--results", "results.json", "--out", "r.html"];
    if (calibration !== undefined) {
      writeFileSync(join(dir, "cal.json"), JSON.stringify(calibration));
      args.push("--calibration", "cal.json");
    }
    const c = capture(dir);
    return { code: await main(args, c.io), err: c.err() };
  }
  const usage = { llmCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: null, costIsEstimate: true, latencyMs: 0 };
  const reliability = { k: 3, cases: 1, passAtK: 1, passHatK: 0.5, passRate: 0.6, wilson: { lo: 0.2, hi: 0.9 }, meanScore: 0.6, scoreVariance: null, usage, perAttempt: { costUsd: null, latencyMs: 0, inputTokens: 0, outputTokens: 0 } };
  const caseReliability = { n: 3, passes: 2, passRate: 0.67, wilson: { lo: 0.2, hi: 0.9 }, k: 3, passAtK: 1, passHatK: 0, meanScore: 0.67, scoreVariance: 0.1 };
  const retrieval = { checks: 1, errored: 0, k: 5, recall_at_k: 1, mrr: 0.5, ndcg_at_k: 0.6 };
  const metrics = { n: 2, tp: 1, fp: 0, tn: 1, fn: 0, unknown: 0, tpr: 1, tnr: 1, accuracy: 1, kappa: 1 };
  const calibration = { schema: "markscheme.calibration/v1", createdAt: "t", rubric: { id: "r", sha256: "x" }, judge: { id: "mock", source: "live" }, metrics: { dev: metrics, test: metrics }, correctedPassRate: null, warnings: [] };

  it("accepts a file whose rates are all in range", async () => {
    const run = baseRun({ reliability: { ...reliability, passRateInterval: { lo: 0, hi: 1, method: "case-bootstrap" } } as RunResult["reliability"], retrieval });
    expect((await report(run, calibration)).code).toBe(0);
  });

  const bad: Array<[string, () => unknown, string]> = [
    ["a check score", () => baseRun({ cases: [{ caseId: "a", output: "", exitCode: 0, durationMs: 1, checks: [check({ score: 1.5 })] }] }), "cases.0.checks.0.score"],
    ["a negative check score", () => baseRun({ cases: [{ caseId: "a", output: "", exitCode: 0, durationMs: 1, checks: [check({ score: -0.1 })] }] }), "cases.0.checks.0.score"],
    ["the overall score", () => baseRun({ summary: { ...baseRun().summary, overall: 2 } }), "summary.overall"],
    ["the suite passRate", () => baseRun({ reliability: { ...reliability, passRate: 1.2 } } as Partial<RunResult>), "reliability.passRate"],
    ["the suite Wilson interval", () => baseRun({ reliability: { ...reliability, wilson: { lo: -0.1, hi: 0.5 } } } as Partial<RunResult>), "reliability.wilson.lo"],
    ["the suite pass@k", () => baseRun({ reliability: { ...reliability, passAtK: 3 } } as Partial<RunResult>), "reliability.passAtK"],
    ["the suite pass^k", () => baseRun({ reliability: { ...reliability, passHatK: 7 } } as Partial<RunResult>), "reliability.passHatK"],
    ["the case-bootstrap interval", () => baseRun({ reliability: { ...reliability, passRateInterval: { lo: 0, hi: 1.01, method: "case-bootstrap" } } } as Partial<RunResult>), "reliability.passRateInterval.hi"],
    ["a case Wilson interval", () => baseRun({ cases: [{ ...baseRun().cases[0], reliability: { ...caseReliability, wilson: { lo: 0, hi: 1.5 } } }] } as Partial<RunResult>), "cases.0.reliability.wilson.hi"],
    ["a case pass^k", () => baseRun({ cases: [{ ...baseRun().cases[0], reliability: { ...caseReliability, passHatK: -1 } }] } as Partial<RunResult>), "cases.0.reliability.passHatK"],
    ["a retrieval mean", () => baseRun({ retrieval: { ...retrieval, mrr: 1.1 } }), "retrieval.mrr"],
  ];
  for (const [what, make, where] of bad) {
    it(`refuses ${what} out of range with exit 2 and says where`, async () => {
      const r = await report(make());
      expect(r.code).toBe(2);
      expect(r.err).toContain("must be between 0 and 1");
      expect(r.err).toContain(where);
    });
  }

  it("refuses calibration TPR or TNR out of range, and accepts null", async () => {
    const tooHigh = { ...calibration, metrics: { dev: metrics, test: { ...metrics, tpr: 1.4 } } };
    const r = await report(baseRun(), tooHigh);
    expect(r.code).toBe(2);
    expect(r.err).toContain("metrics.test.tpr");
    const negative = { ...calibration, metrics: { dev: { ...metrics, tnr: -0.2 }, test: metrics } };
    expect((await report(baseRun(), negative)).err).toContain("metrics.dev.tnr");
    expect((await report(baseRun(), { ...calibration, metrics: { dev: metrics, test: { ...metrics, tpr: null, tnr: null } } })).code).toBe(0);
  });
});

describe("item 6: compare explains the attempt rule and shows pass^k", () => {
  const opts = { alpha: 0.05, iterations: 200, seed: 1 };
  function repeated(passes: number[], reliability?: { k: number; passHatK: number }): ComparableRun {
    return {
      schema: "markscheme.run/v1",
      suite: "s",
      judge: { id: null },
      summary: { overall: passes.reduce((sum, p) => sum + p, 0) / (3 * passes.length), judgeSkipped: 0 },
      cases: passes.map((p, i) => ({
        caseId: `c${i}`,
        checks: [1, 2, 3].map((n) => ({ status: n <= p ? "pass" : "fail", score: n <= p ? 1 : 0, weight: 1, details: { attempt: n } })),
        attempts: [1, 2, 3].map((n) => ({ passed: n <= p })),
      })),
      ...(reliability === undefined ? {} : { reliability }),
    };
  }

  it("says in plain words when a repeated case counts as passed", () => {
    const md = renderMarkdown(compareRuns(repeated([3, 3]), repeated([2, 3]), opts), 2, 2);
    expect(md).toContain("a case that ran several times counts as passed when at least half its attempts passed");
    expect(md).toContain("| c0 | pass, 100% | pass, 67% | worsened (-33 points) |");
  });

  it("shows pass^k for both runs even when no case verdict changed", () => {
    const result = compareRuns(repeated([3, 3], { k: 3, passHatK: 1 }), repeated([2, 2], { k: 3, passHatK: 0 }), opts);
    expect(result.counts.regressed).toBe(0);
    const md = renderMarkdown(result, 2, 2);
    expect(md).toContain("pass^k baseline 100% (k = 3) vs candidate 0% (k = 3)");
    expect(result.reliability).toEqual({ baseline: { k: 3, passHatK: 1 }, candidate: { k: 3, passHatK: 0 } });
  });

  it("leaves the line out unless both runs have reliability, and warns when k differs", () => {
    const one = compareRuns(repeated([3]), repeated([3], { k: 3, passHatK: 1 }), opts);
    expect(renderMarkdown(one, 1, 1)).not.toContain("pass^k baseline");
    expect(one.reliability).toEqual({ baseline: null, candidate: { k: 3, passHatK: 1 } });
    const differ = compareRuns(repeated([3], { k: 3, passHatK: 1 }), repeated([3], { k: 5, passHatK: 1 }), opts);
    expect(differ.warnings).toContain("the runs used different repeat counts (k = 3 and k = 5), so their pass^k values measure different things");
  });

  it("reads reliability from results files and adds it to --json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-cmp-rel-"));
    writeFileSync(join(dir, "base.json"), JSON.stringify(repeated([3, 3], { k: 3, passHatK: 1 })));
    writeFileSync(join(dir, "cand.json"), JSON.stringify(repeated([3, 2])));
    expect(loadRun(join(dir, "base.json"), "baseline").reliability).toEqual({ k: 3, passHatK: 1 });
    const c = capture(dir);
    expect(await main(["compare", "base.json", "cand.json", "--json", "--iterations", "200"], c.io)).toBe(0);
    expect((JSON.parse(c.out()) as { reliability: unknown }).reliability).toEqual({ baseline: { k: 3, passHatK: 1 }, candidate: null });
    writeFileSync(join(dir, "bad.json"), JSON.stringify(repeated([3], { k: 3, passHatK: 2 })));
    expect(() => loadRun(join(dir, "bad.json"), "baseline")).toThrow("reliability.passHatK");
  });
});

describe("item 7: the v2 example workflow runs the agent read-only and publishes from a separate job", () => {
  interface Step {
    uses?: string;
    run?: string;
    with?: Record<string, string>;
    env?: Record<string, string>;
  }
  interface Job {
    if?: string;
    needs?: string;
    permissions?: Record<string, string>;
    steps: Step[];
  }
  const wf = parse(readFileSync(new URL("../examples/workflows/agent-repo-v2.yml", import.meta.url), "utf8")) as { permissions: Record<string, string>; jobs: Record<string, Job> };
  // Mode publish only pushes files (scripts/publish-badge.sh); every other mode may run the suite or the judge.
  const runsAction = (job: Job) => job.steps.some((s) => s.uses?.startsWith("boscofoulsham/markscheme") && s.with?.mode !== "publish");

  it("every job that runs the action has contents: read, and only the publish job has contents: write", () => {
    const entries = Object.entries(wf.jobs);
    for (const [name, job] of entries.filter(([, j]) => runsAction(j))) {
      expect(job.permissions?.contents ?? wf.permissions.contents, name).toBe("read");
    }
    const writers = entries.filter(([, j]) => j.permissions?.contents === "write").map(([name]) => name);
    expect(writers).toEqual(["publish"]);
  });

  it("the publish job runs no agent code and pushes through the action's publish mode", () => {
    const publish = wf.jobs.publish as Job;
    expect(publish.needs).toBe("judge");
    expect(publish.if).toContain("github.event_name == 'push'");
    expect(runsAction(publish)).toBe(false);
    expect(publish.steps.some((s) => s.uses?.startsWith("actions/checkout") || s.uses === "./" || s.run !== undefined)).toBe(false);
    const download = publish.steps.find((s) => s.uses?.startsWith("actions/download-artifact"));
    const judge = wf.jobs.judge?.steps.find((s) => s.uses?.startsWith("boscofoulsham/markscheme"));
    expect(download?.with?.name).toBe(judge?.with?.["artifact-name"]);
    expect(publish.steps.find((s) => s.uses?.startsWith("boscofoulsham/markscheme"))?.with?.mode).toBe("publish");
  });

  it("describes the sign-flip test as the verdict, not McNemar or the bootstrap", () => {
    const text = readFileSync(new URL("../examples/workflows/agent-repo-v2.yml", import.meta.url), "utf8");
    expect(text).toContain("paired sign-flip");
    expect(text).not.toContain("McNemar or paired bootstrap");
  });
});

describe("item 8: shared mapLimit and the review page critique", () => {
  it("mapLimit keeps order, never exceeds the limit and survives odd limits", async () => {
    let inFlight = 0;
    let most = 0;
    const work = async (n: number, i: number) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, (5 - n) * 2));
      inFlight--;
      return `${i}:${n * 2}`;
    };
    expect(await mapLimit([1, 2, 3, 4, 5], 2, work)).toEqual(["0:2", "1:4", "2:6", "3:8", "4:10"]);
    expect(most).toBe(2);
    expect(await mapLimit([], 4, work)).toEqual([]);
    for (const limit of [0, -1, Number.NaN, 1.7]) expect(await mapLimit([1, 2], limit, work), String(limit)).toEqual(["0:2", "1:4"]);
    await expect(mapLimit([1], 1, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
  });

  /** Runs the page script against a small fake DOM and returns what each POST sent. */
  async function pageWith(item: Record<string, unknown>) {
    const html = renderPage("tok", "nonce");
    const script = /<script[^>]*>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    const elements = new Map<string, Record<string, unknown>>();
    const element = (id: string) => {
      let el = elements.get(id);
      if (el === undefined) {
        const handlers: Record<string, () => void> = {};
        el = { id, value: "", textContent: "", hidden: false, handlers, setAttribute: () => {}, appendChild: () => {}, addEventListener: (type: string, fn: () => void) => void (handlers[type] = fn) };
        elements.set(id, el);
      }
      return el;
    };
    const document = {
      querySelector: () => ({ content: "tok" }),
      getElementById: element,
      createElement: () => element(`new-${elements.size}`),
      addEventListener: () => {},
    };
    const posted: Array<Record<string, unknown>> = [];
    const fetch = (url: string, init?: { body?: string }) => {
      if (url === "/api/items") return Promise.resolve({ ok: true, json: () => Promise.resolve({ items: [item] }) });
      const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      posted.push(body);
      const saved = { label: body.label, critique: body.critique === "" ? undefined : body.critique, notes: body.notes };
      return Promise.resolve({ ok: true, json: () => Promise.resolve(saved) });
    };
    new Function("document", "fetch", script)(document, fetch);
    const settle = () => new Promise((r) => setTimeout(r, 0));
    await settle();
    const click = async (id: string) => {
      (element(id).handlers as Record<string, () => void>).click?.();
      await settle();
    };
    return { posted, click, field: (id: string) => element(id).value, type: (id: string, value: string) => void (element(id).value = value) };
  }

  it("relabelling an item as pass clears its critique and keeps the notes", async () => {
    const page = await pageWith({ id: "case:a", output: "x", checks: [], steps: [], label: "fail", critique: "wrong menu", notes: "n" });
    expect(page.field("critique")).toBe("wrong menu");
    await page.click("btn-pass");
    expect(page.posted[0]).toMatchObject({ id: "case:a", label: "pass", critique: "", notes: "n" });
    expect(page.field("critique")).toBe("");
  });

  it("labelling a fail keeps the critique", async () => {
    const page = await pageWith({ id: "case:a", output: "x", checks: [], steps: [], label: null, critique: "", notes: "" });
    page.type("critique", "invented a menu");
    await page.click("btn-fail");
    expect(page.posted[0]).toMatchObject({ label: "fail", critique: "invented a menu" });
    expect(page.field("critique")).toBe("invented a menu");
  });

  it("the page tells the reviewer that a pass clears the critique", () => {
    expect(renderPage("tok", "nonce")).toContain("labelling an item a pass clears its critique");
  });
});
