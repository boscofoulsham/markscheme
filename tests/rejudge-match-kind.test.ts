// planCase names the kinds when a check has the right id but the wrong kind, instead of printing the same id twice.
import { describe, expect, it } from "vitest";
import { planCase } from "../src/rejudge/match.ts";
import type { CaseResult, CheckResult, SuiteCase } from "../src/types.ts";

const suiteCase: SuiteCase = {
  id: "c",
  input: "",
  assert: [
    { type: "contains", value: "a" },
    { type: "contains", value: "b" },
    { type: "llm-rubric", value: "polite" },
  ],
};

function check(id: string, kind: string): CheckResult {
  return { id, kind, status: "pass", score: 1, weight: 1, judged: kind === "llm-rubric", message: "" };
}

function stored(checks: CheckResult[], attempts?: number): CaseResult {
  const result: CaseResult = { caseId: "c", output: "x", exitCode: 0, durationMs: 0, checks };
  if (attempts !== undefined) {
    result.attempts = Array.from({ length: attempts }, (_, i) => ({ attempt: i + 1, output: "x", exitCode: 0, durationMs: 0, score: 1, passed: true }));
  }
  return result;
}

const good = [check("case:c/contains#0", "contains"), check("case:c/contains#1", "contains")];

describe("planCase kind mismatch", () => {
  it("names both kinds when only the kind differs", () => {
    const relabelled = stored([...good, check("case:c/llm-rubric#2", "not-contains")]);
    expect(() => planCase(relabelled, suiteCase)).toThrow(
      'case "c" in the results does not match the suite file (check 3 has kind "not-contains", the suite expects kind "llm-rubric")',
    );
  });

  it("names the kinds for a repeated case too, counting checks over every attempt", () => {
    const first = [...good, check("case:c/llm-rubric#2", "llm-rubric")].map((k) => ({ ...k, id: `${k.id}@1` }));
    const second = [...good, check("case:c/llm-rubric#2", "contains")].map((k) => ({ ...k, id: `${k.id}@2` }));
    expect(() => planCase(stored([...first, ...second], 2), suiteCase)).toThrow('(check 6 has kind "contains", the suite expects kind "llm-rubric")');
  });

  it("still names the ids when the id differs, whatever the kind", () => {
    const moved = stored([...good, check("case:c/contains#2", "contains")]);
    expect(() => planCase(moved, suiteCase)).toThrow('(check 3 is "case:c/contains#2", the suite expects "case:c/llm-rubric#2")');
  });

  it("accepts checks whose ids and kinds both match", () => {
    expect(planCase(stored([...good, check("case:c/llm-rubric#2", "llm-rubric")]), suiteCase)).toHaveLength(1);
  });
});
