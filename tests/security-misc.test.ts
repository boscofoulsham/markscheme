// Security regressions: trace ingestion limits (finding 5), export-cases (8), labels permissions (9), the review
// server (10), the HTML report (11), and the action and workflows (2c, 3, 12).
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { cmdReport } from "../src/report/cli.ts";
import { renderHtmlReport } from "../src/report/index.ts";
import { cmdExportCases, cmdReview, exportTargetProblem } from "../src/review/index.ts";
import { NEW_LABELS_MODE, writeLabels } from "../src/review/labels.ts";
import { startReviewServer, TOKEN_HEADER, type ReviewServer } from "../src/review/server.ts";
import { loadTraces, MAX_ERRORS_PER_FILE, MAX_SPANS_PER_FILE, parseTraceText } from "../src/traces/index.ts";
import { MAX_SPANS_PER_TRACE, mergeTraces } from "../src/traces/order.ts";
import type { ReviewItem } from "../src/review/items.ts";
import type { CliIo, LabelRecord, Trace, TraceSpan } from "../src/types.ts";
import { baseRun } from "./report-helpers.ts";

const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const quietIo = (cwd: string): CliIo => ({ stdout: () => {}, stderr: () => {}, env: {}, cwd });

describe("finding 5: trace ingestion never throws and stays bounded", () => {
  it("keeps the first errors of a file with a million bad lines and counts the rest", () => {
    const text = "x\n".repeat(1_000_000);
    const r = parseTraceText(text, "bad.jsonl");
    expect(r.traces).toEqual([]);
    expect(r.errors).toHaveLength(MAX_ERRORS_PER_FILE + 1);
    expect(r.errors.at(-1)).toBe(`bad.jsonl: and ${1_000_000 - MAX_ERRORS_PER_FILE} more problems`);
  });

  it("loadTraces reads a million-line bad file without throwing", async () => {
    const dir = tmp("ms-bigbad-");
    writeFileSync(join(dir, "bad.jsonl"), "{}\n".repeat(1_000_000));
    const r = await loadTraces(["bad.jsonl"], dir);
    expect(r.errors).toHaveLength(MAX_ERRORS_PER_FILE + 1);
  });

  it("drops spans past the per-file cap with a message", () => {
    const line = (i: number) => JSON.stringify({ trace_id: "t", span_id: `s${i}`, name: "x" });
    const lines = Array.from({ length: MAX_SPANS_PER_FILE + 3 }, (_, i) => line(i)).join("\n");
    const r = parseTraceText(lines, "many.jsonl");
    expect(r.traces[0]?.spans).toHaveLength(MAX_SPANS_PER_FILE);
    expect(r.errors).toContain(`many.jsonl: has more than ${MAX_SPANS_PER_FILE} spans, so 3 later spans were dropped`);
  });

  it("caps a trace merged from several files", () => {
    const span: TraceSpan = { id: "s", kind: "tool", name: "x", startMs: null, endMs: null };
    const half = Array.from({ length: MAX_SPANS_PER_TRACE / 2 + 1 }, () => span);
    const parts: Trace[] = [0, 1].map(() => ({ id: "t", format: "otel-genai", spans: half }));
    const problems: string[] = [];
    expect(mergeTraces(parts, problems)[0]?.spans).toHaveLength(MAX_SPANS_PER_TRACE);
    expect(problems).toEqual([`trace t has more than ${MAX_SPANS_PER_TRACE} spans, so 2 later spans were dropped`]);
  });

  // Root can read any directory, so this case cannot be set up there.
  it.skipIf(process.getuid?.() === 0)("reports an unreadable directory instead of throwing", async () => {
    const dir = tmp("ms-noread-");
    mkdirSync(join(dir, "locked"));
    chmodSync(join(dir, "locked"), 0o000);
    const r = await loadTraces(["locked"], dir);
    chmodSync(join(dir, "locked"), 0o700);
    expect(r.errors[0]).toMatch(/^locked: directory could not be read/);
  });
});

