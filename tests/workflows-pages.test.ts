// S3: optional GitHub Pages publishing of the report. The action pushes report.html to the badge branch as index.html,
// only on a push to the default branch, with the token in the environment and never interpolated into a script.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { renderHtmlReport } from "../src/report/index.ts";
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

  it("adds the report to the file list only when asked and present", () => {
    const run = (publishReport: string, withReport: boolean) => {
      const dir = mkdtempSync(join(tmpdir(), "ms-pages-step-"));
      mkdirSync(join(dir, "w/.markscheme"), { recursive: true });
      mkdirSync(join(dir, "action/scripts"), { recursive: true });
      writeFileSync(join(dir, "w/.markscheme/score.json"), "{}");
      if (withReport) writeFileSync(join(dir, "w/.markscheme/report.html"), "<html>");
      writeFileSync(join(dir, "action/scripts/publish-badge.sh"), `printf '%s' "$MS_FILES" > "${join(dir, "files")}"\n`);
      const r = spawnSync("bash", ["-c", publishStep.run as string], {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: process.env.PATH, MS_WORKDIR: "w", MS_PUBLISH_RESULTS: "false", MS_PUBLISH_REPORT: publishReport, GITHUB_ACTION_PATH: join(dir, "action") },
      });
      return { stdout: r.stdout, files: readFileSync(join(dir, "files"), "utf8").split("\n") };
    };
    expect(run("false", true).files).toEqual(["w/.markscheme/score.json"]);
    expect(run("true", true).files).toEqual(["w/.markscheme/score.json", "w/.markscheme/report.html"]);
    const missing = run("true", false);
    expect(missing.files).toEqual(["w/.markscheme/score.json"]);
    expect(missing.stdout).toContain("::warning::No report.html was produced");
  });
});

describe("workflows", () => {
  it("the v2 example has a commented-out publish-report line with an explanation", () => {
    const text = read("examples/workflows/agent-repo-v2.yml");
    expect(text).toContain('# publish-report: "true"');
    const wf = parse(text) as Workflow;
    expect(wf.jobs.publish?.steps.find((s) => s.uses?.startsWith("boscofoulsham/markscheme"))?.with).not.toHaveProperty("publish-report");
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
