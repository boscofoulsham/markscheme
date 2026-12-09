// The report published to GitHub Pages: the fixed header the renderer writes, the checks scripts/publish-badge.sh
// makes before it pushes (real pushes to a local bare repository), and the action step that renders the report again.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { writeResults } from "../src/cli.ts";
import { REPORT_HEADER, renderHtmlReport } from "../src/report/index.ts";
import type { CliIo, RunResult } from "../src/types.ts";
import { baseRun, check } from "./report-helpers.ts";

const root = new URL("../", import.meta.url);
const ROOT = root.pathname;
const SCRIPT = new URL("scripts/publish-badge.sh", root).pathname;
const CLI = new URL("src/cli.ts", root).pathname;
const BADGE = JSON.stringify({ schemaVersion: 1, label: "markscheme", message: "90%", color: "green" });
const REFUSED = "::error::report.html is not a markscheme report";

interface Step {
  name?: string;
  run?: string;
}

/** A local bare repository standing in for GitHub, and the same environment the action gives the script. */
function server() {
  const dir = mkdtempSync(join(tmpdir(), "ms-publish-report-"));
  execFileSync("git", ["init", "--quiet", "--bare", join(dir, "srv/owner/repo.git")]);
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    MS_BADGE_BRANCH: "badges",
    MS_TOKEN: "ghs_exampleTokenValue0123456789",
    GITHUB_SERVER_URL: `file://${join(dir, "srv")}`,
    GITHUB_REPOSITORY: "owner/repo",
  };
  const remote = (...args: string[]) => execFileSync("git", ["--git-dir", join(dir, "srv/owner/repo.git"), ...args], { encoding: "utf8" });
  const branches = () => remote("for-each-ref", "--format=%(refname)").trim();
  return { dir, env, remote, branches };
}

/** Publishes score.json and the given report through scripts/publish-badge.sh. */
function publish(report: string) {
  const s = server();
  mkdirSync(join(s.dir, "in"));
  writeFileSync(join(s.dir, "in/score.json"), BADGE);
  writeFileSync(join(s.dir, "in/report.html"), report);
  const r = spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    env: { ...s.env, MS_FILES: `${join(s.dir, "in/score.json")}\n${join(s.dir, "in/report.html")}` },
  });
  return { ...r, ...s };
}

function expectRefused(report: string, reason: string) {
  const r = publish(report);
  expect(r.status, r.stdout + r.stderr).toBe(1);
  expect(r.stdout).toContain(REFUSED);
  expect(r.stdout).toContain(reason);
  expect(r.stdout).toContain("so nothing was published.");
  expect(r.branches()).toBe("");
}

