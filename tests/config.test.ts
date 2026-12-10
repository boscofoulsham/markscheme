import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, compileRegex, loadSuite, parseSuite } from "../src/config.ts";

const FIXTURES = resolve(import.meta.dirname, "fixtures/engine");

function issuesFor(yaml: string, baseDir = FIXTURES): string[] {
  try {
    parseSuite(yaml, baseDir);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).issues;
  }
  throw new Error("expected a ConfigError");
}

describe("parseSuite", () => {
  it("maps snake_case to camelCase and applies defaults", () => {
    const s = parseSuite(
      `
name: demo
require_judge: true
judge: mock
run:
  command: node agent.js
  timeout_ms: 5000
  cwd: sub
cases:
  - id: a
    input: hi
    vars: { count: 3, flag: true }
    assert:
      - type: contains
        value: hello
      - type: british-english
        value: { allow_ize: true }
`,
      FIXTURES,
    );
    expect(s).toEqual({
      version: 1,
      name: "demo",
      threshold: 0.8,
      judge: "mock",
      requireJudge: true,
      run: { command: "node agent.js", timeoutMs: 5000, cwd: "sub" },
      cases: [
        {
          id: "a",
          input: "hi",
          vars: { count: "3", flag: "true" },
          assert: [
            { type: "contains", value: "hello" },
            { type: "british-english", value: { allowIze: true } },
          ],
        },
      ],
    });
  });

  it("merges cases from a JSONL cases_file after inline cases", async () => {
    const s = await loadSuite(join(FIXTURES, "suite.yml"));
    expect(s.cases.map((c) => c.id)).toEqual(["greets", "fixed", "from-file", "from-file-2"]);
    expect(s.threshold).toBe(0.75);
    expect(s.requireJudge).toBe(false);
    expect(s.run?.timeoutMs).toBe(10000);
  });

  it("reads a YAML cases_file with a top-level cases key", () => {
    const s = parseSuite("name: y\ncases_file: more-cases.yaml\n", FIXTURES);
    expect(s.cases).toEqual([{ id: "yaml-case", input: "q", output: "an answer", assert: [{ type: "equals", value: "an answer" }] }]);
  });

  it("reports field paths for bad values", () => {
    const issues = issuesFor(`
threshold: 1.5
cases:
  - id: a
    output: x
    assert:
      - type: contians
        value: x
      - type: max-length
        value: -1
      - type: regex
        value: "(unclosed"
  - id: b
    output: 4
`);
    expect(issues).toEqual(expect.arrayContaining([expect.stringMatching(/^threshold: must be between 0 and 1/)]));
    // The top-level schema fails first, so case problems show on the next attempt.
    const caseIssues = issuesFor(`
cases:
  - id: a
    output: x
    assert:
      - type: contians
        value: x
      - type: max-length
        value: -1
      - type: regex
        value: "(unclosed"
  - id: b
    output: 4
`);
    expect(caseIssues).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^cases\[0\]\.assert\[0\]\.type: unknown type "contians"; did you mean "contains"\? expected one of: contains/),
        expect.stringMatching(/^cases\[0\]\.assert\[1\]\.value: "max-length" needs a whole number/),
        expect.stringMatching(/^cases\[0\]\.assert\[2\]\.value: invalid regular expression/),
        expect.stringMatching(/^cases\[1\]\.output: expected a string/),
      ]),
    );
  });

  it("rejects unknown keys, including camelCase spellings", () => {
    const issues = issuesFor("requireJudge: true\ncases: [{ id: a, output: x }]\n");
    expect(issues.join("\n")).toMatch(/requireJudge/);
  });

  it("rejects duplicate ids, missing outputs without a command, and empty suites", () => {
    expect(issuesFor("cases: [{ id: a, output: x }, { id: a, output: y }]")).toEqual([
      'cases[1].id: duplicate case id "a" (also used by cases[0])',
    ]);
    expect(issuesFor("cases: [{ id: a, input: x }]")[0]).toMatch(/^cases\[0\]: case "a" has no "output" and the suite has no run.command/);
    expect(issuesFor("name: empty")[0]).toMatch(/^cases: at least one case/);
  });

  it("checks value shapes for each assertion type", () => {
    const yaml = (a: string) => `cases: [{ id: a, output: x, assert: [${a}] }]`;
    expect(issuesFor(yaml("{ type: contains }"))[0]).toMatch(/needs a non-empty string value/);
    expect(issuesFor(yaml("{ type: json-schema, value: 3 }"))[0]).toMatch(/needs a JSON schema object/);
    expect(issuesFor(yaml("{ type: exit-code, value: 1.5 }"))[0]).toMatch(/whole number/);
    expect(issuesFor(yaml("{ type: is-json, value: true }"))[0]).toMatch(/takes no value/);
    expect(issuesFor(yaml("{ type: british-english, value: { colour: 1 } }"))[0]).toMatch(/allow_ize/);
    expect(issuesFor(yaml("{ type: equals }"))[0]).toMatch(/needs a value/);
    expect(issuesFor(yaml("{ type: contains, value: x, weight: -1 }"))[0]).toMatch(/^cases\[0\]\.assert\[0\]\.weight: must be 0 or more/);
  });

  it("reports bad lines in a JSONL cases file by line number", () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-config-"));
    writeFileSync(join(dir, "c.jsonl"), '{"id": "ok", "output": "x"}\nnot json\n{"id": "bad", "output": 1}\n');
    const issues = issuesFor("cases_file: c.jsonl", dir);
    expect(issues[0]).toMatch(/^c\.jsonl:2: invalid JSON/);
    expect(issues[1]).toMatch(/^c\.jsonl:3\.output: expected a string/);
    expect(issuesFor("cases_file: missing.jsonl", dir)[0]).toMatch(/^cases_file: cannot read missing\.jsonl \(ENOENT\)/);
  });

  it("reports YAML syntax errors and non-mapping documents", () => {
    expect(issuesFor("cases: [unclosed")[0]).toMatch(/YAML could not be parsed/);
    expect(issuesFor("- a\n- b")[0]).toMatch(/expected a mapping/);
    expect(issuesFor("")[0]).toMatch(/empty/);
  });
});

describe("loadSuite", () => {
  it("throws a ConfigError for a missing file", async () => {
    await expect(loadSuite(join(FIXTURES, "nope.yml"))).rejects.toThrow(/file not found/);
  });
});

describe("compileRegex", () => {
  it("supports /pattern/flags and bare patterns", () => {
    expect(compileRegex("/hello/i").test("HELLO")).toBe(true);
    expect(compileRegex("hello").test("HELLO")).toBe(false);
    expect(compileRegex("a/b").test("a/b")).toBe(true);
  });
});

describe("closestAssertionType", () => {
  it("suggests the nearest type for a typo, and nothing for an unrelated word", async () => {
    const { closestAssertionType } = await import("../src/config.ts");
    expect(closestAssertionType("contians")).toBe("contains");
    expect(closestAssertionType("tool-calld")).toBe("tool-called");
    expect(closestAssertionType("Contains")).toBe("contains");
    expect(closestAssertionType("banana-bread")).toBeNull();
  });
});