describe("finding 8: export-cases never overwrites a suite file", () => {
  const labels = JSON.stringify({ schema: "markscheme.label/v1", id: "a", input: "q", output: "bad", label: "fail", critique: "wrong", ts: "t" });

  it("refuses --force onto a link to markscheme.yml, and the suite is untouched", async () => {
    const dir = tmp("ms-export-");
    writeFileSync(join(dir, "labels.jsonl"), `${labels}\n`);
    writeFileSync(join(dir, "markscheme.yml"), "name: real\n");
    symlinkSync(join(dir, "markscheme.yml"), join(dir, "regression-cases.yml"));
    await expect(cmdExportCases(["--labels", "labels.jsonl", "--force"], quietIo(dir))).rejects.toThrow("symbolic link");
    await expect(cmdExportCases(["--labels", "labels.jsonl"], quietIo(dir))).rejects.toThrow("already exists");
    expect(readFileSync(join(dir, "markscheme.yml"), "utf8")).toBe("name: real\n");
  });

  it("compares the file name without regard to case", async () => {
    const dir = tmp("ms-export-case-");
    writeFileSync(join(dir, "labels.jsonl"), `${labels}\n`);
    for (const name of ["MarkScheme.YML", "MARKSCHEME.yaml"]) {
      await expect(cmdExportCases(["--labels", "labels.jsonl", "--out", name, "--force"], quietIo(dir))).rejects.toThrow("never writes into a markscheme.yml");
    }
    expect(readdirSync(dir)).toEqual(["labels.jsonl"]);
  });

  it("with --force replaces a plain file and allows a new one", async () => {
    const dir = tmp("ms-export-ok-");
    writeFileSync(join(dir, "labels.jsonl"), `${labels}\n`);
    writeFileSync(join(dir, "out.yml"), "old");
    expect(await exportTargetProblem(join(dir, "out.yml"), true)).toBeUndefined();
    expect(await cmdExportCases(["--labels", "labels.jsonl", "--out", "out.yml", "--force"], quietIo(dir))).toBe(0);
    expect(readFileSync(join(dir, "out.yml"), "utf8")).toContain("cases:");
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
});

describe("finding 9: labels rewrites keep the file's permissions", () => {
  const rec: LabelRecord = { schema: "markscheme.label/v1", id: "a", output: "o", label: "pass", ts: "t" };

  it("creates new files 0600 and keeps an existing file's mode", async () => {
    const dir = tmp("ms-labels-");
    const fresh = join(dir, "new.jsonl");
    await writeLabels(fresh, [rec]);
    expect(statSync(fresh).mode & 0o777).toBe(NEW_LABELS_MODE);
    const shared = join(dir, "shared.jsonl");
    writeFileSync(shared, "");
    chmodSync(shared, 0o640);
    await writeLabels(shared, [rec]);
    expect(statSync(shared).mode & 0o777).toBe(0o640);
    chmodSync(shared, 0o600);
    await writeLabels(shared, [rec]);
    expect(statSync(shared).mode & 0o777).toBe(0o600);
  });

  it("removes the temporary file when the rename fails", async () => {
    const dir = tmp("ms-labels-fail-");
    const target = join(dir, "labels.jsonl");
    mkdirSync(join(target, "inner"), { recursive: true });
    await expect(writeLabels(target, [rec])).rejects.toThrow();
    expect(readdirSync(dir)).toEqual(["labels.jsonl"]);
  });
});

describe("finding 10: review server", () => {
  const open: ReviewServer[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((s) => s.close()));
  });
  const items: ReviewItem[] = [{ id: "case:a", output: "secret output", checks: [], steps: [], source: { kind: "results", caseId: "a" } }];

  it("needs the session token to list items", async () => {
    const server = await startReviewServer({ items, labelsPath: join(tmp("ms-rev-"), "labels.jsonl"), port: 0 });
    open.push(server);
    const without = await fetch(`${server.url}api/items`);
    expect(without.status).toBe(403);
    expect(await without.text()).not.toContain("secret output");
    const withToken = await fetch(`${server.url}api/items`, { headers: { [TOKEN_HEADER]: server.token } });
    expect(withToken.status).toBe(200);
  });

  it("needs --allow-remote for a non-loopback --host, and accepts loopback hosts without it", async () => {
    const dir = tmp("ms-rev-cli-");
    writeFileSync(join(dir, "results.json"), JSON.stringify({ schema: "markscheme.run/v1", cases: [{ caseId: "a", output: "o", checks: [] }] }));
    await expect(cmdReview(["results.json", "--port", "0", "--no-open", "--host", "0.0.0.0"], quietIo(dir))).rejects.toThrow("--allow-remote");
    const out: string[] = [];
    const done = cmdReview(["results.json", "--port", "0", "--no-open", "--host", "127.0.0.1"], { ...quietIo(dir), stdout: (t) => void out.push(t) });
    for (let i = 0; i < 200 && !out.join("").includes("Open http://"); i++) await new Promise((r) => setTimeout(r, 10));
    expect(out.join("")).toContain("Open http://127.0.0.1:");
    process.emit("SIGINT");
    expect(await done).toBe(0);
  });
});

