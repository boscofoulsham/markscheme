// Span times keep their microseconds, so spans less than a millisecond apart stay in order. Rounding to whole
// milliseconds let a model call that ended before a failing tool count as handling it, and swapped overlapping tool
// calls in tool-order. Review round 13, blocker 5.1.
import { describe, expect, it } from "vitest";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { usageFromTraces } from "../src/reliability/index.ts";
import { parseTraceText } from "../src/traces/index.ts";
import { isoToMs } from "../src/traces/json.ts";
import type { AssertionType } from "../src/types.ts";

const BASE = 1796920394043000000n;
const span = (trace: string, id: string, name: string, op: string, startUs: number, endUs: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    name,
    trace_id: trace,
    span_id: id,
    parent_span_id: null,
    start_time_unix_nano: String(BASE + BigInt(startUs) * 1000n),
    end_time_unix_nano: String(BASE + BigInt(endUs) * 1000n),
    attributes: { "gen_ai.operation.name": op, ...(op === "execute_tool" ? { "gen_ai.tool.name": name.split(" ")[1] } : { "gen_ai.request.model": "m", "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 5 }) },
    ...extra,
  });

async function verdict(lines: string[], type: AssertionType, value?: unknown) {
  const parsed = parseTraceText(lines.join("\n"), "t.jsonl");
  return evaluateTrajectory({ type, value }, { caseId: "c", index: 0, output: "", exitCode: null, traces: parsed.traces, traceErrors: parsed.errors });
}

describe("spans less than a millisecond apart", () => {
  it("fails no-error-unhandled when the only model call ended before the failing tool started", async () => {
    const v = await verdict([span("a", "01", "chat m", "chat", 0, 100), span("a", "02", "execute_tool cancel_booking", "execute_tool", 200, 900, { status: { code: 2, message: "boom" } })], "no-error-unhandled");
    expect(v.status).toBe("fail");
  });

  it("passes it when a model call starts after the failing tool ended, within the same millisecond", async () => {
    const v = await verdict(
      [span("a", "01", "chat m", "chat", 0, 100), span("a", "02", "execute_tool cancel_booking", "execute_tool", 200, 300, { status: { code: 2, message: "boom" } }), span("a", "03", "chat m", "chat", 400, 900)],
      "no-error-unhandled",
    );
    expect(v.status).toBe("pass");
  });

  // The AI SDK's @ai-sdk/otel writes start times in whole milliseconds and end times to the nanosecond (review round
  // 14, blocker 5.1). Times are then compared in whole milliseconds, and the trace order breaks a tie.
  const mixed = (trace: string, id: string, name: string, op: string, startMs: number, endUs: number, extra: Record<string, unknown> = {}) =>
    span(trace, id, name, op, startMs * 1000, endUs, extra);

  it("passes a run whose reply starts in the same millisecond as the failing tool ended, with whole-millisecond starts", async () => {
    const lines = [
      mixed("m", "01", "chat m", "chat", 0, 400),
      mixed("m", "02", "execute_tool cancel_booking", "execute_tool", 1, 1300, { status: { code: 2, message: "boom" } }),
      mixed("m", "03", "chat m", "chat", 1, 1900),
    ];
    expect((await verdict(lines, "no-error-unhandled")).status).toBe("pass");
  });

  it("does not count the model call that asked for the tool, even in the same millisecond", async () => {
    const lines = [mixed("m", "01", "chat m", "chat", 1, 1100), mixed("m", "02", "execute_tool cancel_booking", "execute_tool", 1, 1300, { status: { code: 2, message: "boom" } })];
    expect((await verdict(lines, "no-error-unhandled")).status).toBe("fail");
  });

  it("keeps tool-order right for tools started 0.5 ms apart", async () => {
    const lines = [span("b", "01", "chat m", "chat", 0, 50), span("b", "03", "execute_tool check_slots", "execute_tool", 600, 700), span("b", "02", "execute_tool search", "execute_tool", 100, 900)];
    expect((await verdict(lines, "tool-order", ["search", "check_slots"])).status).toBe("pass");
    expect((await verdict(lines, "tool-order", ["check_slots", "search"])).status).toBe("fail");
  });

  it("still gives latency in whole milliseconds", () => {
    const parsed = parseTraceText([span("c", "01", "chat m", "chat", 0, 1600)].join("\n"), "t.jsonl");
    expect(usageFromTraces(parsed.traces, 0).latencyMs).toBe(2);
  });

  it("reads microseconds from ISO times, as the Python SDK writes them", () => {
    expect(isoToMs("2026-12-10T10:00:00.123456Z")! - isoToMs("2026-12-10T10:00:00.123Z")!).toBeCloseTo(0.456, 3);
    expect(isoToMs("2026-12-10T10:00:00.123Z")).toBe(Date.parse("2026-12-10T10:00:00.123Z"));
  });
});
