import { describe, expect, it } from "vitest";
import { renderHtmlReport } from "../src/report/index.ts";
import { escapeHtml, preBlock, slug } from "../src/report/html.ts";
import { MAX_OUTPUT_CHARS } from "../src/report/sections.ts";
import type { CalibrationReport, ClassifierMetrics, RunResult } from "../src/types.ts";
import { baseRun, check } from "./report-helpers.ts";

const metrics: ClassifierMetrics = { n: 10, tp: 4, fp: 1, tn: 4, fn: 1, unknown: 0, tpr: 0.8, tnr: 0.8, accuracy: 0.8, kappa: 0.6 };
const calibration: CalibrationReport = {
  schema: "markscheme.calibration/v1",
  createdAt: "2026-12-09T09:00:00.000Z",
  harnessVersion: "0.1.0",
  rubric: { id: "polite.md", sha256: "abcdef0123456789abcdef" },
  judge: { id: "anthropic:claude-haiku-5-5", source: "verdicts-file" },
  labels: { file: "labels.jsonl", sha256: "x", labelled: 20, unlabelled: 30 },
  split: { seed: 1, fractions: { train: 0.2, dev: 0.4, test: 0.4 }, counts: { train: 4, dev: 8, test: 10 } },
  fewShot: [],
  metrics: { dev: metrics, test: metrics },
  correctedPassRate: { observed: 0.6, corrected: 0.67, lo: 0.5, hi: 0.8, n: 30, iterations: 1000, method: "rogan-gladen-bootstrap" },
  warnings: ["test split has only 5 human fails; TNR is unreliable"],
};

const usage = { llmCalls: 3, toolCalls: 2, inputTokens: 1200, outputTokens: 300, costUsd: 0.0123, costIsEstimate: true as const, latencyMs: 1500, unpricedModels: ["mystery-model"] };

function v2Run(): RunResult {
  const rel = { n: 5, passes: 4, passRate: 0.8, wilson: { lo: 0.376, hi: 0.964 }, k: 5, passAtK: 1, passHatK: 0.8, meanScore: 0.9, scoreVariance: 0.05 };
  return baseRun({
    judge: { id: "anthropic:claude-haiku-5-5", available: false },
    passed: false,
    failureReasons: ["overall 0.7 is below the threshold 0.8"],
    summary: { deterministic: 0.9, judged: null, overall: 0.7, counts: { pass: 3, fail: 1, skipped: 2, error: 0 }, judgeSkipped: 2 },
    cases: [
      {
        caseId: "flaky",
        input: "say hi",
        output: "hi",
        exitCode: 0,
        durationMs: 40,
        checks: [check({ id: "case:flaky/regex#0@1", status: "fail", score: 0, message: "no match", details: { pattern: "x" } }), check({ id: "case:flaky/llm-rubric#1@1", status: "skipped", judged: true, kind: "llm-rubric", message: "no judge" })],
        attempts: [{ attempt: 1, output: "hi", exitCode: 0, durationMs: 20, score: 0, passed: false }],
        reliability: rel,
        usage,
        traceFiles: ["traces/flaky.jsonl"],
      },
    ],
    reliability: { k: 5, cases: 1, passAtK: 1, passHatK: 0.8, passRate: 0.8, wilson: { lo: 0.376, hi: 0.964 }, meanScore: 0.9, scoreVariance: 0.05, usage, perAttempt: { costUsd: null, latencyMs: 300, inputTokens: 240, outputTokens: 60 } },
    retrieval: { checks: 2, errored: 0, k: 10, recall_at_k: 0.75, mrr: 0.5, ndcg_at_k: 0.6 },
  });
}

describe("escapeHtml, slug and preBlock", () => {
  it("escapes the five special characters", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe("&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
  });
  it("makes safe ids", () => {
    expect(slug("Hello, World!/x")).toBe("hello-world-x");
    expect(slug("***")).toBe("x");
  });
  it("truncates with a marker and leaves short text alone", () => {
    expect(preBlock("abc", 10, "output")).not.toContain("truncated");
    const long = preBlock("a".repeat(30), 10, "output");
    expect(long).toContain("[output truncated: showing the first 10 of 30 characters]");
    expect(long).not.toContain("a".repeat(11));
  });
});

