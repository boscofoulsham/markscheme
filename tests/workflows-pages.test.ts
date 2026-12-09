// S3: optional GitHub Pages publishing of the report. The action pushes report.html to the badge branch as index.html,
// only on a push to the default branch, with the token in the environment and never interpolated into a script.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { renderHtmlReport } from "../src/report/index.ts";
import type { RunResult } from "../src/types.ts";
import { baseRun } from "./report-helpers.ts";

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}
interface Workflow {
  jobs: Record<string, { steps: Step[] }>;
}

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const action = parse(read("action.yml")) as { inputs: Record<string, { default?: string; description: string }>; outputs: Record<string, unknown>; runs: { steps: Step[] } };
const publishStep = action.runs.steps.find((s) => s.name === "Publish badge") as Step;
const SCRIPT = new URL("scripts/publish-badge.sh", root).pathname;

describe("action.yml publish-report", () => {
  it("is an input that defaults to off and warns about private data", () => {
    expect(action.inputs["publish-report"]?.default).toBe("false");
    expect(action.inputs["publish-report"]?.description).toMatch(/every case input and output/);
  });

  it("reaches the publish step through the environment, never interpolated into the script", () => {
    expect(publishStep.env?.MS_PUBLISH_REPORT).toBe("${{ inputs.publish-report }}");
    expect(publishStep.env?.MS_TOKEN).toBe("${{ inputs.github-token }}");
    expect(publishStep.run).not.toContain("${{");
  });

  it("still acts only on a push to the default branch", () => {
    expect(publishStep.if).toContain("github.event_name == 'push'");
    expect(publishStep.if).toContain("github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
  });

  it("adds no output, because the Pages address cannot be derived without the API", () => {
    expect(Object.keys(action.outputs)).not.toContain("pages-url");
  });

  /**
   * Runs the "Publish badge" script with the real CLI (action/src links to src) and a stand-in publish-badge.sh that
   * records the files it was given and the report it would publish.
   */
  function runStep(publishReport: string, files: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), "ms-pages-step-"));
    mkdirSync(join(dir, "w/.markscheme"), { recursive: true });
    mkdirSync(join(dir, "action/scripts"), { recursive: true });
    symlinkSync(new URL("src", root).pathname, join(dir, "action/src"));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, "w/.markscheme", name), content);
    writeFileSync(
      join(dir, "action/scripts/publish-badge.sh"),
      `printf '%s' "$MS_FILES" > "${join(dir, "files")}"\nreport="$(printf '%s' "$MS_FILES" | grep 'report.html$' || true)"\nif [ -n "$report" ]; then cp "$report" "${join(dir, "published.html")}"; fi\n`,
    );
    const r = spawnSync("bash", ["-c", publishStep.run as string], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, MS_WORKDIR: "w", MS_PUBLISH_RESULTS: "false", MS_PUBLISH_REPORT: publishReport, GITHUB_ACTION_PATH: join(dir, "action") },
    });
    const published = join(dir, "published.html");
    return {
      status: r.status,
      stdout: r.stdout,
      files: existsSync(join(dir, "files")) ? readFileSync(join(dir, "files"), "utf8").split("\n") : [],
      report: existsSync(published) ? readFileSync(published, "utf8") : undefined,
    };
  }

  const FORGED = "<!DOCTYPE html><html><body><img src=x onerror=alert(1)></body></html>";
  const RESULTS = JSON.stringify(baseRun({ suite: "regenerated suite" }));

  it("publishes no report unless asked", () => {
    const r = runStep("false", { "score.json": "{}", "results.json": RESULTS, "report.html": FORGED });
    expect(r.files).toEqual(["w/.markscheme/score.json"]);
    expect(r.report).toBeUndefined();
  });

  it("renders the report again from results.json and never hands on the report.html it found", () => {
    const r = runStep("true", { "score.json": "{}", "results.json": RESULTS, "report.html": FORGED });
    expect(r.status, r.stdout).toBe(0);
    expect(r.files[0]).toBe("w/.markscheme/score.json");
    expect(r.files).toHaveLength(2);
    expect(r.files[1]).toMatch(/\/report\.html$/);
    expect(r.files[1]).not.toContain(".markscheme");
    expect(r.report).toBe(renderHtmlReport(JSON.parse(RESULTS) as RunResult));
  });

  it("warns and publishes the rest when there is no results.json", () => {
    const r = runStep("true", { "score.json": "{}", "report.html": FORGED });
    expect(r.status).toBe(0);
    expect(r.files).toEqual(["w/.markscheme/score.json"]);
    expect(r.stdout).toContain("::warning::No results.json was produced, so the report was not published.");
  });

  it("publishes nothing when results.json cannot be rendered", () => {
    const r = runStep("true", { "score.json": "{}", "results.json": JSON.stringify({ schema: "markscheme.run/v1" }), "report.html": FORGED });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("::error::The report could not be rendered from results.json, so nothing was published.");
    expect(r.files).toEqual([]);
  });

  it("installs the CLI's dependencies in mode publish only when the report is wanted", () => {
    const install = action.runs.steps.find((s) => s.name === "Install markscheme dependencies for the report") as Step;
    expect(install.if).toBe("inputs.mode == 'publish' && inputs.publish-report == 'true'");
    expect(install.run).toBe("npm ci --omit=dev --ignore-scripts --no-audit --no-fund");
    expect(action.runs.steps.indexOf(install)).toBeLessThan(action.runs.steps.indexOf(publishStep));
  });
});

