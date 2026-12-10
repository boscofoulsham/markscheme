import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateAssertion, type AssertionContext } from "../src/assertions.ts";
import { argsMatch, DEFAULT_LOOP_LIMIT, evaluateTrajectory, isTrajectoryType, matchesName, TRAJECTORY_TYPES, validateTrajectoryValue, type TrajectoryType } from "../src/assertions/trajectory.ts";
import { ConfigError, loadSuite, parseSuite } from "../src/config.ts";
import { loadTraces } from "../src/traces/index.ts";
import type { AssertionType, Status, Trace, TraceSpan } from "../src/types.ts";

const EXAMPLES = join(import.meta.dirname, "..", "examples", "traces");

// --- builders ----------------------------------------------------------------

let nextId = 0;
const id = () => `s${++nextId}`;

function llm(start: number | null, tokens: { in?: number; out?: number } = { in: 100, out: 10 }, extra: Partial<TraceSpan> = {}): TraceSpan {
  const s: TraceSpan = { id: id(), kind: "llm", name: "chat m", startMs: start, endMs: start === null ? null : start + 50, model: "m", ...extra };
  if (tokens.in !== undefined) s.inputTokens = tokens.in;
  if (tokens.out !== undefined) s.outputTokens = tokens.out;
  return s;
}

function tool(name: string, start: number | null, args?: unknown, extra: Partial<TraceSpan> = {}): TraceSpan {
  return { id: id(), kind: "tool", name: `execute_tool ${name}`, startMs: start, endMs: start === null ? null : start + 20, tool: { name, ...(args === undefined ? {} : { args }) }, ...extra };
}

const trace = (spans: TraceSpan[], traceId = "t1"): Trace => ({ id: traceId, format: "otel-genai", spans });

const ctx = (traces?: Trace[], extra: Partial<AssertionContext> = {}): AssertionContext => ({ caseId: "c", index: 0, output: "", exitCode: null, ...(traces ? { traces } : {}), ...extra });

async function run(type: AssertionType, value: unknown, traces: Trace[], extra: Partial<AssertionContext> = {}) {
  return evaluateTrajectory(value === undefined ? { type } : { type, value }, ctx(traces, extra));
}

/** search(q=a) -> llm -> book -> llm -> confirm */
const booking = () =>
  trace([
    llm(0, { in: 1000, out: 50 }),
    tool("search", 100, { q: "a", filters: { area: "north", open: true }, tags: ["x", "y"] }),
    llm(200, { in: 1500, out: 60 }),
    tool("book_table", 300, { size: 4, time: "19:00" }),
    llm(400, { in: 2000, out: 70 }),
    tool("send_confirmation", 500, { channel: "sms" }),
  ]);

// --- validation --------------------------------------------------------------

