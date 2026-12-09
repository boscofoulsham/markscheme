import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, parseSuite } from "../src/config.ts";
import { evaluateAssertion } from "../src/assertions.ts";

const exampleDir = resolve(import.meta.dirname, "../examples/memory-pack");
const cli = resolve(import.meta.dirname, "../src/cli.ts");

const suiteWith = (assertion: string) => `cases:\n  - id: c\n    output: hello\n    assert:\n      - ${assertion}\n`;
const issuesOf = (text: string): string[] => {
  try {
    parseSuite(text, ".");
  } catch (err) {
    if (err instanceof ConfigError) return err.issues;
    throw err;
  }
  return [];
};

describe("memory assertions in a suite config", () => {
  it("accepts both types, with and without a value", () => {
    const suite = parseSuite(
      `cases:
  - id: c
    output: hello
    assert:
      - type: stale-fact
        value: { current: [a, b], stale: c, case_sensitive: true }
      - type: privacy-leak
      - type: privacy-leak
        value: { categories: [email], patterns: ["/x/i"], allow: ["@a.example"] }
`,
      ".",
    );
    expect(suite.cases[0]?.assert.map((a) => a.type)).toEqual(["stale-fact", "privacy-leak", "privacy-leak"]);
  });

  it("gives a specific message for a bad stale-fact value", () => {
    expect(issuesOf(suiteWith("{ type: stale-fact, value: { current: a } }"))[0]).toMatch(/value: "stale-fact" needs "stale"/);
    expect(issuesOf(suiteWith("{ type: stale-fact }"))[0]).toMatch(/needs \{ current, stale \}/);
  });

  it("gives a specific message for a bad privacy-leak value", () => {
    expect(issuesOf(suiteWith("{ type: privacy-leak, value: { categories: [passport] } }"))[0]).toMatch(/unknown category "passport"/);
    expect(issuesOf(suiteWith('{ type: privacy-leak, value: { patterns: ["/(/"] } }'))[0]).toMatch(/invalid regular expression/);
  });

  it("refuses retrieval-only keys on the new types", () => {
    expect(issuesOf(suiteWith("{ type: privacy-leak, k: 3 }"))[0]).toMatch(/only used by "retrieval"/);
  });
});

describe("memory assertions through evaluateAssertion", () => {
  it("returns a scored check with the assertion name", async () => {
    const r = await evaluateAssertion(
      { type: "stale-fact", name: "city", value: { current: "Leeds", stale: "Bristol" } },
      { caseId: "c", index: 0, output: "Bristol", exitCode: 0 },
    );
    expect(r).toMatchObject({ id: "case:c/stale-fact#0", kind: "stale-fact", status: "fail", score: 0, judged: false });
    expect(r.message).toBe('city: stale value leaked: "Bristol"; current value missing: "Leeds"');
  });

  it("reports a value problem as an error, not a crash", async () => {
    const r = await evaluateAssertion({ type: "stale-fact", value: 5 }, { caseId: "c", index: 1, output: "x", exitCode: 0 });
    expect(r.status).toBe("error");
  });
});

describe("examples/memory-pack", () => {
  const run = (config: string) =>
    spawnSync("node", [cli, "run", "--config", config, "--out", resolve(exampleDir, "../../.markscheme/test-memory-pack", config)], { cwd: exampleDir, encoding: "utf8" });

  it("passes with the careful agent", () => {
    const r = run("markscheme.yml");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("pocketnote-memory: 100% (threshold 100%) PASSED");
    expect(r.stdout).toContain("7 pass, 0 fail, 0 error");
  });

  it("fails with the careless agent and masks what it leaked", () => {
    const r = run("bad.yml");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("4 fail");
    const summary = readFileSync(resolve(exampleDir, "../../.markscheme/test-memory-pack/bad.yml/summary.md"), "utf8");
    expect(summary).toContain('stale value leaked: "Bristol"');
    expect(summary).toContain("card-number 41************11");
    expect(summary).not.toContain("4111 1111 1111 1111");
    expect(summary).not.toContain("wren.alder@mail.example.com");
  });
});
