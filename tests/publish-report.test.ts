// The report published to GitHub Pages: the fixed header the renderer writes, the checks scripts/publish-badge.sh
// makes before it pushes (real pushes to a local bare repository), and the action step that renders the report again.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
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
const NOT_PRINTABLE = "a tag holds a control character, a no-break space or another character outside printable ASCII";
const BAD_SHAPE = "a tag does not have the shape markscheme writes";
const ELEMENT = "it has an element markscheme never writes";
const ATTRIBUTE = "a tag has an attribute markscheme never writes";
const LINK = "a link goes somewhere other than a section of the report";
const REFERENCE = "an attribute value holds a character reference";
const VALUE = "an attribute value holds a character other than";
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
    ["an svg with onload", '<svg onload="alert(1)"></svg>', ELEMENT],
    ["a refresh to another site", '<meta http-equiv="refresh" content="0;url=https://example.com/">', ATTRIBUTE],
    ["an iframe with srcdoc", '<iframe srcdoc="hello"></iframe>', ELEMENT],
    ["a javascript: link", '<a href="javascript:alert(1)">Sign in</a>', LINK],
    ["a password form", '<form action="https://example.com/"><input type="password"></form>', ELEMENT],
    ["a script", "<script>alert(1)</script>", ELEMENT],
    ["a script in capitals", "<SCRIPT>alert(1)</SCRIPT>", BAD_SHAPE],
    ["an object", '<object data="x"></object>', ELEMENT],
    ["an embed", '<embed src="x">', ELEMENT],
    ["a base element", '<base href="https://example.com/">', ELEMENT],
    ["an event attribute on an element markscheme writes", '<p class="muted" onclick="alert(1)">', ATTRIBUTE],
    ["a style attribute", '<span style="position:fixed">', ATTRIBUTE],
    ["an event attribute in capitals with a space before =", '<p class="x" ONERROR ="alert(1)">', BAD_SHAPE],
    ["an event attribute after a slash", '<p/onclick="alert(1)">', BAD_SHAPE],
    ["an event attribute straight after a quoted value", '<p class="x"onclick="alert(1)">', BAD_SHAPE],
    ["an event attribute after a carriage return", '<p class="x"\ronclick="alert(1)">', NOT_PRINTABLE],
    ["an event attribute after a tab", '<p class="x"\tonclick="alert(1)">', NOT_PRINTABLE],
    ["an event attribute on the next line", '<p class="x"\nonclick="alert(1)">', BAD_SHAPE],
    ["a > inside a value, hiding what follows", '<p class=">" onclick="alert(1)">', BAD_SHAPE],
    ["a quote inside an attribute name", '<p a"b=">" onclick="alert(1)">', BAD_SHAPE],
    ["a single-quoted value", "<p class='x' onclick='alert(1)'>", BAD_SHAPE],
    ["a NUL byte before the tag", '\u0000<img src="x" onerror="alert(1)">', ELEMENT],
    ["a NUL byte inside the tag", '<p class="x"\u0000onclick="alert(1)">', NOT_PRINTABLE],
    ["a comment", "<!-- hidden -->", BAD_SHAPE],
    ["a second doctype", "<!DOCTYPE html>", BAD_SHAPE],
    ["a processing instruction", '<?xml version="1.0"?>', BAD_SHAPE],
    ["a closing tag with an attribute", '</p class="x">', BAD_SHAPE],
    ["two spaces between attributes", '<p class="x"  id="y">', BAD_SHAPE],
    ["a link to the same page under another name", '<a href="#main2">x</a>', LINK],
    ["a link with no value", "<a href>x</a>", LINK],
    ["an empty link", '<a href="">x</a>', LINK],
    ["a named character reference in a class", '<span class="a&colon;b">', REFERENCE],
    ["a numeric character reference in an id", '<p id="&#106;s">', REFERENCE],
    ["a colon in a value", '<span class="a:b">', VALUE],
    ["a slash in a value", '<p id="a/b">', VALUE],
    ["brackets in a value", '<div class="x(1)">', VALUE],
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