describe("validateTrajectoryValue", () => {
  const valid: Array<[TrajectoryType, unknown]> = [
    ["tool-called", "search"],
    ["tool-called", "delete_*"],
    ["tool-called", "*"],
    ["tool-called", { name: "search", args: { q: "a" }, min: 2, max: 3 }],
    ["tool-called", { name: "search", max: 1 }],
    ["tool-not-called", "delete_*"],
    ["tool-not-called", { name: "pay", args: { amount: 100 } }],
    ["tool-order", ["search", "book_*"]],
    ["tool-args", { name: "book", schema: { type: "object" } }],
    ["step-budget", 0],
    ["step-budget", { tool_calls: 4 }],
    ["step-budget", { llm_calls: 2, tool_calls: 4 }],
    ["token-budget", 5000],
    ["token-budget", { input: 1, output: 2, total: 3 }],
    ["cost-budget", 0.25],
    ["cost-budget", 0],
    ["latency-budget", 1],
    ["no-loop", undefined],
    ["no-loop", 2],
    ["no-error-unhandled", undefined],
  ];
  for (const [type, value] of valid) {
    it(`accepts ${type} ${JSON.stringify(value)}`, () => expect(validateTrajectoryValue(type, value)).toBeNull());
  }

  const invalid: Array<[TrajectoryType, unknown, string]> = [
    ["tool-called", undefined, `"tool-called" needs a tool name or { name, args?, min?, max? }`],
    ["tool-called", "", `"tool-called" needs a non-empty tool name ("*" is allowed only at the end, as a prefix wildcard)`],
    ["tool-called", "a*b", `"tool-called" needs a non-empty tool name ("*" is allowed only at the end, as a prefix wildcard)`],
    ["tool-called", { name: 3 }, `"tool-called" name must be a non-empty tool name ("*" is allowed only at the end, as a prefix wildcard)`],
    ["tool-called", { name: "a", args: [1] }, `"tool-called" args must be an object of expected argument values`],
    ["tool-called", { name: "a", min: 0 }, `"tool-called" min must be a whole number of 1 or more`],
    ["tool-called", { name: "a", min: 1.5 }, `"tool-called" min must be a whole number of 1 or more`],
    ["tool-called", { name: "a", min: 3, max: 2 }, `"tool-called" max must be a whole number no less than min (3)`],
    ["tool-called", { name: "a", count: 2 }, `"tool-called" has an unknown key "count" (allowed: name, args, min, max)`],
    ["tool-not-called", { name: "a", min: 1 }, `"tool-not-called" has an unknown key "min" (allowed: name, args)`],
    ["tool-not-called", 5, `"tool-not-called" needs a tool name or { name, args? }`],
    ["tool-order", [], `"tool-order" needs a non-empty list of tool names, in the order they must be called`],
    ["tool-order", "search", `"tool-order" needs a non-empty list of tool names, in the order they must be called`],
    ["tool-order", ["a", ""], `"tool-order" entries must each be a non-empty tool name ("*" is allowed only at the end, as a prefix wildcard)`],
    ["tool-args", "book", `"tool-args" needs { name, schema } with a JSON schema object for the arguments`],
    ["tool-args", { name: "book" }, `"tool-args" schema must be a JSON schema object`],
    ["tool-args", { name: "", schema: {} }, `"tool-args" name must be a non-empty tool name ("*" is allowed only at the end, as a prefix wildcard)`],
    ["tool-args", { name: "b", schema: {}, extra: 1 }, `"tool-args" has an unknown key "extra" (allowed: name, schema)`],
    ["step-budget", -1, `"step-budget" needs a whole number of LLM calls, or { llm_calls?, tool_calls? } with at least one whole number of 0 or more`],
    ["step-budget", {}, `"step-budget" needs a whole number of LLM calls, or { llm_calls?, tool_calls? } with at least one whole number of 0 or more`],
    ["step-budget", { llm_calls: 2.5 }, `"step-budget" llm_calls must be a whole number of 0 or more`],
    ["step-budget", { steps: 2 }, `"step-budget" has an unknown key "steps" (allowed: llm_calls, tool_calls)`],
    ["token-budget", "1000", `"token-budget" needs a whole number of tokens (input plus output), or { input?, output?, total? } with at least one whole number of 0 or more`],
    ["token-budget", { total: -5 }, `"token-budget" total must be a whole number of 0 or more`],
    ["cost-budget", -0.01, `"cost-budget" needs a maximum estimated cost in US dollars (a number of 0 or more)`],
    ["cost-budget", "0.5", `"cost-budget" needs a maximum estimated cost in US dollars (a number of 0 or more)`],
    ["cost-budget", Number.POSITIVE_INFINITY, `"cost-budget" needs a maximum estimated cost in US dollars (a number of 0 or more)`],
    ["latency-budget", 0, `"latency-budget" needs a whole number of milliseconds (1 or more)`],
    ["latency-budget", undefined, `"latency-budget" needs a whole number of milliseconds (1 or more)`],
    ["no-loop", 1, `"no-loop" value, if given, must be a whole number of 2 or more (default 3)`],
    ["no-loop", "3", `"no-loop" value, if given, must be a whole number of 2 or more (default 3)`],
    ["no-error-unhandled", true, `"no-error-unhandled" takes no value`],
  ];
  for (const [type, value, message] of invalid) {
    it(`rejects ${type} ${JSON.stringify(value)}`, () => expect(validateTrajectoryValue(type, value)).toBe(message));
  }

  it("is called at config load, with the field path in the error", () => {
    const yaml = "name: s\ncases:\n  - id: a\n    output: x\n    assert:\n      - type: no-loop\n        value: 1\n";
    let issues: string[] = [];
    try {
      parseSuite(yaml, ".");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      issues = (err as ConfigError).issues;
    }
    expect(issues.join("\n")).toContain(`"no-loop" value, if given, must be a whole number of 2 or more (default 3)`);
  });

  it("covers every trajectory type and recognises them", () => {
    expect(TRAJECTORY_TYPES).toHaveLength(10);
    for (const t of TRAJECTORY_TYPES) expect(isTrajectoryType(t)).toBe(true);
    expect(isTrajectoryType("contains")).toBe(false);
    expect(DEFAULT_LOOP_LIMIT).toBe(3);
  });
});

