// Trajectory assertions on traces. Outcome checks stay primary: these check the path an agent took and
// are documented as secondary. Use them for hard rules (never call delete_*) and budgets.
//
// When an attempt has several traces, every check except no-error-unhandled looks at all their spans
// together, in start-time order. no-error-unhandled looks at each trace on its own, because a later LLM
// call in another trace did not see the error. An error counts as handled when an LLM call of its trace starts at
// or after the errored span ends and is not inside it, or when a call span around it that did not fail ends after it
// (see unhandledErrors). Only "llm" spans count towards LLM calls and tokens, so usage that an agent span repeats from
// its children is not counted twice, and an LLM call that two instrumentation layers recorded as nested LLM spans counts
// once (see src/traces/nested.ts).
//
// Unreadable trace lines (ctx.traceErrors: a line over 5 MB, a line that is not valid JSON, a bad token count, and so
// on) must never let a check pass that might not have passed on the full trace. The spans that were read are part of
// what the agent did, and the missing ones could only add calls, tokens, cost, steps, repeats and time. So when there
// are trace errors, every verdict carries them in details (traceErrors, at most MAX_DETAIL_TRACE_ERRORS of them, and
// traceErrorCount when there are more), and:
// - These verdicts stand, because more spans could not change them, with a warning added to the message:
//   a pass of tool-called with no max and of tool-order (what they need is already there); a fail of tool-not-called,
//   of tool-called over its max, of tool-args with an invalid call, of step-budget, token-budget, cost-budget and
//   no-loop, and of latency-budget measured from the traces (the limit is already broken).
// - Every other pass or fail becomes an error: a pass that needs something to be absent or bounded (tool-not-called,
//   tool-called with a max, tool-args, the four budgets, no-loop, no-error-unhandled), a fail that the missing spans
//   could undo (too few calls, a tool order not followed, no calls for tool-args, latency from the command duration),
//   and every no-error-unhandled verdict, since a missing LLM call could be the one that handled an error.
// - An error stays an error.
//
// An LLM span with no token count that a budget needs (input for an input or total limit, output for an output or total
// limit, both for cost-budget) is not taken as zero. The budget is an error that says how many spans were not counted,
// unless the counted spans alone already break it, which is a fail.
//
// Tool arguments nested more than MAX_JSON_DEPTH levels deep are never compared or validated: a check that would need
// to (tool-called or tool-not-called with args, tool-args, no-loop) returns an error instead.
//
// A tool call can have no recorded arguments (gen_ai.tool.call.arguments is opt-in in OTel). Its arguments are unknown,
// not empty, so they never decide a verdict either way:
// - tool-not-called with args fails on a call whose recorded arguments match, and otherwise is an error while any call
//   of that name has none ("arguments not recorded, so it cannot be ruled out");
// - tool-called with args counts only the calls whose recorded arguments match, and is an error when the calls without
//   arguments could change the verdict (too few matches without them, or a max they could push it over);
// - tool-args fails on a call with invalid recorded arguments, and otherwise is an error while a call has none;
// - no-loop groups only the calls with recorded arguments. It is an error when the calls of one tool without arguments
//   could make a loop with its largest group, and otherwise the verdict stands with a note that they were left out.

import type { AssertionContext } from "../assertions.ts";
import { cacheOf, spanTiming } from "../reliability/index.ts";
import { estimateCostUsd } from "../reliability/prices.ts";
import { jsonSchemaProblems, JsonSchemaError, validateJsonSchema } from "./json-schema.ts";
import { addTokens, canonicalJson, isRecord, MAX_JSON_DEPTH, MAX_TOKEN_COUNT, nestedTooDeep, truncateText, type JsonRecord } from "../traces/json.ts";
import { llmCallsOf } from "../traces/nested.ts";
import { orderSpans } from "../traces/order.ts";
import type { AssertionType, JsonSchema, Trace, TraceSpan } from "../types.ts";
import { error, fail, pass, verdict, type Verdict } from "./verdict.ts";

export const TRAJECTORY_TYPES = [
  "tool-called",
  "tool-not-called",
  "tool-order",
  "tool-args",
  "step-budget",
  "token-budget",
  "cost-budget",
  "latency-budget",
  "no-loop",
  "no-error-unhandled",
] as const satisfies readonly AssertionType[];

export type TrajectoryType = (typeof TRAJECTORY_TYPES)[number];

export function isTrajectoryType(type: string): type is TrajectoryType {
  return (TRAJECTORY_TYPES as readonly string[]).includes(type);
}

/** Default repeat count for no-loop when the assertion has no value. */
export const DEFAULT_LOOP_LIMIT = 3;
/** Most tool calls listed in check details. */
const MAX_DETAIL_CALLS = 50;
/** Most trace errors listed in check details; traceErrorCount gives the full count when some are left out. */
export const MAX_DETAIL_TRACE_ERRORS = 10;

// ---------------------------------------------------------------------------
// Value forms
// ---------------------------------------------------------------------------

/** A tool name, or a prefix ending in "*" (for example "delete_*"). */
type NamePattern = string;

/**
 * How token-budget treats input tokens read from a prompt cache. "count" (the default) counts them like any input;
 * "exclude" leaves them out of input and total. Tokens written to a cache are always counted.
 */
type CachedTokens = "count" | "exclude";

type Spec =
  | { type: "tool-called"; name: NamePattern; args?: JsonRecord; min: number; max?: number }
  | { type: "tool-not-called"; name: NamePattern; args?: JsonRecord }
  | { type: "tool-order"; names: NamePattern[] }
  | { type: "tool-args"; name: NamePattern; schema: JsonSchema }
  | { type: "step-budget"; llmCalls?: number; toolCalls?: number }
  | { type: "token-budget"; input?: number; output?: number; total?: number; cached: CachedTokens }
  | { type: "cost-budget"; usd: number }
  | { type: "latency-budget"; ms: number }
  | { type: "no-loop"; limit: number }
  | { type: "no-error-unhandled" };

type Parsed = { ok: true; spec: Spec } | { ok: false; problem: string };

const ok = (spec: Spec): Parsed => ({ ok: true, spec });
const bad = (problem: string): Parsed => ({ ok: false, problem });

function isWhole(v: unknown, min: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min;
}

