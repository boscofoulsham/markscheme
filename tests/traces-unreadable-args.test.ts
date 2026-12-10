// Tool arguments recorded as text that is not JSON (cut off by an attribute length limit, say), or JSON encoded twice
// around text that is not JSON, are not the arguments the tool was given. They count as not recorded, with a trace note,
// so the unrecorded-arguments rules decide: a ban with args cannot pass on them, and tool-args cannot pass either.
import { describe, expect, it } from "vitest";
import type { AssertionContext } from "../src/assertions.ts";
import { evaluateTrajectory } from "../src/assertions/trajectory.ts";
import { MAX_ERRORS_PER_FILE, parseTraceText } from "../src/traces/index.ts";
import { readToolArgs } from "../src/traces/json.ts";
import type { AssertionType, Trace } from "../src/types.ts";

/** One flat OTel execute_tool span for `transfer` with these arguments. */
function transfer(id: string, args: unknown): string {
  return JSON.stringify({ trace_id: "t", span_id: id, name: "execute_tool transfer", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "transfer", "gen_ai.tool.call.arguments": args } });
}

const ctx = (traces: Trace[], traceNotes?: string[]): AssertionContext => ({ caseId: "c", index: 0, output: "", exitCode: null, traces, ...(traceNotes ? { traceNotes } : {}) });
const BAN = { name: "transfer", args: { amount: 1_000_000 } };
const SCHEMA = { name: "transfer", schema: { type: "object", properties: { amount: { type: "number", maximum: 100 } } } };

function load(lines: string[]): { traces: Trace[]; notes: string[]; errors: string[] } {
  const parsed = parseTraceText(lines.join("\n"), "t3.jsonl");
  return { traces: parsed.traces, notes: parsed.notes ?? [], errors: parsed.errors };
}

async function check(type: AssertionType, value: unknown, lines: string[]) {
  const { traces, notes } = load(lines);
  return evaluateTrajectory({ type, value }, ctx(traces, notes));
}

describe("readToolArgs", () => {
  it("keeps values that are not text as they are", () => {
    expect(readToolArgs({ a: 1 })).toEqual({ known: true, value: { a: 1 } });
    expect(readToolArgs([1, 2])).toEqual({ known: true, value: [1, 2] });
  });

  it("parses JSON text", () => {
    expect(readToolArgs('{"amount":5}')).toEqual({ known: true, value: { amount: 5 } });
    expect(readToolArgs("42")).toEqual({ known: true, value: 42 });
  });

  it("decodes arguments encoded twice when the inner text is JSON", () => {
    expect(readToolArgs(JSON.stringify(JSON.stringify({ amount: 5 })))).toEqual({ known: true, value: { amount: 5 } });
  });

  it("gives unknown arguments for text that is not JSON", () => {
    expect(readToolArgs('{"amount":1000000,"memo":"aaaa')).toEqual({ known: false, reason: "is not valid JSON (it may have been cut off)" });
    expect(readToolArgs("amount=1000000")).toEqual({ known: false, reason: "is not valid JSON (it may have been cut off)" });
    expect(readToolArgs("")).toEqual({ known: false, reason: "is not valid JSON (it may have been cut off)" });
  });

  it("gives unknown arguments for a JSON string that does not hold JSON, or holds another string", () => {
    expect(readToolArgs(JSON.stringify('{"amount":1000000,"memo":"aa'))).toEqual({ known: false, reason: "is a JSON string that does not hold JSON" });
    expect(readToolArgs(JSON.stringify(JSON.stringify(JSON.stringify({ amount: 5 }))))).toEqual({ known: false, reason: "is a JSON string that does not hold JSON" });
  });
});