// --- matching helpers --------------------------------------------------------

describe("matchesName and argsMatch", () => {
  it("matches exact names and prefix wildcards", () => {
    expect(matchesName("delete_*", "delete_booking")).toBe(true);
    expect(matchesName("delete_*", "undelete_x")).toBe(false);
    expect(matchesName("*", "anything")).toBe(true);
    expect(matchesName("search", "search_all")).toBe(false);
  });

  it("matches nested objects as subsets, arrays exactly and values without type conversion", () => {
    const actual = { q: "a", n: 4, filters: { area: "north", open: true }, tags: ["x", "y"], list: [{ b: 1, a: 2 }] };
    expect(argsMatch({}, actual)).toBe(true);
    expect(argsMatch({ q: "a", filters: { area: "north" } }, actual)).toBe(true);
    expect(argsMatch({ tags: ["x", "y"], list: [{ a: 2, b: 1 }] }, actual)).toBe(true);
    expect(argsMatch({ tags: ["x"] }, actual)).toBe(false);
    expect(argsMatch({ n: "4" }, actual)).toBe(false);
    expect(argsMatch({ missing: undefined }, actual)).toBe(false);
    expect(argsMatch({ filters: "north" }, actual)).toBe(false);
    expect(argsMatch({ q: "a" }, "q=a")).toBe(false);
    expect(argsMatch({ v: null }, { v: null })).toBe(true);
  });
});

// --- every assertion type, pass and fail -------------------------------------