function isNamePattern(v: unknown): v is NamePattern {
  return typeof v === "string" && v !== "" && !v.slice(0, -1).includes("*");
}

/** Problem message for keys outside `allowed`, or null. */
function unknownKey(type: TrajectoryType, v: JsonRecord, allowed: readonly string[]): string | null {
  const extra = Object.keys(v).find((k) => !allowed.includes(k));
  return extra === undefined ? null : `"${type}" has an unknown key "${extra}" (allowed: ${allowed.join(", ")})`;
}

const NAME_RULE = `a non-empty tool name ("*" is allowed only at the end, as a prefix wildcard)`;

function parseToolCalled(type: "tool-called" | "tool-not-called", v: unknown): Parsed {
  const forms = type === "tool-called" ? "{ name, args?, min?, max? }" : "{ name, args? }";
  if (typeof v === "string") return isNamePattern(v) ? ok(type === "tool-called" ? { type, name: v, min: 1 } : { type, name: v }) : bad(`"${type}" needs ${NAME_RULE}`);
  if (!isRecord(v)) return bad(`"${type}" needs a tool name or ${forms}`);
  const extra = unknownKey(type, v, type === "tool-called" ? ["name", "args", "min", "max"] : ["name", "args"]);
  if (extra) return bad(extra);
  if (!isNamePattern(v.name)) return bad(`"${type}" name must be ${NAME_RULE}`);
  if (v.args !== undefined && !isRecord(v.args)) return bad(`"${type}" args must be an object of expected argument values`);
  const args = v.args as JsonRecord | undefined;
  if (type === "tool-not-called") return ok({ type, name: v.name, ...(args ? { args } : {}) });
  if (v.min !== undefined && !isWhole(v.min, 1)) return bad(`"tool-called" min must be a whole number of 1 or more`);
  const min = (v.min as number | undefined) ?? 1;
  if (v.max !== undefined && !isWhole(v.max, min)) return bad(`"tool-called" max must be a whole number no less than min (${min})`);
  return ok({ type, name: v.name, min, ...(args ? { args } : {}), ...(v.max !== undefined ? { max: v.max as number } : {}) });
}

function parseLimits<K extends string>(type: TrajectoryType, v: unknown, keys: readonly K[], plain: string): { ok: true; limits: Partial<Record<K, number>> } | { ok: false; problem: string } {
  const usage = `"${type}" needs ${plain}, or { ${keys.map((k) => `${k}?`).join(", ")} } with at least one whole number of 0 or more`;
  if (!isRecord(v)) return { ok: false, problem: usage };
  const extra = unknownKey(type, v, keys);
  if (extra) return { ok: false, problem: extra };
  const limits: Partial<Record<K, number>> = {};
  for (const k of keys) {
    if (v[k] === undefined) continue;
    if (!isWhole(v[k], 0)) return { ok: false, problem: `"${type}" ${k} must be a whole number of 0 or more` };
    limits[k] = v[k];
  }
  return Object.keys(limits).length > 0 ? { ok: true, limits } : { ok: false, problem: usage };
}

/**
 * token-budget value forms: a whole number (the total, input plus output), or { input?, output?, total?, cached? }
 * with at least one limit. cached is "count" (default) or "exclude" (see CachedTokens).
 */
function parseTokenBudget(v: unknown): Parsed {
  const type = "token-budget";
  if (isWhole(v, 0)) return ok({ type, total: v, cached: "count" });
  let cached: CachedTokens = "count";
  let limits = v;
  if (isRecord(v)) {
    const extra = unknownKey(type, v, ["input", "output", "total", "cached"]);
    if (extra) return bad(extra);
    if (v.cached !== undefined) {
      if (v.cached !== "count" && v.cached !== "exclude") return bad(`"token-budget" cached must be "count" or "exclude"`);
      cached = v.cached;
    }
    limits = Object.fromEntries(Object.entries(v).filter(([k]) => k !== "cached"));
  }
  const r = parseLimits(type, limits, ["input", "output", "total"], "a whole number of tokens (input plus output)");
  return r.ok ? ok({ type, ...r.limits, cached }) : bad(r.problem);
}

function parseSpec(type: TrajectoryType, v: unknown): Parsed {
  switch (type) {
    case "tool-called":
    case "tool-not-called":
      return parseToolCalled(type, v);
    case "tool-order":
      if (!Array.isArray(v) || v.length === 0) return bad(`"tool-order" needs a non-empty list of tool names, in the order they must be called`);
      return v.every(isNamePattern) ? ok({ type, names: v }) : bad(`"tool-order" entries must each be ${NAME_RULE}`);
    case "tool-args": {
      if (!isRecord(v)) return bad(`"tool-args" needs { name, schema } with a JSON schema object for the arguments`);
      const extra = unknownKey(type, v, ["name", "schema"]);
      if (extra) return bad(extra);
      if (!isNamePattern(v.name)) return bad(`"tool-args" name must be ${NAME_RULE}`);
      if (!isRecord(v.schema)) return bad(`"tool-args" schema must be a JSON schema object`);
      const problems = jsonSchemaProblems(v.schema);
      if (problems.length > 0) return bad(`"tool-args" schema cannot be checked: ${problems.join("; ")}`);
      return ok({ type, name: v.name, schema: v.schema });
    }
    case "step-budget": {
      if (isWhole(v, 0)) return ok({ type, llmCalls: v });
      const r = parseLimits(type, v, ["llm_calls", "tool_calls"], "a whole number of LLM calls");
      return r.ok ? ok({ type, llmCalls: r.limits.llm_calls, toolCalls: r.limits.tool_calls }) : bad(r.problem);
    }
    case "token-budget":
      return parseTokenBudget(v);
    case "cost-budget":
      return typeof v === "number" && Number.isFinite(v) && v >= 0 ? ok({ type, usd: v }) : bad(`"cost-budget" needs a maximum estimated cost in US dollars (a number of 0 or more)`);
    case "latency-budget":
      return isWhole(v, 1) ? ok({ type, ms: v }) : bad(`"latency-budget" needs a whole number of milliseconds (1 or more)`);
    case "no-loop":
      if (v === undefined) return ok({ type, limit: DEFAULT_LOOP_LIMIT });
      return isWhole(v, 2) ? ok({ type, limit: v }) : bad(`"no-loop" value, if given, must be a whole number of 2 or more (default ${DEFAULT_LOOP_LIMIT})`);
    case "no-error-unhandled":
      return v === undefined ? ok({ type }) : bad(`"no-error-unhandled" takes no value`);
  }
}

