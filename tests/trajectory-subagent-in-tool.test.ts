// A model call inside a tool that started before the failed span ended got its input before the error, so it cannot
// have handled it: a sub-agent run as a tool in parallel with a failing tool (review round 15, blocker 5.1). Also the
// time rules of no-error-unhandled that d974982 added, each with a test that fails if the rule is removed (nit 7.1).
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { parseTraceText } from "../src/traces/index.ts";
import { isoToMs } from "../src/traces/json.ts";

const MS = 1796810400000000000n;
/** A span with times in microseconds after MS. */
const span = (id: string, parent: string | null, name: string, startUs: number, endUs: number, extra: Record<string, unknown> = {}) => {
  const [op, tool] = name.split(" ");
  const attributes: Record<string, unknown> = { "gen_ai.operation.name": op };
  if (op === "execute_tool") attributes["gen_ai.tool.name"] = tool;
  if (op === "chat") Object.assign(attributes, { "gen_ai.request.model": "m", "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 5 });
  return JSON.stringify({ name, trace_id: "t1", span_id: id, parent_span_id: parent, start_time_unix_nano: String(MS + BigInt(startUs) * 1000n), end_time_unix_nano: String(MS + BigInt(endUs) * 1000n), attributes, ...extra });
};
const failed = { status: { code: 2, message: "boom" } };

async function check(lines: string[]) {
  const p = parseTraceText(lines.join("\n"), "t.jsonl");
  return evaluateTrajectory({ type: "no-error-unhandled" }, { caseId: "c", index: 0, output: "", exitCode: null, traces: p.traces, traceErrors: p.errors });
}

describe("no-error-unhandled and a sub-agent inside a parallel tool", () => {
  const parallel = [
    span("st", null, "agent_step 1", 0, 950_000),
    span("c1", "st", "chat m", 0, 100_000),
    span("x1", "st", "execute_tool cancel_booking", 200_000, 300_000, failed),
    span("x2", "st", "execute_tool summarise", 200_000, 900_000),
    span("c2", "x2", "chat m", 500_000, 600_000),
  ];

  it("fails when the only later model call is a sub-agent inside a tool that started before the error", async () => {
    const v = await check(parallel);
    expect(v.status).toBe("fail");
    expect(v.message).toContain("cancel_booking failed (boom)");
  });

  it("fails when the failing tool ends in the millisecond the sub-agent tool started (AI SDK whole-millisecond starts)", async () => {
    const sameMs = [
      span("c1", "st", "chat m", 0, 100_000),
      span("x1", "st", "execute_tool cancel_booking", 200_000, 200_300, failed),
      span("c2", "x2", "chat m", 201_000, 600_000),
      span("x2", "st", "execute_tool summarise", 200_000, 900_000),
      span("st", null, "agent_step 1", 0, 950_000),
    ];
    expect((await check(sameMs)).status).toBe("fail");
  });

  it("passes when the main model call replies after the tools", async () => {
    expect((await check([...parallel, span("c3", null, "chat m", 1_000_000, 1_100_000)])).status).toBe("pass");
  });

  it("passes when a tool that starts after the error runs a model call", async () => {
    const later = [span("x3", null, "execute_tool retry", 400_000, 800_000), span("c4", "x3", "chat m", 450_000, 700_000)];
    expect((await check([span("x1", null, "execute_tool cancel_booking", 200_000, 300_000, failed), ...later])).status).toBe("pass");
  });
});

describe("the time rules of no-error-unhandled", () => {
  it("compares times with microseconds when neither is a whole millisecond: an overlapping call in the same millisecond did not see the error", async () => {
    // The tool runs from 1.2 ms to 1.8 ms; the model call starts at 1.5 ms, after the tool in the trace order. In whole
    // milliseconds the two would tie and the trace order would count the call as a reply.
    const lines = [span("x1", null, "execute_tool cancel_booking", 1_200, 1_800, failed), span("c1", null, "chat m", 1_500, 2_500)];
    expect((await check(lines)).status).toBe("fail");
  });

  it("passes a model call that starts after the tool ended within the same millisecond", async () => {
    const lines = [span("x1", null, "execute_tool cancel_booking", 1_200, 1_300, failed), span("c1", null, "chat m", 1_400, 2_500)];
    expect((await check(lines)).status).toBe("pass");
  });

  it("reads microseconds from ISO times written with a space", () => {
    expect(isoToMs("2026-12-10 10:00:00.123456+00:00")! - isoToMs("2026-12-10 10:00:00.123+00:00")!).toBeCloseTo(0.456, 3);
  });
});

describe("the sub-agent tool rule's other time branches (review round 17, nit 7.1)", () => {
  it("uses microseconds when neither time is a whole millisecond: a tool started 0.1 ms after the error ended can hold the handler", async () => {
    const lines = [
      span("x1", null, "execute_tool cancel_booking", 1_200, 1_300, failed),
      span("x2", null, "execute_tool retry", 1_400, 2_900),
      span("c2", "x2", "chat m", 1_500, 2_500),
    ];
    expect((await check(lines)).status).toBe("pass");
  });

  it("uses the trace order when a tool has no times", async () => {
    const noTimes = (id: string, parent: string | null, name: string) => JSON.stringify({ ...JSON.parse(span(id, parent, name, 0, 0)), start_time_unix_nano: undefined, end_time_unix_nano: undefined });
    const before = [noTimes("x2", null, "execute_tool summarise"), noTimes("c2", "x2", "chat m"), noTimes("x1", null, "execute_tool cancel_booking").replace('"attributes"', '"status":{"code":2,"message":"boom"},"attributes"')];
    expect((await check(before)).status).toBe("fail");
    const after = [noTimes("x1", null, "execute_tool cancel_booking").replace('"attributes"', '"status":{"code":2,"message":"boom"},"attributes"'), noTimes("x2", null, "execute_tool retry"), noTimes("c2", "x2", "chat m")];
    expect((await check(after)).status).toBe("pass");
  });
});