describe("workflows", () => {
  it("the v2 example has a commented-out publish-report line with an explanation", () => {
    const text = read("examples/workflows/agent-repo-v2.yml");
    expect(text).toContain('# publish-report: "true"');
    const wf = parse(text) as Workflow;
    expect(wf.jobs.publish?.steps.find((s) => s.uses?.startsWith("boscofoulsham/markscheme"))?.with).not.toHaveProperty("publish-report");
  });

  it("the v2 example publishes only when the judge job wrote its judged results", () => {
    const wf = parse(read("examples/workflows/agent-repo-v2.yml")) as { jobs: Record<string, { if?: string; outputs?: Record<string, string>; steps: Step[] }> };
    const judge = wf.jobs.judge;
    const rejudge = judge?.steps.find((s) => s.with?.mode === "rejudge") as Step & { id?: string };
    expect(rejudge.id).toBe("rejudge");
    // judge-skipped is written with the score only once markscheme has written results, so it is empty after an early stop.
    expect(judge?.outputs).toEqual({ "results-written": "${{ steps.rejudge.outputs.judge-skipped != '' }}" });
    expect(action.outputs).toHaveProperty("judge-skipped");
    expect(wf.jobs.publish?.if).toContain("needs.judge.outputs.results-written == 'true'");
  });

  it("self-eval publishes its own report in the job that runs no suite code", () => {
    const wf = parse(read(".github/workflows/self-eval.yml")) as Workflow;
    const publish = wf.jobs.publish?.steps.find((s) => s.uses === "./");
    expect(publish?.with).toMatchObject({ mode: "publish", "publish-report": "true" });
    expect(wf.jobs.eval?.steps.find((s) => s.uses === "./")?.with).not.toHaveProperty("publish-report");
  });
});

describe("scripts/publish-badge.sh with a report", () => {
  const BADGE = JSON.stringify({ schemaVersion: 1, label: "markscheme", message: "90%", color: "green" });
  const TOKEN = "ghs_exampleTokenValue0123456789";
  const REPORT = renderHtmlReport(baseRun());

  function setup(files: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), "ms-pages-"));
    execFileSync("git", ["init", "--quiet", "--bare", join(dir, "srv/owner/repo.git")]);
    mkdirSync(join(dir, "in"));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, "in", name), content);
    const publish = (names: string[]) =>
      spawnSync("bash", [SCRIPT], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          MS_FILES: names.map((n) => join(dir, "in", n)).join("\n"),
          MS_BADGE_BRANCH: "badges",
          MS_TOKEN: TOKEN,
          GITHUB_SERVER_URL: `file://${join(dir, "srv")}`,
          GITHUB_REPOSITORY: "owner/repo",
        },
      });
    const remote = (...args: string[]) => execFileSync("git", ["--git-dir", join(dir, "srv/owner/repo.git"), ...args], { encoding: "utf8" }).trim();
    return { publish, remote };
  }

  it("pushes the report as index.html with .nojekyll and the badge, and nothing else", () => {
    const { publish, remote } = setup({ "score.json": BADGE, "report.html": REPORT });
    const r = publish(["score.json", "report.html"]);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(remote("ls-tree", "--name-only", "badges").split("\n")).toEqual([".nojekyll", "index.html", "score.json"]);
    expect(remote("show", "badges:index.html")).toBe(REPORT.trim());
    expect(remote("cat-file", "-s", "badges:.nojekyll")).toBe("0");
  });

  it("stays backwards compatible: without a report, no index.html or .nojekyll", () => {
    const { publish, remote } = setup({ "score.json": BADGE });
    expect(publish(["score.json"]).status).toBe(0);
    expect(remote("ls-tree", "--name-only", "badges")).toBe("score.json");
  });

  it.each([
    ["not html", "plain text"],
    ["a script", REPORT.replace("</body>", "<script>alert(1)</script></body>")],
    ["no policy", REPORT.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, "")],
    ["a loose policy", REPORT.replace("default-src 'none'", "default-src *")],
  ])("refuses a report with %s before any git command", (_name, html) => {
    const { publish } = setup({ "score.json": BADGE, "report.html": html });
    const r = publish(["score.json", "report.html"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("::error::report.html is not a markscheme report");
  });
});