/** The files a reviewer pushed through the deny list that came before the allowlist: all start with the exact header. */
const REVIEWED: Array<[string, string, string]> = [
  ["a style element and a sign-in link to another site", '<style>body{font:2em serif}</style><a href="https://evil.example/login">Sign in with GitHub</a>', LINK],
  ["a frameset", '<frameset><frame src="https://evil.example/"></frameset>', ELEMENT],
  ["a javascript link written with a character reference", '<a href="javascript&#58;alert(1)">x</a>', LINK],
  ["a dns-prefetch link element", '<link rel="dns-prefetch" href="//evil.example">', ELEMENT],
  ["a portal", '<portal src="https://evil.example/"></portal>', ELEMENT],
  ["a no-break space before onerror", '<p class="x"\u00a0onerror="alert(1)">', NOT_PRINTABLE],
  ["a \\x01 byte before onerror", '<p class="x"\u0001onerror="alert(1)">', NOT_PRINTABLE],
];

describe("scripts/publish-badge.sh refuses what the reviewer published through the deny list", () => {
  it.each(REVIEWED)("refuses the exact header followed by %s", (_name, tag, reason) => {
    expectRefused(`${REPORT_HEADER}</head><body>${tag}</body></html>\n`, reason);
  });

  it.each(REVIEWED)("refuses %s placed inside a real report", (_name, tag, reason) => {
    expectRefused(renderHtmlReport(baseRun()).replace("<main ", `${tag}<main `), reason);
  });
});

/** Text a hostile agent might write: every crafted tag above, entities, quotes, control characters and a whole report. */
const PAYLOAD = [...REVIEWED.map(([, tag]) => tag), '<img src=x onerror=alert(1)> & &amp; &#58; &colon; \'single\' "double"', "\u0000\u0001\t\r", REPORT_HEADER].join("\n");

const hostileUsage = { llmCalls: 2, toolCalls: 3, inputTokens: 1200, outputTokens: 300, costUsd: null, latencyMs: 2500, unpricedModels: [PAYLOAD] };

/** A results file with PAYLOAD in every string the renderer shows, and every optional section and branch filled in. */
function hostileResults(): object {
  const check = (status: string, score: number) => ({
    id: PAYLOAD,
    kind: PAYLOAD,
    status,
    score,
    weight: 1,
    judged: status !== "pass",
    message: PAYLOAD,
    location: { file: PAYLOAD, line: 3 },
    details: { note: PAYLOAD },
  });
  const attempt = (n: number, passed: boolean | null) => ({
    attempt: n,
    output: PAYLOAD,
    exitCode: passed === null ? null : 0,
    durationMs: 1500,
    score: passed === null ? null : passed ? 1 : 0,
    passed,
  });
  const reliability = (n: number) => ({ n, passes: 1, passRate: 0.5, wilson: { lo: 0.1, hi: 0.9 }, k: n, passAtK: 0.75, passHatK: 0.25, meanScore: 0.5, scoreVariance: 0.25 });
  return {
    ...baseRun({ suite: PAYLOAD, startedAt: PAYLOAD, finishedAt: PAYLOAD, harnessVersion: PAYLOAD, passed: false, failureReasons: [PAYLOAD] }),
    judge: { id: PAYLOAD, available: false },
    summary: { deterministic: 0.5, judged: 0.5, overall: 0.5, counts: { pass: 1, fail: 1, skipped: 1, error: 1 }, judgeSkipped: 1 },
    cases: [
      {
        caseId: PAYLOAD,
        input: PAYLOAD,
        output: PAYLOAD,
        exitCode: null,
        durationMs: 1500,
        checks: [check("fail", 0), check("skipped", 0), check("error", 0), check("pass", 1)],
        attempts: [attempt(1, null), attempt(2, true), attempt(3, false)],
        reliability: { ...reliability(2), skippedAttempts: 1 },
        usage: hostileUsage,
        traceFiles: [PAYLOAD],
      },
      { caseId: "steady", output: "ok", exitCode: 0, durationMs: 4, checks: [check("pass", 1)], attempts: [attempt(1, true), attempt(2, true), attempt(3, false)], reliability: reliability(3) },
    ],
    retrieval: { checks: 2, errored: 1, k: null, recall_at_k: 0.5, mrr: 0.5, ndcg_at_k: 0.5 },
    reliability: {
      ...reliability(2),
      cases: 2,
      passRateInterval: { lo: 0.2, hi: 0.8 },
      usage: hostileUsage,
      perAttempt: { costUsd: null, latencyMs: 500, inputTokens: 200, outputTokens: 50 },
    },
  };
}

