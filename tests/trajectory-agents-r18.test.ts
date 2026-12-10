// The parallel-agents rule of no-error-unhandled applies only when the failed span is in an agent span of its own
// (review round 18, nit N1). The seven hand-written traces are the reviewer's: a tool whose parent was not exported,
// an orphan tool, a tool beside an agent span, a sequential hand-off, two agents in parallel, an agent made with
// create_agent, and a sub-agent started after the error.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { parseTraceText } from "../src/traces/index.ts";

async function verdict(name: string) {
  const p = parseTraceText(readFileSync(join(import.meta.dirname, "fixtures", "traces", "r18", name), "utf8"), name);
  return evaluateTrajectory({ type: "no-error-unhandled" }, { caseId: "c", index: 0, output: "", exitCode: null, traces: p.traces, traceErrors: p.errors });
}

describe("no-error-unhandled and agent spans", () => {
  for (const name of ["s1-missing-parent", "s2-orphan-tool", "s3-tool-outside-agent", "s4-seq-handoff", "s6-create-agent", "s7-subagent-after"]) {
    it(`passes ${name}: a later model call handles the error`, async () => {
      const v = await verdict(`${name}.jsonl`);
      expect(v.status, v.message).toBe("pass");
    });
  }

  it("fails s5-par: only an agent that started before the error calls its model later", async () => {
    expect((await verdict("s5-par.jsonl")).status).toBe("fail");
  });
});
