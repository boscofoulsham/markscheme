import { describe, expect, it } from "vitest";
import { UsageError } from "../src/errors.ts";
import { HANDBACK_LIMITS, normaliseHandback } from "../src/verify/handback.ts";

describe("normaliseHandback", () => {
  it("takes contract B input with string and object claims and commands", () => {
    const { handback, warnings } = normaliseHandback({
      task: "add a flag",
      claims: ["all tests pass", { text: "added --version", evidence: "src/cli.js" }],
      files_changed: ["src/cli.js"],
      commands_run: ["npm test", { command: "node cli.js --version", result: "1.0.0" }],
      builder: { agent: "nova-agent", model: "nova-1", lab: "openai" },
      run_id: "run_1",
      id: "hb_1",
    });
    expect(warnings).toEqual([]);
    expect(handback).toEqual({
      task: "add a flag",
      claims: [{ text: "all tests pass" }, { text: "added --version", evidence: "src/cli.js" }],
      files_changed: ["src/cli.js"],
      commands_run: [{ command: "npm test" }, { command: "node cli.js --version", result: "1.0.0" }],
      builder: { agent: "nova-agent", model: "nova-1", lab: "openai" },
      run_id: "run_1",
      id: "hb_1",
    });
  });

  it("takes a markscheme.handback/v1 record", () => {
    const { handback, warnings } = normaliseHandback({
      schema: "markscheme.handback/v1", id: "hb_2", ts: "2026-12-05T10:00:00Z", agent: "claude-code", model: "claude-x",
      client: "work", repo: "demo", task: "fix it", claims: ["fixed the bug"],
      tests_run: [{ command: "npm test", result: "pass", summary: "3 passed" }], files_changed: ["a.js"], commit: "abc",
    });
    expect(warnings).toEqual([]);
    expect(handback.commands_run).toEqual([{ command: "npm test", result: "pass: 3 passed" }]);
    expect(handback.builder).toEqual({ agent: "claude-code", model: "claude-x" });
    expect(handback.id).toBe("hb_2");
  });

  it("ignores unknown fields with a warning", () => {
    const { handback, warnings } = normaliseHandback({ task: "t", claims: [], mood: "great", builder: { agent: "a", colour: "red", lab: "nowhere" } });
    expect(handback.claims).toEqual([]);
    expect(warnings.join(" ")).toContain("mood");
    expect(warnings.join(" ")).toContain("colour");
    expect(warnings.join(" ")).toContain("lab");
    expect(handback.builder).toEqual({ agent: "a" });
  });

  it.each([null, 3, "text", [], { claims: "all done" }, { claims: [3] }, { claims: [{ evidence: "x" }] }, { task: 7 }, { commands_run: "npm test" }, { files_changed: [1] }])(
    "rejects nonsense %j", (raw) => { expect(() => normaliseHandback(raw)).toThrow(UsageError); });

  it("refuses to drop or cut claims, since the false part could be what was cut", () => {
    expect(() => normaliseHandback({ claims: Array.from({ length: HANDBACK_LIMITS.claims + 1 }, (_, i) => `claim ${i}`) })).toThrow(UsageError);
    expect(() => normaliseHandback({ claims: ["x".repeat(HANDBACK_LIMITS.claimChars + 1)] })).toThrow(UsageError);
  });

  it("cuts an over-long task and lists with a warning, and strips control characters", () => {
    const { handback, warnings } = normaliseHandback({
      task: "t".repeat(HANDBACK_LIMITS.taskChars + 5), claims: ["ok\u001b[31m\u202e done", "   "],
      files_changed: Array.from({ length: HANDBACK_LIMITS.files + 3 }, (_, i) => `f${i}`),
    });
    expect(handback.task).toHaveLength(HANDBACK_LIMITS.taskChars);
    expect(handback.files_changed).toHaveLength(HANDBACK_LIMITS.files);
    expect(handback.claims).toEqual([{ text: "ok[31m done" }]);
    expect(warnings.length).toBeGreaterThanOrEqual(3);
  });

  it("takes the folder the builder worked in, and only one inside the repository", () => {
    const of = (workdir: unknown) => normaliseHandback({ task: "t", workdir });
    expect(of("./packages/api/").handback.workdir).toBe("packages/api");
    expect(of(".").handback).not.toHaveProperty("workdir");
    for (const bad of ["../other", "/etc", "a/../../b"]) {
      expect(of(bad).handback).not.toHaveProperty("workdir");
      expect(of(bad).warnings.join()).toContain("workdir");
    }
  });
});