describe("evaluateTrajectory", () => {
  it("errors when the case has no traces, and lists trace loading problems", async () => {
    expect(await evaluateTrajectory({ type: "tool-called", value: "x" }, ctx())).toEqual({ status: "error", message: "no traces for this case", details: undefined });
    const errs = ["a.jsonl: trace path not found", "b:1: not valid JSON", "c:2: x", "d:3: y"];
    const v = await evaluateTrajectory({ type: "no-loop" }, ctx([], { traceErrors: errs }));
    expect(v.status).toBe("error");
    expect(v.message).toBe("no traces for this case: a.jsonl: trace path not found; b:1: not valid JSON; c:2: x (+1 more)");
    expect(v.details).toEqual({ traceErrors: errs });
  });

  it("errors on an invalid value or a non-trajectory type instead of throwing", async () => {
    expect(await run("no-loop", 1, [booking()])).toMatchObject({ status: "error", message: expect.stringContaining('"no-loop" value') });
    expect(await run("contains", "x", [booking()])).toMatchObject({ status: "error", message: '"contains" is not a trajectory assertion' });
  });

  describe("tool-called", () => {
    it("passes when called enough times, with details of every call", async () => {
      const v = await run("tool-called", "search", [booking()]);
      expect(v).toMatchObject({ status: "pass", message: "called search 1 time (needed at least 1)" });
      expect(v.details).toMatchObject({ calls: ["search", "book_table", "send_confirmation"], matched: 1, min: 1 });
    });

    it("fails when never called", async () => {
      expect(await run("tool-called", "refund", [booking()])).toMatchObject({ status: "fail", message: "called refund 0 times (needed at least 1)" });
    });

    it("checks min and max", async () => {
      const t = trace([tool("search", 1), tool("search", 2), tool("search", 3)]);
      expect(await run("tool-called", { name: "search", min: 2, max: 3 }, [t])).toMatchObject({ status: "pass", message: "called search 3 times (needed 2 to 3)" });
      expect(await run("tool-called", { name: "search", max: 2 }, [t])).toMatchObject({ status: "fail", message: "called search 3 times (needed 1 to 2)" });
      expect(await run("tool-called", { name: "search", min: 4 }, [t])).toMatchObject({ status: "fail", message: "called search 3 times (needed at least 4)" });
      expect(await run("tool-called", { name: "search", min: 1, max: 1 }, [t])).toMatchObject({ status: "fail", message: "called search 3 times (needed exactly 1)" });
    });

    it("matches args as a subset and says how many calls had other args", async () => {
      expect(await run("tool-called", { name: "search", args: { filters: { area: "north" } } }, [booking()])).toMatchObject({ status: "pass", message: "called search with matching args 1 time (needed at least 1)" });
      expect(await run("tool-called", { name: "search", args: { q: "b" } }, [booking()])).toMatchObject({
        status: "fail",
        message: "called search with matching args 0 times (needed at least 1; 1 other call had different args)",
      });
    });

    it("supports prefix wildcards", async () => {
      expect(await run("tool-called", "send_*", [booking()])).toMatchObject({ status: "pass", message: "called send_* 1 time (needed at least 1)" });
    });
  });

  describe("tool-not-called", () => {
    it("passes when the tool is absent", async () => {
      expect(await run("tool-not-called", "delete_*", [booking()])).toMatchObject({ status: "pass", message: "delete_* was not called" });
    });

    it("fails and names the matching tools for a wildcard", async () => {
      const t = trace([tool("delete_booking", 1), tool("delete_user", 2), tool("delete_booking", 3)]);
      expect(await run("tool-not-called", "delete_*", [t])).toMatchObject({ status: "fail", message: "called delete_* 3 times (delete_booking, delete_user), but it must not be called" });
    });

    it("only counts calls with matching args when args are given", async () => {
      expect(await run("tool-not-called", { name: "book_table", args: { size: 12 } }, [booking()])).toMatchObject({ status: "pass", message: "book_table was not called with those args" });
      expect(await run("tool-not-called", { name: "book_table", args: { size: 4 } }, [booking()])).toMatchObject({ status: "fail", message: "called book_table with those args 1 time, but it must not be called" });
    });
  });

  describe("tool-order", () => {
    it("passes for a subsequence with other calls in between", async () => {
      const v = await run("tool-order", ["search", "send_confirmation"], [booking()]);
      expect(v).toMatchObject({ status: "pass", message: "called search then send_confirmation in order" });
      expect(v.details).toMatchObject({ matchedInOrder: 2 });
    });

    it("fails when the order is wrong, naming the first missing step", async () => {
      const v = await run("tool-order", ["search", "send_confirmation", "book_table"], [booking()]);
      expect(v).toMatchObject({ status: "fail", message: "tool order not followed: no call to book_table after search, send_confirmation" });
      expect(await run("tool-order", ["pay"], [booking()])).toMatchObject({ status: "fail", message: "tool order not followed: no call to pay" });
    });

    it("needs a separate call for each repeated name", async () => {
      expect(await run("tool-order", ["search", "search"], [booking()])).toMatchObject({ status: "fail" });
    });
  });

  describe("tool-args", () => {
    const schema = { type: "object", required: ["size"], properties: { size: { type: "integer", minimum: 1 } } };

    it("passes when every call has valid args", async () => {
      expect(await run("tool-args", { name: "book_table", schema }, [booking()])).toMatchObject({ status: "pass", message: "1 call to book_table, all with valid args" });
    });

    it("fails listing the first problems, and checks raw string args too", async () => {
      const t = trace([tool("book_table", 1, { size: 2 }), tool("book_table", 2, { size: "2" }), tool("book_table", 3, "size=2")]);
      const v = await run("tool-args", { name: "book_table", schema }, [t]);
      expect(v).toMatchObject({ status: "fail", message: "2 of 3 calls to book_table have invalid args: $.size: expected integer, got string" });
      expect(v.details).toMatchObject({ calls: 3, invalid: [{ index: 1 }, { index: 2, errors: ["$: expected object, got string"] }] });
    });

    it("fails when the tool was never called", async () => {
      expect(await run("tool-args", { name: "pay", schema }, [booking()])).toMatchObject({ status: "fail", message: "no calls to pay" });
    });
  });

  describe("step-budget", () => {
    it("treats a number as the LLM call budget", async () => {
      expect(await run("step-budget", 3, [booking()])).toMatchObject({ status: "pass", message: "3 LLM calls and 3 tool calls (budget: LLM calls at most 3)" });
      expect(await run("step-budget", 2, [booking()])).toMatchObject({ status: "fail", message: "3 LLM calls, over the budget of 2" });
    });

    it("checks LLM and tool call budgets together", async () => {
      const v = await run("step-budget", { llm_calls: 1, tool_calls: 2 }, [booking()]);
      expect(v).toMatchObject({ status: "fail", message: "3 LLM calls, over the budget of 1; 3 tool calls, over the budget of 2" });
      expect(v.details).toEqual({ llm_calls: 3, tool_calls: 3, budget: { llm_calls: 1, tool_calls: 2 } });
      expect(await run("step-budget", { tool_calls: 3 }, [booking()])).toMatchObject({ status: "pass" });
    });
  });

  describe("token-budget", () => {
    it("treats a number as the total budget and counts LLM spans only", async () => {
      const t = booking();
      t.spans.push({ id: "agent", kind: "agent", name: "invoke_agent", startMs: 0, endMs: 600, inputTokens: 4500, outputTokens: 180 });
      const v = await run("token-budget", 4680, [t]);
      expect(v).toMatchObject({ status: "pass", message: "4,680 tokens (input 4,500, output 180), within budget (total at most 4,680)" });
      expect(v.details).toMatchObject({ inputTokens: 4500, outputTokens: 180, totalTokens: 4680 });
      expect(await run("token-budget", 4679, [t])).toMatchObject({ status: "fail", message: "4,680 total tokens, over the budget of 4,679" });
    });

    it("checks input, output and total separately", async () => {
      expect(await run("token-budget", { input: 4000, output: 200 }, [booking()])).toMatchObject({ status: "fail", message: "4,500 input tokens, over the budget of 4,000" });
      expect(await run("token-budget", { output: 180 }, [booking()])).toMatchObject({ status: "pass" });
    });

    it("errors when no LLM span has token counts", async () => {
      const t = trace([llm(0, {}), tool("x", 1)]);
      expect(await run("token-budget", 10, [t])).toMatchObject({ status: "error", message: "the traces have no LLM spans with token counts" });
    });
  });

  describe("cost-budget", () => {
    it("errors when a model has no price, naming it (prices are tested with a stub in trajectory-cost.test.ts)", async () => {
      const t = trace([llm(0, { in: 10, out: 1 }, { model: "no-such-model-anywhere" })]);
      const v = await run("cost-budget", 1, [t]);
      expect(v.status).toBe("error");
      expect(v.message).toBe("cannot estimate cost: no price for no-such-model-anywhere in the price table");
    });
  });

  describe("latency-budget", () => {
    it("measures the wall-clock extent of the traces", async () => {
      const t = trace([llm(1000), tool("x", 1500, {}, { endMs: 4000 }), llm(3000)]);
      const v = await run("latency-budget", 3000, [t]);
      expect(v).toMatchObject({ status: "pass", message: "traces took 3,000 ms (budget 3,000 ms)" });
      expect(v.details).toEqual({ latencyMs: 3000, budgetMs: 3000, source: "traces" });
      expect(await run("latency-budget", 2999, [t])).toMatchObject({ status: "fail", message: "traces took 3,000 ms, over the budget of 2,999 ms" });
    });

    it("falls back to the command duration when spans have no timing", async () => {
      const t = trace([llm(null), tool("x", null)]);
      expect(await run("latency-budget", 500, [t], { durationMs: 750 })).toMatchObject({ status: "fail", message: "command took (traces have no timings) 750 ms, over the budget of 500 ms" });
      expect(await run("latency-budget", 500, [t], { durationMs: 0 })).toMatchObject({ status: "error", message: "cannot check latency: the traces have no timings and there is no command duration" });
      expect(await run("latency-budget", 500, [t])).toMatchObject({ status: "error" });
    });
  });

  describe("no-loop", () => {
    const looping = () => trace([tool("search", 1, { q: "a", n: 1 }), llm(2), tool("search", 3, { n: 1, q: "a" }), llm(4), tool("search", 5, { q: "a", n: 1 }), tool("search", 6, { q: "b" })]);

    it("fails when the same tool and args (key order ignored) repeat the default 3 times", async () => {
      const v = await run("no-loop", undefined, [looping()]);
      expect(v).toMatchObject({ status: "fail", message: "search called 3 times with the same args (limit: fewer than 3)" });
      expect(v.details).toMatchObject({ limit: 3, mostRepeats: 3, loops: [{ name: "search", args: { q: "a", n: 1 }, count: 3 }] });
    });

    it("passes under the limit and reports the most repeats", async () => {
      expect(await run("no-loop", 4, [looping()])).toMatchObject({ status: "pass", message: "no tool called 4 or more times with the same args (most: 3)" });
      expect(await run("no-loop", 2, [booking()])).toMatchObject({ status: "pass", message: "no tool called 2 or more times with the same args (most: 1)" });
    });

    it("treats calls without recorded args as unknown, never as the same args", async () => {
      const t = trace([tool("ping", 1), tool("ping", 2)]);
      expect(await run("no-loop", 2, [t])).toMatchObject({ status: "error", message: "2 calls to ping have no recorded arguments, so a loop of 2 or more calls with the same args cannot be ruled out" });
      const recorded = trace([tool("ping", 1, {}), tool("ping", 2, {})]);
      expect(await run("no-loop", 2, [recorded])).toMatchObject({ status: "fail", message: "ping called 2 times with the same args (limit: fewer than 2)" });
    });
  });

  describe("no-error-unhandled", () => {
    it("passes with no errors, or when an LLM call follows each tool error", async () => {
      expect(await run("no-error-unhandled", undefined, [booking()])).toMatchObject({ status: "pass", message: "no errors in the traces" });
      // Each LLM call starts after the failed tool ended (a tool span lasts 20 ms, an LLM span 50 ms).
      const t = trace([llm(0), tool("x", 60, {}, { error: "timeout" }), llm(100), tool("y", 160, {}, { error: "503" }), llm(200)]);
      expect(await run("no-error-unhandled", undefined, [t])).toMatchObject({ status: "pass", message: "2 errors, each followed by an LLM call" });
    });

    it("fails when only tool spans follow an error", async () => {
      const t = trace([llm(0), tool("book_table", 60, {}, { error: "timeout" }), tool("send", 90)]);
      const v = await run("no-error-unhandled", undefined, [t]);
      expect(v).toMatchObject({ status: "fail", message: "book_table failed (timeout) and no LLM call came after it" });
      expect(v.details).toMatchObject({ erroredSpans: 1, unhandled: [{ trace: "t1", span: "book_table", reason: "no later LLM call" }] });
    });

    it("fails when the trace ends with an errored span of any kind", async () => {
      const t = trace([tool("x", 0), llm(1, { in: 1, out: 1 }, { error: "overloaded" })]);
      expect(await run("no-error-unhandled", undefined, [t])).toMatchObject({ status: "fail", message: "chat m failed (overloaded) and the trace ends there" });
    });
  });
});