describe("finding 11: HTML report", () => {
  it("forbids scripts and every external load with a Content-Security-Policy", () => {
    expect(renderHtmlReport(baseRun())).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`);
  });

  it.each([
    ["reliability.k", (r: Record<string, unknown>) => (r.reliability = { k: "<script>alert(1)</script>" })],
    ["retrieval.mrr", (r: Record<string, unknown>) => (r.retrieval = { checks: 1, errored: 0, k: 5, recall_at_k: 1, mrr: "<img src=x>", ndcg_at_k: 1 })],
    ["cases.0.attempts.0.score", (r: Record<string, unknown>) => ((r.cases as Array<Record<string, unknown>>)[0]!.attempts = [{ attempt: 1, output: "", exitCode: null, durationMs: 1, score: "<b>", passed: true }])],
    ["cases.0.checks.0.location.line", (r: Record<string, unknown>) => (((r.cases as Array<Record<string, unknown>>)[0]!.checks as Array<Record<string, unknown>>)[0]!.location = { file: "a", line: "<i>" })],
    ["cases.0.reliability.n", (r: Record<string, unknown>) => ((r.cases as Array<Record<string, unknown>>)[0]!.reliability = { n: "<x>" })],
  ])("refuses a results file with a crafted %s", async (path, craft) => {
    const dir = tmp("ms-report-sec-");
    const run = baseRun() as unknown as Record<string, unknown>;
    craft(run);
    writeFileSync(join(dir, "results.json"), JSON.stringify(run));
    await expect(cmdReport(["--results", "results.json"], quietIo(dir))).rejects.toThrow(new RegExp(`at ${path.replace(/\./g, "\\.")}`));
  });
});

describe("findings 2c, 3 and 12: action and workflows", () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  type Step = { name?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, string> };
  const action = parse(read("action.yml")) as { inputs: Record<string, { default?: string; description?: string }>; runs: { steps: Step[] } };

  it("publishes results.json to the badge branch only when publish-results is true", () => {
    expect(action.inputs["publish-results"]?.default).toBe("false");
    expect(action.inputs["compare-to"]?.description).toContain("publish-results");
    const publish = action.runs.steps.find((s) => s.name === "Publish badge");
    expect(publish?.env?.MS_PUBLISH_RESULTS).toBe("${{ inputs.publish-results }}");
    expect(publish?.run).toMatch(/if \[ "\$MS_PUBLISH_RESULTS" = "true" \]/);
  });

  it("never puts the token on a git command line and ignores global git config", () => {
    for (const step of action.runs.steps.filter((s) => s.run?.includes("git "))) {
      expect(step.run, step.name).not.toMatch(/git -c "?http/);
      if (step.run?.includes("$auth")) {
        expect(step.run, step.name).toContain('GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $auth"');
        expect(step.run, step.name).toContain("GIT_CONFIG_GLOBAL=/dev/null");
      }
    }
  });

  it("self-eval runs the suite read-only and pushes the badge from a job that runs no suite code", () => {
    const wf = parse(read(".github/workflows/self-eval.yml")) as { permissions: object; jobs: Record<string, { needs?: string; permissions?: Record<string, string>; steps: Step[] }> };
    expect(wf.permissions).toEqual({});
    expect(wf.jobs.eval?.permissions).toEqual({ contents: "read" });
    expect(wf.jobs.eval?.steps.find((s) => s.uses === "./")?.with?.["publish-badge"]).toBe("false");
    const publish = wf.jobs.publish;
    expect(publish?.needs).toBe("eval");
    expect(publish?.permissions).toEqual({ contents: "write" });
    expect(publish?.steps.some((s) => s.uses === "./" || s.uses?.startsWith("actions/checkout"))).toBe(false);
    const push = publish?.steps.find((s) => s.run?.includes("git push"));
    expect(push?.run).toContain("GIT_CONFIG_VALUE_0=");
    expect(push?.run).not.toMatch(/git -c "?http/);
  });

  it("CI jobs that run example agents do not keep the token in the checkout", () => {
    const ci = parse(read(".github/workflows/ci.yml")) as { jobs: Record<string, { steps: Step[] }> };
    for (const job of ["action", "action-v2", "self-eval"]) {
      const checkout = ci.jobs[job]?.steps.find((s) => s.uses?.startsWith("actions/checkout"));
      expect(checkout?.with?.["persist-credentials"], job).toBe(false);
    }
  });

  it("the v2 example workflow publishes results for the comparison it makes", () => {
    const wf = parse(read("examples/workflows/agent-repo-v2.yml")) as { jobs: Record<string, { steps: Step[] }> };
    const main = wf.jobs["eval-main"]?.steps.find((s) => s.uses?.startsWith("boscofoulsham/markscheme@v2"));
    expect(main?.with?.["publish-results"]).toBe("true");
  });
});