describe("renderHtmlReport", () => {
  it("renders a v1 run without v2 sections", () => {
    const html = renderHtmlReport(baseRun());
    expect(html).toContain("<h1>demo suite</h1>");
    expect(html).toContain("PASSED");
    expect(html).toContain("Skipped checks never count as a pass");
    expect(html).toContain('id="methodology"');
    expect(html).not.toContain('id="reliability"');
    expect(html).not.toContain('id="retrieval"');
    expect(html).not.toContain('id="calibration"');
    expect(html).not.toContain("<script");
  });

  it("renders every section for a v2 run with calibration", () => {
    const html = renderHtmlReport(v2Run(), { calibrations: [calibration] });
    for (const id of ["summary", "reliability", "retrieval", "calibration", "cases", "methodology"]) expect(html).toContain(`id="${id}"`);
    expect(html).toContain("FAILED");
    expect(html).toContain("overall 0.7 is below the threshold 0.8");
    expect(html).toContain("2 judged checks were skipped");
    expect(html).toContain("37.6%");
    expect(html).toContain("not priced");
    expect(html).toContain("$0.0123 (estimate)");
    expect(html).toContain("mystery-model");
    expect(html).toContain("Estimated cost");
    expect(html).toContain("traces/flaky.jsonl");
    expect(html).toContain("Mean recall@k");
    expect(html).toContain("Rubric polite.md");
    expect(html).toContain("67.0% [50.0%, 80.0%]");
    expect(html).toContain("test split has only 5 human fails");
    expect(html).toContain("Confusion matrix");
    expect(html).toContain("Attempts for flaky");
  });

  it("opens only the cases that have failures", () => {
    const run = baseRun({
      cases: [
        { caseId: "good", output: "", exitCode: 0, durationMs: 1, checks: [check()] },
        { caseId: "bad", output: "", exitCode: 1, durationMs: 1, checks: [check({ status: "error", score: 0 })] },
      ],
    });
    const html = renderHtmlReport(run);
    expect(html).toMatch(/<details class="case" id="case-1-good">/);
    expect(html).toMatch(/<details class="case" id="case-2-bad" open>/);
  });

  it("shows skipped as text, not as a score", () => {
    const html = renderHtmlReport(baseRun({ cases: [{ caseId: "a", output: "", exitCode: 0, durationMs: 1, checks: [check({ status: "skipped", score: 0, judged: true })] }] }));
    expect(html).toContain("SKIPPED");
    expect(html).toContain("not scored");
  });

  it("renders an inert page when run data holds markup", () => {
    const evil = `</table><script>alert(1)</script>" onmouseover="alert(2)' <img src=x onerror=alert(3)>`;
    const run = baseRun({
      suite: evil,
      failureReasons: [evil],
      judge: { id: evil, available: true },
      cases: [{ caseId: evil, input: evil, output: evil, exitCode: 0, durationMs: 1, checks: [check({ id: evil, message: evil, details: { a: evil } })], traceFiles: [evil] }],
    });
    const html = renderHtmlReport(run, { calibrations: [{ ...calibration, rubric: { id: evil, sha256: "abc" }, warnings: [evil] }] });
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain(`" onmouseover=`);
    expect(html).toContain("&lt;/table&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&quot; onmouseover=&quot;alert(2)&#39;");
  });

  it("truncates long outputs with a marker", () => {
    const long = "x".repeat(MAX_OUTPUT_CHARS + 500);
    const html = renderHtmlReport(baseRun({ cases: [{ caseId: "a", output: long, exitCode: 0, durationMs: 1, checks: [check()] }] }));
    expect(html).toContain("[output truncated: showing the first 20,000 of 20,500 characters]");
    expect(html).not.toContain("x".repeat(MAX_OUTPUT_CHARS + 1));
  });

  it("loads nothing from outside the file", () => {
    const html = renderHtmlReport(v2Run(), { calibrations: [calibration] });
    expect(html).not.toMatch(/\bsrc\s*=/i);
    expect(html).not.toMatch(/href\s*=\s*["']?https?:/i);
    expect(html).not.toMatch(/@import/i);
    expect(html).not.toMatch(/url\(/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain("\u2014");
  });

  it("meets the accessibility basics", () => {
    const html = renderHtmlReport(v2Run(), { calibrations: [calibration] });
    expect(html).toContain('<html lang="en-GB">');
    expect(html).toContain('<a class="skip" href="#main">');
    expect(html).toContain('id="main"');
    expect(html).toContain("prefers-color-scheme:dark");
    expect(html).toContain("<caption>");
    expect(html).toContain('<th scope="col"');
    expect(html).toContain('<th scope="row"');
    expect(html.match(/<table>/g)?.length).toBe(html.match(/<caption>/g)?.length);
    expect(html.match(/<h1[ >]/g)?.length).toBe(1);
  });

  it("is deterministic", () => {
    const run = v2Run();
    expect(renderHtmlReport(run, { calibrations: [calibration] })).toBe(renderHtmlReport(structuredClone(run), { calibrations: [calibration] }));
  });

  it("matches the snapshot for a small run", () => {
    expect(renderHtmlReport(baseRun())).toMatchSnapshot();
  });
});