/**
 * Validates an assertion's `value` at config load. Returns one problem message, or null when valid.
 * The value forms are documented in docs/DESIGN.md (v2, trajectory assertions).
 */
export function validateTrajectoryValue(type: TrajectoryType, value: unknown): string | null {
  const parsed = parseSpec(type, value);
  return parsed.ok ? null : parsed.problem;
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

type ToolCall = TraceSpan & { tool: NonNullable<TraceSpan["tool"]> };

/**
 * All spans of all traces in start-time order, with the tool calls and LLM calls picked out. An LLM call that two
 * instrumentation layers recorded as nested LLM spans is one entry in llm (see src/traces/nested.ts).
 */
interface Trajectory {
  traces: readonly Trace[];
  spans: TraceSpan[];
  tools: ToolCall[];
  llm: TraceSpan[];
}

function trajectoryOf(traces: readonly Trace[]): Trajectory {
  const spans = orderSpans(traces.flatMap((t) => t.spans));
  return {
    traces,
    spans,
    tools: spans.filter((s): s is ToolCall => s.kind === "tool" && s.tool !== undefined),
    llm: orderSpans(llmCallsOf(traces).calls),
  };
}

/** Evaluates one trajectory assertion against ctx.traces. Never throws. */
export async function evaluateTrajectory(a: { type: AssertionType; value?: unknown }, ctx: AssertionContext): Promise<Verdict> {
  if (!isTrajectoryType(a.type)) return error(`"${a.type}" is not a trajectory assertion`);
  const parsed = parseSpec(a.type, a.value);
  if (!parsed.ok) return error(parsed.problem);
  const traces = ctx.traces ?? [];
  const traceErrors = ctx.traceErrors ?? [];
  if (traces.length === 0) return noTraces(traceErrors);
  let v: Verdict;
  try {
    v = parsed.spec.type === "tool-args" ? toolArgs(parsed.spec.name, parsed.spec.schema, trajectoryOf(traces), validateJsonSchema) : evaluateSpec(parsed.spec, trajectoryOf(traces), ctx);
  } catch (err) {
    v = error(`trajectory check failed: ${(err as Error).message}`);
  }
  return withTraceNotes(withTraceErrors(parsed.spec, v, traceErrors), ctx.traceNotes ?? []);
}

/** Notes (such as repeated spans dropped) go into details only: they never change the verdict. */
function withTraceNotes(v: Verdict, notes: readonly string[]): Verdict {
  if (notes.length === 0) return v;
  return { ...v, details: { ...v.details, traceNotes: notes.slice(0, MAX_DETAIL_TRACE_ERRORS) } };
}

/** Trace errors for check details: at most MAX_DETAIL_TRACE_ERRORS, plus traceErrorCount when some are left out. */
function traceErrorDetails(traceErrors: readonly string[]): { traceErrors: string[]; traceErrorCount?: number } {
  const shown = traceErrors.slice(0, MAX_DETAIL_TRACE_ERRORS);
  return shown.length < traceErrors.length ? { traceErrors: shown, traceErrorCount: traceErrors.length } : { traceErrors: shown };
}

/** The first trace error, shortened, and how many more there are. */
function traceErrorSummary(traceErrors: readonly string[]): string {
  const first = truncateText(traceErrors[0] ?? "", 200);
  return traceErrors.length > 1 ? `${first} (+${traceErrors.length - 1} more)` : first;
}

/**
 * Applies the trace-error rule at the top of this file: the verdict stands with a warning when the unread spans could
 * not change it, otherwise it becomes an error. Either way the trace errors go into details.
 */
function withTraceErrors(spec: Spec, v: Verdict, traceErrors: readonly string[]): Verdict {
  if (traceErrors.length === 0) return v;
  const summary = traceErrorSummary(traceErrors);
  const details = { ...v.details, ...traceErrorDetails(traceErrors) };
  if (v.status === "error") return error(`${v.message}; also, some trace lines could not be read: ${summary}`, details);
  if (standsWithUnreadSpans(spec, v)) return { ...v, message: `${v.message} (warning: some trace lines could not be read: ${summary})`, details };
  return error(`some trace lines could not be read, so this check cannot be trusted: ${summary}`, { ...details, readSpansGave: { status: v.status, message: v.message } });
}

/** True when spans missing from the trace could not change this pass or fail (see the rule at the top of this file). */
function standsWithUnreadSpans(spec: Spec, v: Verdict): boolean {
  if (v.status === "pass") return (spec.type === "tool-called" && spec.max === undefined) || spec.type === "tool-order";
  if (v.status !== "fail") return false;
  switch (spec.type) {
    case "tool-called":
      return spec.max !== undefined && Number(v.details?.matched) > spec.max;
    case "tool-args":
      return Number(v.details?.invalidCount) > 0;
    case "latency-budget":
      return v.details?.source === "traces";
    case "tool-not-called":
    case "step-budget":
    case "token-budget":
    case "cost-budget":
    case "no-loop":
      return true;
    case "tool-order":
    case "no-error-unhandled":
      return false;
  }
}

function noTraces(traceErrors: readonly string[]): Verdict {
  if (traceErrors.length === 0) return error("no traces for this case");
  const shown = traceErrors.slice(0, 3).join("; ");
  const more = traceErrors.length > 3 ? ` (+${traceErrors.length - 3} more)` : "";
  return error(`no traces for this case: ${shown}${more}`, traceErrorDetails(traceErrors));
}

function evaluateSpec(spec: Exclude<Spec, { type: "tool-args" }>, t: Trajectory, ctx: AssertionContext): Verdict {
  switch (spec.type) {
    case "tool-called":
      return toolCalled(spec, t);
    case "tool-not-called":
      return toolNotCalled(spec, t);
    case "tool-order":
      return toolOrder(spec.names, t);
    case "step-budget":
      return stepBudget(spec, t);
    case "token-budget":
      return tokenBudget(spec, t);
    case "cost-budget":
      return costBudget(spec.usd, t);
    case "latency-budget":
      return latencyBudget(spec.ms, t, ctx.durationMs);
    case "no-loop":
      return noLoop(spec.limit, t);
    case "no-error-unhandled":
      return noErrorUnhandled(t);
  }
}

// --- matching helpers --------------------------------------------------------

export function matchesName(pattern: NamePattern, name: string): boolean {
  return pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
}

/**
 * True when every key in `expected` is in `actual` with an equal value. Nested objects match as
 * subsets too; arrays and other values must be equal exactly (no type conversion, so 4 is not "4").
 */
export function argsMatch(expected: unknown, actual: unknown): boolean {
  if (isRecord(expected)) return isRecord(actual) && Object.keys(expected).every((k) => Object.hasOwn(actual, k) && argsMatch(expected[k], actual[k]));
  if (Array.isArray(expected)) return Array.isArray(actual) && canonicalJson(expected) === canonicalJson(actual);
  return expected === actual;
}

/**
 * An error when any of `calls` has arguments nested more than MAX_JSON_DEPTH levels deep (they are never compared or
 * validated, so a hostile trace cannot overflow the stack or slip past a check), otherwise null.
 */
function tooDeepArgs(calls: readonly ToolCall[], subject: string, verb: "compared" | "validated"): Verdict | null {
  const deep = calls.filter((c) => nestedTooDeep(c.tool.args)).length;
  if (deep === 0) return null;
  const which = `${deep} tool ${deep === 1 ? "call" : "calls"}${subject}`;
  return error(`the arguments of ${which} are nested more than ${MAX_JSON_DEPTH} levels deep, so they cannot be ${verb}`, { ...callNames(calls), tooDeep: deep });
}

/** Tool names in call order for check details: the first MAX_DETAIL_CALLS, plus the full count. */
function callNames(calls: readonly ToolCall[]): { calls: string[]; callCount: number } {
  return { calls: calls.slice(0, MAX_DETAIL_CALLS).map((c) => c.tool.name), callCount: calls.length };
}

const times = (n: number): string => `${n} ${n === 1 ? "time" : "times"}`;
const num = (n: number): string => n.toLocaleString("en-GB");

// --- tool checks -------------------------------------------------------------

/** Calls that match by name, split by whether their arguments were recorded. */
interface ArgsSplit {
  recorded: ToolCall[];
  unrecorded: ToolCall[];
}

/** Splits calls by whether their arguments were recorded. Without `args` to compare, every call counts as recorded. */
function splitByArgs(calls: ToolCall[], args: JsonRecord | undefined): ArgsSplit {
  if (args === undefined) return { recorded: calls, unrecorded: [] };
  return { recorded: calls.filter((c) => c.tool.args !== undefined), unrecorded: calls.filter((c) => c.tool.args === undefined) };
}

const callsText = (n: number): string => `${n} ${n === 1 ? "call" : "calls"}`;

/** The part of a message that says how many calls had no recorded arguments. */
function unrecordedText(n: number, name: NamePattern): string {
  return `${callsText(n)} to ${name} ${n === 1 ? "has" : "have"} no recorded arguments`;
}

function toolCalled(spec: Extract<Spec, { type: "tool-called" }>, t: Trajectory): Verdict {
  const byName = t.tools.filter((c) => matchesName(spec.name, c.tool.name));
  const deep = spec.args === undefined ? null : tooDeepArgs(byName, ` to ${spec.name}`, "compared");
  if (deep !== null) return deep;
  const split = splitByArgs(byName, spec.args);
  const matched = spec.args === undefined ? byName : split.recorded.filter((c) => argsMatch(spec.args, c.tool.args));
  const n = matched.length;
  const unknown = split.unrecorded.length;
  const needed = spec.max === undefined ? `needed at least ${spec.min}` : spec.min === spec.max ? `needed exactly ${spec.min}` : `needed ${spec.min} to ${spec.max}`;
  const withArgs = spec.args === undefined ? "" : " with matching args";
  const others = split.recorded.length - n;
  const otherArgs = others > 0 ? `; ${others} other ${others === 1 ? "call" : "calls"} had different args` : "";
  const message = `called ${spec.name}${withArgs} ${times(n)} (${needed}${otherArgs})`;
  const details = { ...callNames(t.tools), matched: n, min: spec.min, ...(spec.max !== undefined ? { max: spec.max } : {}), ...(spec.args ? { args: spec.args } : {}), ...(unknown > 0 ? { unrecordedArgs: unknown } : {}) };
  const tooMany = spec.max !== undefined && n > spec.max;
  const surelyTooFew = n + unknown < spec.min;
  const surelyWithin = n >= spec.min && (spec.max === undefined || n + unknown <= spec.max);
  if (unknown === 0 || tooMany || surelyTooFew || surelyWithin) {
    const note = unknown > 0 ? `; ${unrecordedText(unknown, spec.name)}, which could not change this` : "";
    return verdict(!tooMany && !surelyTooFew, message + note, message + note, details);
  }
  return error(`${message}, but ${unrecordedText(unknown, spec.name)}, so whether they match cannot be checked`, details);
}

function toolNotCalled(spec: Extract<Spec, { type: "tool-not-called" }>, t: Trajectory): Verdict {
  const byName = t.tools.filter((c) => matchesName(spec.name, c.tool.name));
  const deep = spec.args === undefined ? null : tooDeepArgs(byName, ` to ${spec.name}`, "compared");
  if (deep !== null) return deep;
  const split = splitByArgs(byName, spec.args);
  const matched = spec.args === undefined ? byName : split.recorded.filter((c) => argsMatch(spec.args, c.tool.args));
  const unknown = split.unrecorded.length;
  const withArgs = spec.args === undefined ? "" : " with those args";
  const details = { ...callNames(t.tools), matched: matched.length, ...(spec.args ? { args: spec.args } : {}), ...(unknown > 0 ? { unrecordedArgs: unknown } : {}) };
  if (matched.length > 0) {
    const names = spec.name.endsWith("*") ? ` (${[...new Set(matched.map((c) => c.tool.name))].join(", ")})` : "";
    return fail(`called ${spec.name}${withArgs} ${times(matched.length)}${names}, but it must not be called`, details);
  }
  if (unknown > 0) return error(`${unrecordedText(unknown, spec.name)}, so a call with those args cannot be ruled out`, details);
  return pass(`${spec.name} was not called${withArgs}`, details);
}

function toolOrder(names: readonly NamePattern[], t: Trajectory): Verdict {
  let found = 0;
  for (const call of t.tools) {
    const next = names[found];
    if (next !== undefined && matchesName(next, call.tool.name)) found += 1;
  }
  const details = { ...callNames(t.tools), expected: [...names], matchedInOrder: found };
  if (found === names.length) return pass(`called ${names.join(" then ")} in order`, details);
  const missing = names[found] as string;
  const after = found === 0 ? "" : ` after ${names.slice(0, found).join(", ")}`;
  return fail(`tool order not followed: no call to ${missing}${after}`, details);
}

type SchemaValidator = (value: unknown, schema: JsonSchema) => string[];

/** Problems with one call's args, or why they could not be checked (text too long for a pattern, a looping $ref). */
function checkArgs(args: unknown, schema: JsonSchema, validate: SchemaValidator): { errors: string[]; unchecked?: string } {
  try {
    return { errors: validate(args, schema) };
  } catch (err) {
    if (err instanceof JsonSchemaError) return { errors: [], unchecked: err.message };
    throw err;
  }
}

function toolArgs(name: NamePattern, schema: JsonSchema, t: Trajectory, validate: SchemaValidator): Verdict {
  const calls = t.tools.filter((c) => matchesName(name, c.tool.name));
  if (calls.length === 0) return fail(`no calls to ${name}`, callNames(t.tools));
  const deep = tooDeepArgs(calls, ` to ${name}`, "validated");
  if (deep !== null) return deep;
  const checked = calls
    .map((c, index) => ({ index, callId: c.tool.callId ?? c.id, args: c.tool.args }))
    .filter((r) => r.args !== undefined)
    .map(({ index, callId, args }) => ({ index, callId, ...checkArgs(args, schema, validate) }));
  const invalid = checked.filter((r) => r.errors.length > 0).map(({ index, callId, errors }) => ({ index, callId, errors }));
  const unchecked = checked.flatMap((r) => (r.unchecked === undefined ? [] : [{ index: r.index, callId: r.callId, reason: r.unchecked }]));
  const unknown = calls.filter((c) => c.tool.args === undefined).length;
  const details = {
    calls: calls.length,
    invalidCount: invalid.length,
    invalid: invalid.slice(0, MAX_DETAIL_CALLS),
    ...(unknown > 0 ? { unrecordedArgs: unknown } : {}),
    ...(unchecked.length > 0 ? { uncheckedCount: unchecked.length, unchecked: unchecked.slice(0, MAX_DETAIL_CALLS) } : {}),
  };
  if (invalid.length > 0) {
    const first = invalid[0] as (typeof invalid)[number];
    const subject = `${invalid.length} of ${calls.length} ${calls.length === 1 ? "call" : "calls"} to ${name} ${invalid.length === 1 ? "has" : "have"}`;
    return fail(`${subject} invalid args: ${first.errors.slice(0, 2).join("; ")}`, details);
  }
  if (unknown > 0) return error(`${unrecordedText(unknown, name)}, so ${unknown === 1 ? "it" : "they"} cannot be validated`, details);
  if (unchecked.length > 0) {
    const first = unchecked[0] as (typeof unchecked)[number];
    const subject = `${unchecked.length} of ${calls.length} ${calls.length === 1 ? "call" : "calls"} to ${name}`;
    return error(`the args of ${subject} cannot be validated: ${first.reason}`, details);
  }
  return pass(`${calls.length} ${calls.length === 1 ? "call" : "calls"} to ${name}, all with valid args`, details);
}

// --- budgets -----------------------------------------------------------------

function stepBudget(spec: Extract<Spec, { type: "step-budget" }>, t: Trajectory): Verdict {
  const actual = { llm_calls: t.llm.length, tool_calls: t.tools.length };
  const over: string[] = [];
  if (spec.llmCalls !== undefined && actual.llm_calls > spec.llmCalls) over.push(`${actual.llm_calls} LLM calls, over the budget of ${spec.llmCalls}`);
  if (spec.toolCalls !== undefined && actual.tool_calls > spec.toolCalls) over.push(`${actual.tool_calls} tool calls, over the budget of ${spec.toolCalls}`);
  const budget = { ...(spec.llmCalls !== undefined ? { llm_calls: spec.llmCalls } : {}), ...(spec.toolCalls !== undefined ? { tool_calls: spec.toolCalls } : {}) };
  const within = Object.entries(budget).map(([k, v]) => `${k === "llm_calls" ? "LLM calls" : "tool calls"} at most ${v}`).join(", ");
  const details = { ...actual, budget };
  if (over.length > 0) return fail(over.join("; "), details);
  return pass(`${actual.llm_calls} LLM calls and ${actual.tool_calls} tool calls (budget: ${within})`, details);
}

/**
 * Token sums for a budget. Each sum is capped at MAX_TOKEN_COUNT, so it stays finite. A span that lacks a count adds
 * nothing to that count, so with spans uncounted the sums are only a lower bound.
 */
interface TokenTotals {
  /** Input tokens counted against the budget: all input, less cache reads when they are excluded. */
  input: number;
  output: number;
  total: number;
  /** Input tokens read from a prompt cache, or undefined when no span reported them. */
  cacheRead: number | undefined;
  /** LLM spans that report any token count. */
  counted: number;
}

function tokenTotals(llm: readonly TraceSpan[], cached: CachedTokens): TokenTotals {
  let input = 0;
  let output = 0;
  let cacheRead: number | undefined;
  let counted = 0;
  for (const s of llm) {
    if (s.inputTokens === undefined && s.outputTokens === undefined) continue;
    counted += 1;
    const spanInput = s.inputTokens ?? 0;
    const spanCacheRead = Math.min(s.cacheReadTokens ?? 0, spanInput);
    if (s.cacheReadTokens !== undefined) cacheRead = addTokens(cacheRead ?? 0, spanCacheRead);
    input = addTokens(input, cached === "exclude" ? spanInput - spanCacheRead : spanInput);
    output = addTokens(output, s.outputTokens ?? 0);
  }
  return { input, output, total: addTokens(input, output), cacheRead, counted };
}

const NO_TOKENS = "the traces have no LLM spans with token counts";

/** Which token counts a budget needs from every LLM span. */
interface NeededCounts {
  input: boolean;
  output: boolean;
}

/** The LLM spans that lack a count in `needed`. */
function uncountedSpans(llm: readonly TraceSpan[], needed: NeededCounts): number {
  return llm.filter((s) => (needed.input && s.inputTokens === undefined) || (needed.output && s.outputTokens === undefined)).length;
}

/** The part of a message that says how many LLM spans lack a needed count. */
function uncountedText(uncounted: number, all: number, needed: NeededCounts): string {
  const what = needed.input && needed.output ? "input or output" : needed.input ? "input" : "output";
  return `${uncounted} of ${all} LLM ${all === 1 ? "span" : "spans"} ${uncounted === 1 ? "has" : "have"} no ${what} token count`;
}

function tokenBudget(spec: Extract<Spec, { type: "token-budget" }>, t: Trajectory): Verdict {
  const totals = tokenTotals(t.llm, spec.cached);
  if (totals.counted === 0) return error(NO_TOKENS);
  const limits = (["input", "output", "total"] as const).filter((k) => spec[k] !== undefined);
  const needed = { input: spec.input !== undefined || spec.total !== undefined, output: spec.output !== undefined || spec.total !== undefined };
  const uncounted = uncountedSpans(t.llm, needed);
  const over = limits.filter((k) => totals[k] > (spec[k] as number));
  const budget = Object.fromEntries(limits.map((k) => [k, spec[k]]));
  const leftOut = spec.cached === "exclude" ? `${num(totals.cacheRead ?? 0)} cache-read tokens left out` : "";
  const details = {
    inputTokens: totals.input,
    outputTokens: totals.output,
    totalTokens: totals.total,
    budget,
    ...(totals.cacheRead !== undefined ? { cacheReadTokens: totals.cacheRead } : {}),
    ...(spec.cached === "exclude" ? { cached: spec.cached } : {}),
    ...(uncounted > 0 ? { uncountedSpans: uncounted } : {}),
  };
  const notCounted = uncounted > 0 ? `; ${uncountedText(uncounted, t.llm.length, needed)}, which could only add more` : "";
  if (over.length > 0) return fail(over.map((k) => `${num(totals[k])} ${k} tokens, over the budget of ${num(spec[k] as number)}`).join("; ") + (leftOut ? ` (${leftOut})` : "") + notCounted, details);
  if (uncounted > 0) {
    const counted = `${num(totals.total)} tokens (input ${num(totals.input)}, output ${num(totals.output)})`;
    return error(`${uncountedText(uncounted, t.llm.length, needed)}, so the budget cannot be checked: the spans that were counted used ${counted}`, details);
  }
  if (totals.total >= MAX_TOKEN_COUNT) return error(`the token counts add up to ${num(MAX_TOKEN_COUNT)} or more, so they cannot be checked against the budget`, details);
  const used = `${num(totals.total)} tokens (input ${num(totals.input)}, output ${num(totals.output)}${leftOut ? `; ${leftOut}` : ""})`;
  return pass(`${used}, within budget (${limits.map((k) => `${k} at most ${num(spec[k] as number)}`).join(", ")})`, details);
}

/**
 * Estimated cost of the LLM spans, with cache reads and writes priced at the cache rates (see estimateCostUsd). Every
 * span needs both counts. A span that lacks one is priced on the count it has, so the cost is then a lower bound: over
 * the budget it fails, otherwise it is an error.
 */
function costBudget(usd: number, t: Trajectory): Verdict {
  if (tokenTotals(t.llm, "count").counted === 0) return error(NO_TOKENS);
  let cost = 0;
  const unpriced = new Set<string>();
  for (const s of t.llm) {
    const input = s.inputTokens ?? 0;
    const output = s.outputTokens ?? 0;
    if (input === 0 && output === 0) continue;
    const model = s.model ?? "(no model)";
    const c = estimateCostUsd(model, input, output, cacheOf(s));
    if (c === null) unpriced.add(model);
    else cost += c;
  }
  if (unpriced.size > 0) {
    const models = [...unpriced];
    return error(`cannot estimate cost: no price for ${models.join(", ")} in the price table`, { unpricedModels: models });
  }
  const needed = { input: true, output: true };
  const uncounted = uncountedSpans(t.llm, needed);
  const details = { costUsd: cost, budgetUsd: usd, costIsEstimate: true, ...(uncounted > 0 ? { uncountedSpans: uncounted } : {}) };
  const shown = `estimated cost $${cost.toFixed(4)}`;
  if (uncounted === 0) return verdict(cost <= usd, `${shown} (budget $${usd})`, `${shown}, over the budget of $${usd}`, details);
  const missing = uncountedText(uncounted, t.llm.length, needed);
  if (cost > usd) return fail(`${shown}, over the budget of $${usd}; ${missing}, which could only add more`, details);
  return error(`${missing}, so the cost cannot be checked: the spans that were counted cost an estimated $${cost.toFixed(4)} (budget $${usd})`, details);
}

const spansText = (n: number): string => `${n} ${n === 1 ? "span" : "spans"}`;

/**
 * Wall-clock extent of the spans that have both a start and an end time (spanTiming). Spans with only part of their
 * timing are not measured: when no span is complete the check errors. Only when no span has any timing at all does it
 * fall back to the command duration.
 */
function latencyBudget(budgetMs: number, t: Trajectory, durationMs: number | undefined): Verdict {
  const timing = spanTiming(t.spans);
  let latency: number;
  let source: "traces" | "command";
  if (timing.extentMs !== null) {
    latency = timing.extentMs;
    source = "traces";
  } else if (timing.incomplete > 0) {
    const incomplete = `${spansText(timing.incomplete)} with only part of ${timing.incomplete === 1 ? "its" : "their"} timing`;
    return error(`cannot check latency: no span has both a start and an end time (${incomplete})`, { incompleteSpans: timing.incomplete });
  } else if (durationMs !== undefined && durationMs > 0) {
    latency = durationMs;
    source = "command";
  } else {
    return error("cannot check latency: the traces have no timings and there is no command duration");
  }
  const notCounted = source === "traces" && timing.incomplete > 0 ? `; ${spansText(timing.incomplete)} with only part of ${timing.incomplete === 1 ? "its" : "their"} timing not counted` : "";
  const what = source === "traces" ? "traces took" : "command took (traces have no timings)";
  const details = { latencyMs: latency, budgetMs, source, ...(notCounted === "" ? {} : { incompleteSpans: timing.incomplete }) };
  return verdict(latency <= budgetMs, `${what} ${num(latency)} ms (budget ${num(budgetMs)} ms${notCounted})`, `${what} ${num(latency)} ms, over the budget of ${num(budgetMs)} ms${notCounted}`, details);
}

// --- loops and errors --------------------------------------------------------

function noLoop(limit: number, t: Trajectory): Verdict {
  const deep = tooDeepArgs(t.tools, "", "compared");
  if (deep !== null) return deep;
  const counts = new Map<string, { name: string; args: unknown; count: number }>();
  const unrecorded = new Map<string, number>();
  for (const c of t.tools) {
    if (c.tool.args === undefined) {
      unrecorded.set(c.tool.name, (unrecorded.get(c.tool.name) ?? 0) + 1);
      continue;
    }
    const key = `${c.tool.name}\u0000${canonicalJson(c.tool.args)}`;
    const entry = counts.get(key) ?? { name: c.tool.name, args: c.tool.args, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  const ranked = [...counts.values()].sort((a, b) => b.count - a.count);
  const loops = ranked.filter((r) => r.count >= limit);
  const most = ranked[0]?.count ?? 0;
  const leftOut = [...unrecorded.values()].reduce((a, b) => a + b, 0);
  const details = { limit, loops, mostRepeats: most, ...(leftOut > 0 ? { unrecordedArgs: Object.fromEntries(unrecorded) } : {}) };
  if (loops.length > 0) {
    const top = loops[0] as (typeof loops)[number];
    const others = loops.length > 1 ? ` (+${loops.length - 1} more)` : "";
    return fail(`${top.name} called ${times(top.count)} with the same args (limit: fewer than ${limit})${others}`, details);
  }
  // A tool whose calls without arguments, added to its largest group of equal arguments, reach the limit could loop.
  const possible = [...unrecorded].filter(([name, n]) => n + Math.max(0, ...ranked.filter((r) => r.name === name).map((r) => r.count)) >= limit);
  if (possible.length > 0) {
    const [name, n] = possible[0] as [string, number];
    return error(`${unrecordedText(n, name)}, so a loop of ${limit} or more calls with the same args cannot be ruled out`, details);
  }
  const note = leftOut > 0 ? `; ${callsText(leftOut)} with no recorded arguments left out, too few to make a loop` : "";
  return pass(`no tool called ${limit} or more times with the same args (most: ${most}${note})`, details);
}

interface UnhandledError {
  trace: string;
  span: string;
  error: string;
  reason: "no later LLM call" | "trace ends with this error";
}

const hasError = (s: TraceSpan): boolean => s.error !== undefined && s.error !== null;

/**
 * True when `later` comes after the errored span `failed` ended: it starts at or after failed's end time. When either
 * time is unknown, the trace order (start time, then file order) decides.
 *
 * Times are kept to within a microsecond (see nanosToMs), but some sources give only whole milliseconds for some of
 * them: the AI SDK's @ai-sdk/otel records start times in whole milliseconds and end times to the nanosecond. So when
 * either time is a whole millisecond, they are compared in whole milliseconds, and a tie within the same millisecond
 * is decided by the trace order too. A model call that replies to a tool that failed within a millisecond then counts
 * as after it, and the model call that asked for the tool, which comes before the tool in the trace order, does not.
 */
function startsAfterEnd(later: { span: TraceSpan; index: number }, failed: { span: TraceSpan; index: number }): boolean {
  const end = failed.span.endMs;
  const start = later.span.startMs;
  if (end === null || start === null) return later.index > failed.index;
  if (!Number.isInteger(start) && !Number.isInteger(end)) return start >= end;
  const s = Math.floor(start);
  const e = Math.floor(end);
  return s === e ? later.index > failed.index : s > e;
}

/**
 * True when the tool span `tool` surely started after `failed` ended. A tie within the same whole millisecond counts as
 * before: a tool asked for after the error needs a model call between them, and that call is the handler itself.
 */
function toolStartsAfterEnd(tool: { span: TraceSpan; index: number }, failed: { span: TraceSpan; index: number }): boolean {
  const end = failed.span.endMs;
  const start = tool.span.startMs;
  if (end === null || start === null) return tool.index > failed.index;
  if (!Number.isInteger(start) && !Number.isInteger(end)) return start >= end;
  return Math.floor(start) > Math.floor(end);
}

/**
 * True when `span` lies inside a tool span that started before `failed` ended and that does not hold `failed`: such a
 * tool got its arguments before the error, so a model call inside it (a sub-agent run as a tool) cannot have seen it.
 */
function insideToolStartedBefore(span: TraceSpan, failed: { span: TraceSpan; index: number }, byId: ReadonlyMap<string, TraceSpan>, indexById: ReadonlyMap<string, number>): boolean {
  const failedInAgent = hasAgentAround(failed.span, byId);
  const seen = new Set<string>();
  let parent = span.parentId === undefined ? undefined : byId.get(span.parentId);
  while (parent !== undefined && !seen.has(parent.id)) {
    seen.add(parent.id);
    const at = { span: parent, index: indexById.get(parent.id) ?? 0 };
    if (parent.kind === "tool" && parent.id !== failed.span.id && !isInside(failed.span, parent.id, byId) && !toolStartsAfterEnd(at, failed)) return true;
    // An agent running beside the failed span's own agent (two agents in parallel in one trace) got its input before
    // the error too. A tie goes by trace order: code may start the next agent in the millisecond the error ended. This
    // applies only when the failed span is in an agent of its own: a tool error outside any agent span (an app that
    // traces its own tools, or a parent that was not exported) can be handled by a model call in any agent.
    if (parent.kind === "agent" && failedInAgent && parent.id !== failed.span.id && !isInside(failed.span, parent.id, byId) && !startsAfterEnd(at, failed)) return true;
    parent = parent.parentId === undefined ? undefined : byId.get(parent.parentId);
  }
  return false;
}

/** True when one of the spans around `span`, followed by parentId within the trace, is an agent span. A cycle stops the walk. */
function hasAgentAround(span: TraceSpan, byId: ReadonlyMap<string, TraceSpan>): boolean {
  const seen = new Set<string>();
  let parent = span.parentId === undefined ? undefined : byId.get(span.parentId);
  while (parent !== undefined && !seen.has(parent.id)) {
    if (parent.kind === "agent") return true;
    seen.add(parent.id);
    parent = parent.parentId === undefined ? undefined : byId.get(parent.parentId);
  }
  return false;
}

/**
 * True when `span` lies inside the span with id `ancestorId`: one of its parents, followed by parentId within the trace,
 * is that span. A parent cycle stops the walk.
 */
function isInside(span: TraceSpan, ancestorId: string, byId: ReadonlyMap<string, TraceSpan>): boolean {
  const seen = new Set<string>();
  let parent = span.parentId;
  while (parent !== undefined && !seen.has(parent)) {
    if (parent === ancestorId) return true;
    seen.add(parent);
    parent = byId.get(parent)?.parentId;
  }
  return false;
}

/**
 * True when a call span around the errored span `failed` handled it: following parentId within the trace, through
 * "other" spans, there is an "llm" or "tool" span that did not fail and ends strictly after `failed` ends (both end
 * times known). A model call that retried a failed HTTP request and then succeeded is such a span, and so is a tool
 * that caught an error inside it. The walk stops at an agent span, since an agent's errors must be handled within it,
 * and at a parent cycle. These are never handled this way:
 * - an errored agent span, and a root span (it has nothing around it);
 * - an errored tool span inside an LLM span: a model call cannot react to a tool result within the same call, so a
 *   tool error needs a later LLM call (or a tool around it that did not fail).
 */
function handledByEnclosingCall(failed: TraceSpan, byId: ReadonlyMap<string, TraceSpan>): boolean {
  if (failed.kind === "agent" || failed.endMs === null) return false;
  const seen = new Set<string>();
  let parent = failed.parentId === undefined ? undefined : byId.get(failed.parentId);
  while (parent !== undefined && !seen.has(parent.id) && parent.kind !== "agent") {
    seen.add(parent.id);
    const canHandle = parent.kind === "tool" || (parent.kind === "llm" && failed.kind !== "tool");
    if (canHandle && !hasError(parent) && parent.endMs !== null && parent.endMs > failed.endMs) return true;
    parent = parent.parentId === undefined ? undefined : byId.get(parent.parentId);
  }
  return false;
}

/**
 * The errors of one trace that nothing handled. An error is handled when a call span around it that did not fail ends
 * after it (handledByEnclosingCall), or when an LLM span of the same trace starts at or after the errored span ends
 * (startsAfterEnd) and is not inside it. So an errored agent or root span, which ends after every call it holds, is
 * handled only by an LLM call that starts after it ends, and an LLM call that overlaps a failing tool did not see its
 * result.
 */
function unhandledErrors(trace: Trace): { unhandled: UnhandledError[]; insideCalls: number } {
  const byId = new Map(trace.spans.map((s) => [s.id, s]));
  const spans = trace.spans.map((span, index) => ({ span, index }));
  const indexById = new Map(trace.spans.map((s, i) => [s.id, i]));
  const found: UnhandledError[] = [];
  let insideCalls = 0;
  const llm = spans.filter((s) => s.span.kind === "llm");
  for (const failed of spans) {
    if (!hasError(failed.span)) continue;
    if (handledByEnclosingCall(failed.span, byId)) {
      insideCalls++;
      continue;
    }
    const comesAfter = (s: { span: TraceSpan; index: number }): boolean =>
      s !== failed && startsAfterEnd(s, failed) && !isInside(s.span, failed.span.id, byId) && !insideToolStartedBefore(s.span, failed, byId, indexById);
    if (llm.some(comesAfter)) continue;
    const reason = spans.some(comesAfter) ? "no later LLM call" : "trace ends with this error";
    found.push({ trace: trace.id, span: failed.span.tool?.name ?? failed.span.name, error: truncateText(failed.span.error as string, 200), reason });
  }
  return { unhandled: found, insideCalls };
}

/** The pass message for `errored` errors, all handled, `insideCalls` of them by a call span around them. */
function handledMessage(errored: number, insideCalls: number): string {
  if (errored === 0) return "no errors in the traces";
  const later = errored - insideCalls;
  const inside = "inside a call that then succeeded";
  if (insideCalls === 0) return errored === 1 ? "1 error, followed by an LLM call" : `${errored} errors, each followed by an LLM call`;
  if (later === 0) return errored === 1 ? `1 error, ${inside}` : `${errored} errors, each ${inside}`;
  return `${errored} errors: ${insideCalls} ${inside}, ${later} followed by an LLM call`;
}

function noErrorUnhandled(t: Trajectory): Verdict {
  const errored = t.spans.filter((s) => s.error !== undefined && s.error !== null).length;
  const perTrace = t.traces.map(unhandledErrors);
  const unhandled = perTrace.flatMap((r) => r.unhandled);
  const insideCalls = perTrace.reduce((n, r) => n + r.insideCalls, 0);
  const details = {
    erroredSpans: errored,
    unhandled: unhandled.slice(0, MAX_DETAIL_CALLS),
    ...(unhandled.length > MAX_DETAIL_CALLS ? { unhandledCount: unhandled.length } : {}),
    ...(insideCalls > 0 ? { handledInsideCall: insideCalls } : {}),
  };
  if (unhandled.length === 0) return pass(handledMessage(errored, insideCalls), details);
  const first = unhandled[0] as UnhandledError;
  const others = unhandled.length > 1 ? ` (+${unhandled.length - 1} more)` : "";
  const shortError = truncateText(first.error.replace(/\s+/g, " "), 80);
  const after = first.reason === "no later LLM call" ? "no LLM call came after it" : "the trace ends there";
  return fail(`${first.span} failed (${shortError}) and ${after}${others}`, details);
}