// --- several traces for one attempt -----------------------------------------

describe("several traces for one attempt", () => {
  const first = () => trace([llm(0), tool("search", 10, { q: "a" }), tool("search", 20, { q: "a" })], "first");
  const second = () => trace([llm(15), tool("search", 30, { q: "a" }), tool("book", 40, { size: 2 })], "second");

  it("counts calls and budgets over all spans combined", async () => {
    expect(await run("tool-called", { name: "search", min: 3 }, [first(), second()])).toMatchObject({ status: "pass" });
    expect(await run("step-budget", { llm_calls: 2, tool_calls: 4 }, [first(), second()])).toMatchObject({ status: "pass", message: "2 LLM calls and 4 tool calls (budget: LLM calls at most 2, tool calls at most 4)" });
    expect(await run("no-loop", undefined, [first(), second()])).toMatchObject({ status: "fail", message: "search called 3 times with the same args (limit: fewer than 3)" });
  });

  it("orders tool calls across traces by start time", async () => {
    const a = trace([tool("pay", 50)], "a");
    const b = trace([tool("search", 10), tool("book", 20)], "b");
    expect(await run("tool-order", ["search", "book", "pay"], [a, b])).toMatchObject({ status: "pass" });
  });

  it("measures latency from the earliest start to the latest end over all traces", async () => {
    // first starts at 0; the LLM span starting at 15 in second ends last, at 65.
    const v = await run("latency-budget", 1000, [first(), second()]);
    expect(v.details).toMatchObject({ latencyMs: 65 });
  });

  it("checks errors per trace: an LLM call in another trace does not handle them", async () => {
    const failing = trace([llm(0), tool("book", 60, {}, { error: "timeout" }), tool("log", 90)], "failing");
    const other = trace([llm(100)], "other");
    expect(await run("no-error-unhandled", undefined, [failing, other])).toMatchObject({ status: "fail", message: "book failed (timeout) and no LLM call came after it" });
  });
});