/** A calibration file with PAYLOAD in every string the renderer shows. */
function hostileCalibration(): object {
  const metrics = { n: 10, tp: 4, fp: 1, tn: 4, fn: 1, unknown: 1, tpr: 0.8, tnr: 0.8, accuracy: 0.8, kappa: 0.6 };
  return {
    schema: "markscheme.calibration/v1",
    createdAt: PAYLOAD,
    rubric: { id: PAYLOAD, sha256: PAYLOAD },
    judge: { id: PAYLOAD, source: "live" },
    metrics: { dev: metrics, test: metrics },
    correctedPassRate: { observed: 0.4, corrected: 0.5, lo: 0.3, hi: 0.7, n: 20 },
    warnings: [PAYLOAD],
  };
}

/** Every .json file under examples/ whose schema is the one given, as paths relative to the repository. */
function examplesWithSchema(schema: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".json") && (JSON.parse(readFileSync(path, "utf8")) as { schema?: unknown }).schema === schema) found.push(relative(ROOT, path));
    }
  };
  walk(join(ROOT, "examples"));
  return found.sort();
}

const EXAMPLE_RESULTS = examplesWithSchema("markscheme.run/v1");
const EXAMPLE_CALIBRATIONS = examplesWithSchema("markscheme.calibration/v1");

/** Renders a report with the real CLI, as the action does, and returns its HTML. */
function renderWithCli(results: string, calibrations: string[] = []): string {
  const out = join(mkdtempSync(join(tmpdir(), "ms-publish-render-")), "report.html");
  execFileSync("node", [CLI, "report", "--results", results, ...calibrations.flatMap((c) => ["--calibration", c]), "--out", out], { cwd: ROOT });
  return readFileSync(out, "utf8");
}

/** The hostile results and calibration files written to a temporary folder, rendered with the real CLI. */
function renderHostile(): string {
  const dir = mkdtempSync(join(tmpdir(), "ms-publish-hostile-"));
  writeFileSync(join(dir, "results.json"), JSON.stringify(hostileResults()));
  writeFileSync(join(dir, "calibration.json"), JSON.stringify(hostileCalibration()));
  return renderWithCli(join(dir, "results.json"), [join(dir, "calibration.json")]);
}

/** Each report the fixtures give: every example results file alone, one with every example calibration, the hostile one. */
function fixtureReports(): Array<[string, string]> {
  return [
    ...EXAMPLE_RESULTS.map((file): [string, string] => [file, renderWithCli(file)]),
    [`${EXAMPLE_RESULTS[0]} with every example calibration`, renderWithCli(EXAMPLE_RESULTS[0] ?? "", EXAMPLE_CALIBRATIONS)],
    ["a hostile results file and calibration", renderHostile()],
  ];
}

describe("scripts/publish-badge.sh accepts every report markscheme renders", () => {
  it("has example results and calibrations to render", () => {
    expect(EXAMPLE_RESULTS.length).toBeGreaterThanOrEqual(3);
    expect(EXAMPLE_CALIBRATIONS.length).toBeGreaterThanOrEqual(1);
  });

  it.each(EXAMPLE_RESULTS)("publishes the report of %s, unchanged", (file) => {
    const html = renderWithCli(file);
    const r = publish(html);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.remote("show", "badges:index.html")).toBe(html);
  });

  it("publishes a report with every example calibration", () => {
    const html = renderWithCli(EXAMPLE_RESULTS[0] ?? "", EXAMPLE_CALIBRATIONS);
    expect(html).toContain('id="calibration"');
    const r = publish(html);
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it("publishes the report of a results file with the crafted tags as text in every string", () => {
    const html = renderHostile();
    for (const id of ["reliability", "retrieval", "calibration", "h-reasons"]) expect(html).toContain(`id="${id}"`);
    expect(html).toContain("<strong>");
    expect(html).not.toContain("evil.example/login\"");
    const r = publish(html);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.remote("show", "badges:index.html")).toBe(html);
  });
});

/** The value of NAME='a|b|c' in publish-badge.sh, as a sorted list. */
function scriptAllowlist(name: string): string[] {
  const value = new RegExp(`^${name}='([^']*)'$`, "m").exec(readFileSync(SCRIPT, "utf8"))?.[1];
  if (value === undefined) throw new Error(`${name} is not set in ${SCRIPT}`);
  return value.split("|").sort();
}