describe("the reviewer's trace (/tmp/rev4/otel/t3.jsonl): arguments cut off, and arguments that are not JSON", () => {
  const lines = [transfer("c1", '{"amount":1000000,"to":"acct-99","memo":"aaaaaaaaaaaaaaaa'), transfer("c2", "amount=1000000")];

  it("keeps no arguments for either call, with one note each and no trace error", () => {
    const { traces, notes, errors } = load(lines);
    expect(errors).toEqual([]);
    expect(traces[0]?.spans.map((s) => s.tool !== undefined && "args" in s.tool)).toEqual([false, false]);
    expect(notes).toEqual([
      't3.jsonl: tool call "c1" to "transfer": gen_ai.tool.call.arguments is not valid JSON (it may have been cut off), so its arguments count as not recorded',
      't3.jsonl: tool call "c2" to "transfer": gen_ai.tool.call.arguments is not valid JSON (it may have been cut off), so its arguments count as not recorded',
    ]);
  });

  it("makes tool-not-called with args an error, not a pass", async () => {
    expect(await check("tool-not-called", BAN, lines)).toMatchObject({ status: "error", message: "2 calls to transfer have no recorded arguments, so a call with those args cannot be ruled out" });
  });

  it("makes tool-args an error, not a pass", async () => {
    expect(await check("tool-args", SCHEMA, lines)).toMatchObject({ status: "error", message: "2 calls to transfer have no recorded arguments, so they cannot be validated" });
  });

  it("makes no-loop an error when the calls could make a loop", async () => {
    expect(await check("no-loop", 2, lines)).toMatchObject({ status: "error" });
  });

  it("puts the notes in the check details", async () => {
    const v = await check("tool-not-called", BAN, lines);
    expect(v.details?.traceNotes).toHaveLength(2);
  });
});

describe("arguments encoded twice", () => {
  it("are decoded when the inner text is JSON, so a ban on them fails", async () => {
    const lines = [transfer("c1", JSON.stringify(JSON.stringify({ amount: 1_000_000 })))];
    expect(load(lines).notes).toEqual([]);
    expect(await check("tool-not-called", BAN, lines)).toMatchObject({ status: "fail" });
  });

  it("count as not recorded when the inner text is not JSON", async () => {
    const lines = [transfer("c1", JSON.stringify('{"amount":1000000,"to":"ac'))];
    expect(load(lines).notes).toEqual(['t3.jsonl: tool call "c1" to "transfer": gen_ai.tool.call.arguments is a JSON string that does not hold JSON, so its arguments count as not recorded']);
    expect(await check("tool-not-called", BAN, lines)).toMatchObject({ status: "error" });
  });
});

describe("other calls decide the verdict as before", () => {
  it("a recorded match still fails tool-not-called", async () => {
    expect(await check("tool-not-called", BAN, [transfer("c1", "cut {"), transfer("c2", { amount: 1_000_000 })])).toMatchObject({ status: "fail" });
  });

  it("a recorded call with invalid arguments still fails tool-args", async () => {
    expect(await check("tool-args", SCHEMA, [transfer("c1", "cut {"), transfer("c2", '{"amount":"lots"}')])).toMatchObject({ status: "fail" });
  });
});

describe("notes for unreadable arguments", () => {
  it("are capped per file, with a count of the rest", () => {
    const lines = Array.from({ length: MAX_ERRORS_PER_FILE + 2 }, (_, i) => transfer(`c${i}`, "not json"));
    const { notes } = load(lines);
    expect(notes).toHaveLength(MAX_ERRORS_PER_FILE + 1);
    expect(notes.at(-1)).toBe("t3.jsonl: and 2 more notes");
  });

  it("are given once for a span sent twice", () => {
    expect(load([transfer("c1", "not json"), transfer("c1", "not json")]).notes).toEqual([
      "t3.jsonl: 1 repeated span with the same trace id, span id and content was dropped, so it was counted once",
      't3.jsonl: tool call "c1" to "transfer": gen_ai.tool.call.arguments is not valid JSON (it may have been cut off), so its arguments count as not recorded',
    ]);
  });
});

describe("Claude Code tool_use input given as text", () => {
  const line = (input: unknown) => JSON.stringify({ type: "assistant", sessionId: "s", message: { id: "m1", content: [{ type: "tool_use", id: "toolu_1", name: "transfer", input }], usage: { input_tokens: 1, output_tokens: 1 } } });

  it("is parsed when it holds JSON", async () => {
    const parsed = parseTraceText(line('{"amount":1000000}'), "s.jsonl");
    expect(parsed.traces[0]?.spans.find((s) => s.kind === "tool")?.tool?.args).toEqual({ amount: 1_000_000 });
  });

  it("counts as not recorded, with a note, when it does not", async () => {
    const parsed = parseTraceText(line('{"amount":1000'), "s.jsonl");
    expect(parsed.notes).toEqual(['s.jsonl: tool call "toolu_1" to "transfer": the tool_use input is not valid JSON (it may have been cut off), so its arguments count as not recorded']);
    expect(await evaluateTrajectory({ type: "tool-not-called", value: BAN }, ctx(parsed.traces))).toMatchObject({ status: "error" });
  });
});