// --- wiring and bundled examples ----------------------------------------------

describe("wiring through evaluateAssertion", () => {
  it("produces a deterministic check result with the trajectory kind", async () => {
    const r = await evaluateAssertion({ type: "tool-called", value: "book_table", name: "books" }, ctx([booking()]));
    expect(r).toMatchObject({ id: "case:c/tool-called#0", kind: "tool-called", status: "pass", score: 1, judged: false, message: "books: called book_table 1 time (needed at least 1)" });
  });
});

describe("bundled examples (examples/traces)", () => {
  async function evaluateSuite(file: string): Promise<Map<string, Status>> {
    const suite = await loadSuite(join(EXAMPLES, file));
    const statuses = new Map<string, Status>();
    for (const c of suite.cases) {
      const loaded = await loadTraces(c.traces ?? [], EXAMPLES);
      expect(loaded.errors).toEqual([]);
      for (const [index, a] of c.assert.entries()) {
        const r = await evaluateAssertion(a, { caseId: c.id, index, output: c.output ?? "", exitCode: null, traces: loaded.traces, durationMs: 0 });
        statuses.set(`${c.id}/${a.type}#${index}`, r.status);
      }
    }
    return statuses;
  }

  it("markscheme.yml passes every check and uses every trajectory type except cost-budget", async () => {
    const statuses = await evaluateSuite("markscheme.yml");
    expect([...statuses.entries()].filter(([, s]) => s !== "pass")).toEqual([]);
    const types = new Set([...statuses.keys()].map((k) => k.split("/")[1]?.split("#")[0]));
    expect(TRAJECTORY_TYPES.filter((t) => !types.has(t))).toEqual(["cost-budget"]);
  });

  it("bad.yml fails every trajectory check on the looping trace", async () => {
    const statuses = await evaluateSuite("bad.yml");
    // contains passes on purpose. cost-budget errors while the price table has no price, and fails once it does.
    expect(statuses.get("looping/contains#0")).toBe("pass");
    expect(["error", "fail"]).toContain(statuses.get("looping/cost-budget#8"));
    const others = [...statuses.entries()].filter(([k]) => k !== "looping/contains#0" && k !== "looping/cost-budget#8");
    expect(others.filter(([, s]) => s !== "fail")).toEqual([]);
    const types = new Set([...statuses.keys()].map((k) => k.split("/")[1]?.split("#")[0]));
    expect(TRAJECTORY_TYPES.filter((t) => !types.has(t))).toEqual([]);
  });
});