const OUTSIDE_HEADER = "it does not begin with the exact header markscheme writes";
const BAD_SHAPE = "it has a tag markscheme does not write";
const FORBIDDEN = "a tag holds a script, an event attribute";
const CSP_META = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`;

/** The five reports a reviewer published through the earlier checks (doctype, the policy text somewhere, no "<script"). */
const CRAFTED: Array<[string, string]> = [
  ["the policy inside a comment, then an img with onerror", `<!DOCTYPE html>\n<html><head><!-- ${CSP_META} --></head><body><img src=x onerror=alert(1)></body></html>\n`],
  ["the policy in the body, then an svg with onload", `<!DOCTYPE html>\n<html><head></head><body>${CSP_META}<svg onload=alert(1)></svg></body></html>\n`],
  ["the real header, then a refresh to another site", `${REPORT_HEADER}<meta http-equiv="refresh" content="0;url=https://example.com/"></head><body>Moved</body></html>\n`],
  ["the policy inside the title, then an iframe with srcdoc", `<!DOCTYPE html>\n<html><head><title>${CSP_META}</title></head><body><iframe srcdoc="<b>hi</b>"></iframe></body></html>\n`],
  [
    "the policy inside noscript, then a javascript: link and a password form",
    `<!DOCTYPE html>\n<html><head><noscript>${CSP_META}</noscript></head><body><a href="javascript:alert(1)">Sign in</a><form action="https://example.com/"><input type="password" name="p"></form></body></html>\n`,
  ],
];

describe("REPORT_HEADER", () => {
  it("starts every report and is the header publish-badge.sh checks, byte for byte", () => {
    expect(renderHtmlReport(baseRun()).startsWith(REPORT_HEADER)).toBe(true);
    const script = readFileSync(SCRIPT, "utf8");
    const inScript = /<<'REPORT_HEADER'\n([\s\S]*?\n)REPORT_HEADER\n/.exec(script)?.[1];
    expect(inScript).toBe(REPORT_HEADER);
  });

  it("is the doctype, html, head and charset, then the two policies", () => {
    expect(REPORT_HEADER.split("\n")).toEqual([
      "<!DOCTYPE html>",
      '<html lang="en-GB">',
      "<head>",
      '<meta charset="utf-8">',
      CSP_META,
      `<meta http-equiv="Content-Security-Policy" content="form-action 'none'; base-uri 'none'; frame-src 'none'">`,
      "",
    ]);
  });

  it("is the only http-equiv in a report, and the report keeps its inline styles", () => {
    const html = renderHtmlReport(baseRun());
    expect(html.match(/http-equiv/gi)).toHaveLength(2);
    expect(html).toContain("<style>\n:root{");
  });
});

describe("scripts/publish-badge.sh refuses a report that is not markscheme's", () => {
  it.each(CRAFTED)("refuses %s, and pushes nothing", (_name, html) => {
    const r = publish(html);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain(REFUSED);
    expect(r.branches()).toBe("");
  });

  it.each(CRAFTED.filter(([, html]) => !html.startsWith(REPORT_HEADER)))("refuses %s for its header", (_name, html) => {
    expectRefused(html, OUTSIDE_HEADER);
  });

  // The same attacks after the exact header, so each later check is shown to hold on its own.
  it.each([
    ["an unquoted onerror", '<img src=x onerror=alert(1)>', BAD_SHAPE],
    ["an svg with onload", '<svg onload="alert(1)"></svg>', FORBIDDEN],
    ["a refresh to another site", '<meta http-equiv="refresh" content="0;url=https://example.com/">', FORBIDDEN],
    ["an iframe with srcdoc", '<iframe srcdoc="hello"></iframe>', FORBIDDEN],
    ["a javascript: link", '<a href="javascript:alert(1)">Sign in</a>', FORBIDDEN],
    ["a password form", '<form action="https://example.com/"><input type="password"></form>', FORBIDDEN],
    ["a script", "<script>alert(1)</script>", FORBIDDEN],
    ["a script in capitals", "<SCRIPT>alert(1)</SCRIPT>", FORBIDDEN],
    ["an object", '<object data="x"></object>', FORBIDDEN],
    ["an embed", '<embed src="x">', FORBIDDEN],
    ["a base element", '<base href="https://example.com/">', FORBIDDEN],
    ["an event attribute in capitals with a space before =", '<img src="x" ONERROR ="alert(1)">', FORBIDDEN],
    ["an event attribute after a slash", '<svg/onload="alert(1)">', FORBIDDEN],
    ["an event attribute straight after a quoted value", '<img src="x"onerror="alert(1)">', FORBIDDEN],
    ["an event attribute after a carriage return", '<img src="x"\ronerror="alert(1)">', FORBIDDEN],
    ["an event attribute on the next line", '<img src="x"\nonerror="alert(1)">', BAD_SHAPE],
    ["a > inside a value, hiding what follows", '<img alt=">" onerror="alert(1)">', BAD_SHAPE],
    ["a quote inside an attribute name", '<img a"b=">" onerror="alert(1)">', BAD_SHAPE],
    ["a single-quoted value", "<img src='x' onerror='alert(1)'>", BAD_SHAPE],
    ["a NUL byte before the tag", '\u0000<img src="x" onerror="alert(1)">', FORBIDDEN],
  ])("refuses the exact header followed by %s", (_name, tag, reason) => {
    expectRefused(`${REPORT_HEADER}</head><body>${tag}</body></html>\n`, reason);
  });

  it("refuses the existing checks' cases: no policy, a loose policy, a lowercase doctype", () => {
    const html = renderHtmlReport(baseRun());
    expectRefused(html.replace(CSP_META, ""), OUTSIDE_HEADER);
    expectRefused(html.replace("default-src 'none'", "default-src *"), OUTSIDE_HEADER);
    expectRefused(html.replace("<!DOCTYPE html>", "<!doctype html>"), OUTSIDE_HEADER);
    expectRefused(html.replace("form-action 'none'; ", ""), OUTSIDE_HEADER);
  });

  it("refuses a report larger than 20 MB before reading it", () => {
    expectRefused(REPORT_HEADER + "a".repeat(20 * 1024 * 1024), "it is larger than 20 MB");
  });
});

describe("scripts/publish-badge.sh accepts a real report", () => {
  it("publishes a report written by markscheme report, unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-publish-genuine-"));
    const run = baseRun({
      cases: [
        { caseId: "a", output: "hello", exitCode: 0, durationMs: 12, checks: [check()] },
        { caseId: "b", output: "bye", exitCode: 1, durationMs: 40, checks: [check({ id: "case:b/contains#0", status: "fail", score: 0, message: "missing hello" })] },
      ],
    });
    writeFileSync(join(dir, "results.json"), JSON.stringify(run));
    execFileSync("node", [CLI, "report", "--results", join(dir, "results.json"), "--out", join(dir, "report.html")], { cwd: dir });
    const html = readFileSync(join(dir, "report.html"), "utf8");
    const r = publish(html);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.remote("show", "badges:index.html")).toBe(html);
  });

  it("accepts case text that only mentions what is refused in a tag, because the report escapes it", () => {
    const output = [
      '<img src=x onerror=alert(1)> <a href="javascript:alert(1)">x</a> <iframe srcdoc="y"></iframe>',
      'Use onclick="go()" or <meta http-equiv="refresh">; <script>alert(1)</script>',
      // A case whose output is a whole report, as in markscheme's own self-eval.
      renderHtmlReport(baseRun()),
    ].join("\n");
    const html = renderHtmlReport(baseRun({ suite: 'onload="x" http-equiv', cases: [{ caseId: "web", output, exitCode: 0, durationMs: 1, checks: [check()] }] }));
    const r = publish(html);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.remote("show", "badges:index.html")).toBe(html);
  });
});

describe("the action's publish step with the real script", () => {
  const action = parse(readFileSync(new URL("action.yml", root), "utf8")) as { runs: { steps: Step[] } };
  const publishStep = action.runs.steps.find((s) => s.name === "Publish badge") as Step;

  it("pushes the report rendered from results.json, never the report.html the earlier job left", () => {
    const s = server();
    const run = baseRun({ suite: "rendered again" });
    mkdirSync(join(s.dir, "w/.markscheme"), { recursive: true });
    writeFileSync(join(s.dir, "w/.markscheme/score.json"), BADGE);
    writeFileSync(join(s.dir, "w/.markscheme/results.json"), JSON.stringify(run));
    writeFileSync(join(s.dir, "w/.markscheme/report.html"), CRAFTED[2]?.[1] ?? "");
    const r = spawnSync("bash", ["-c", publishStep.run as string], {
      cwd: s.dir,
      encoding: "utf8",
      env: { ...s.env, MS_WORKDIR: "w", MS_PUBLISH_RESULTS: "false", MS_PUBLISH_REPORT: "true", GITHUB_ACTION_PATH: ROOT },
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(s.remote("ls-tree", "--name-only", "badges").trim().split("\n")).toEqual([".nojekyll", "index.html", "score.json"]);
    expect(s.remote("show", "badges:index.html")).toBe(renderHtmlReport(run));
  });

  it("pushes nothing when results.json is not a valid results file", () => {
    const s = server();
    mkdirSync(join(s.dir, "w/.markscheme"), { recursive: true });
    writeFileSync(join(s.dir, "w/.markscheme/score.json"), BADGE);
    writeFileSync(join(s.dir, "w/.markscheme/results.json"), JSON.stringify({ ...baseRun(), threshold: "<script>" }));
    const r = spawnSync("bash", ["-c", publishStep.run as string], {
      cwd: s.dir,
      encoding: "utf8",
      env: { ...s.env, MS_WORKDIR: "w", MS_PUBLISH_RESULTS: "false", MS_PUBLISH_REPORT: "true", GITHUB_ACTION_PATH: ROOT },
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("::error::The report could not be rendered from results.json, so nothing was published.");
    expect(s.branches()).toBe("");
  });
});

describe("judge-skipped, the signal the v2 template's publish job waits for", () => {
  it("is written once results are written", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-publish-output-"));
    const io: CliIo = { stdout: () => {}, stderr: () => {}, env: { GITHUB_OUTPUT: join(dir, "out") }, cwd: dir };
    await writeResults(baseRun() as RunResult, join(dir, ".markscheme"), io);
    expect(readFileSync(join(dir, "out"), "utf8")).toContain("judge-skipped=0\n");
  });

  it("is not written when rejudge stops early", () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-publish-output-"));
    writeFileSync(join(dir, "out"), "");
    const r = spawnSync("node", [CLI, "rejudge", "--results", "missing.json", "--out", ".markscheme"], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: join(dir, "out") },
    });
    expect(r.status).toBe(2);
    expect(readFileSync(join(dir, "out"), "utf8")).not.toContain("judge-skipped");
    expect(existsSync(join(dir, ".markscheme/score.json"))).toBe(false);
  });
});