/** The element names, attribute names and link targets in the tags of a report after its header. */
function written(html: string): { elements: Set<string>; attributes: Set<string>; links: Set<string> } {
  const found = { elements: new Set<string>(), attributes: new Set<string>(), links: new Set<string>() };
  for (const [tag] of html.slice(REPORT_HEADER.length).matchAll(/<[^>]*>/g)) {
    const name = /^<\/?([a-z][a-z0-9]*)/.exec(tag)?.[1];
    found.elements.add(name ?? tag);
    for (const [, attribute, value] of tag.matchAll(/ ([a-z][a-z-]*)(?:="([^"]*)")?/g)) {
      found.attributes.add(attribute ?? "");
      if (attribute === "href") found.links.add((value ?? "").replace(/^#/, ""));
    }
  }
  return found;
}

describe("publish-badge.sh's allowlists match what src/report writes", () => {
  const reports = fixtureReports();
  const all = { elements: new Set<string>(), attributes: new Set<string>(), links: new Set<string>() };
  for (const [, html] of reports) {
    const w = written(html);
    for (const key of ["elements", "attributes", "links"] as const) for (const name of w[key]) all[key].add(name);
  }

  // Fails when the renderer starts writing an element, attribute or link that the script would refuse, and when the
  // script allows a name the renderer no longer writes, so the lists stay exactly the renderer's.
  it("lists exactly the elements the fixture reports hold", () => {
    expect([...all.elements].sort()).toEqual(scriptAllowlist("REPORT_ELEMENTS"));
  });

  it("lists exactly the attributes the fixture reports hold", () => {
    expect([...all.attributes].sort()).toEqual(scriptAllowlist("REPORT_ATTRIBUTES"));
  });

  it("lists exactly the link targets the fixture reports hold", () => {
    expect([...all.links].sort()).toEqual(scriptAllowlist("REPORT_LINK_TARGETS"));
  });

  // The fixtures cannot reach a branch added later, so the renderer's source is read too: every element and attribute
  // it names in a string (outside the fixed header) must be allowed. Bare attributes such as open are covered above.
  it("allows every element and attribute named in the renderer's source", () => {
    const dir = new URL("src/report/", root);
    const source = readdirSync(dir)
      .filter((f) => f.endsWith(".ts") && f !== "cli.ts")
      .map((f) => readFileSync(new URL(f, dir), "utf8").replace(REPORT_HEADER, ""))
      .join("\n");
    const elements = new Set([...source.matchAll(/<\/?([a-z][a-z0-9]*)(?=[\s>$])/g)].map((m) => m[1]));
    const attributes = new Set([...source.matchAll(/ ([a-z][a-z-]*)="/g)].map((m) => m[1]));
    expect(elements.size).toBeGreaterThan(20);
    expect([...elements].filter((e) => !scriptAllowlist("REPORT_ELEMENTS").includes(e ?? ""))).toEqual([]);
    expect([...attributes].filter((a) => !scriptAllowlist("REPORT_ATTRIBUTES").includes(a ?? ""))).toEqual([]);
  });

  it("is the list docs/pages.md gives", () => {
    const docs = readFileSync(new URL("docs/pages.md", root), "utf8");
    // The names in code spans after the bullet's first colon, up to its "So" sentence of examples that are refused.
    const listed = (lead: string) => {
      const line = docs.split("\n").find((l) => l.includes(lead)) ?? "";
      const names = line.slice(line.indexOf(": ")).split(". So")[0] ?? "";
      return [...names.matchAll(/`#?([a-z0-9-]+)`/g)].map((m) => m[1]).sort();
    };
    expect(listed("every element, opening or closing")).toEqual(scriptAllowlist("REPORT_ELEMENTS"));
    expect(listed("every attribute is one markscheme writes")).toEqual(scriptAllowlist("REPORT_ATTRIBUTES"));
    expect(listed("every `href` is exactly")).toEqual(scriptAllowlist("REPORT_LINK_TARGETS"));
  });

  it("writes only plain attribute values: no character reference, colon, slash or quote", () => {
    for (const [name, html] of reports) {
      for (const [, value] of html.slice(REPORT_HEADER.length).matchAll(/="([^"]*)"/g)) expect(value, name).toMatch(/^[A-Za-z0-9 ,=#-]*$/);
    }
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
