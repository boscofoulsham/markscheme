// Trajectory assertions on traces. Outcome checks stay primary: these check the path an agent took and
// are documented as secondary. Use them for hard rules (never call delete_*) and budgets.
//
// When an attempt has several traces, every check except no-error-unhandled looks at all their spans
// together, in start-time order. no-error-unhandled looks at each trace on its own, because a later LLM
// call in another trace did not see the error. Only "llm" spans count towards LLM calls and tokens, so
// usage that an agent span repeats from its children is not counted twice.

import type { AssertionContext } from "../assertions.ts";
import { cacheOf } from "../reliability/index.ts";
import { estimateCostUsd } from "../reliability/prices.ts";
import { validateJsonSchema } from "./json-schema.ts";
import { canonicalJson, isRecord, truncateText, type JsonRecord } from "../traces/json.ts";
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

/** All spans of all traces in start-time order, with the tool calls and LLM calls picked out. */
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
    llm: spans.filter((s) => s.kind === "llm"),
  };
}

/** Evaluates one trajectory assertion against ctx.traces. Never throws. */
export async function evaluateTrajectory(a: { type: AssertionType; value?: unknown }, ctx: AssertionContext): Promise<Verdict> {
  if (!isTrajectoryType(a.type)) return error(`"${a.type}" is not a trajectory assertion`);
  const parsed = parseSpec(a.type, a.value);
  if (!parsed.ok) return error(parsed.problem);
  const traces = ctx.traces ?? [];
  if (traces.length === 0) return noTraces(ctx.traceErrors ?? []);
  try {
    if (parsed.spec.type === "tool-args") {
      return toolArgs(parsed.spec.name, parsed.spec.schema, trajectoryOf(traces), validateJsonSchema);
    }
    return evaluateSpec(parsed.spec, trajectoryOf(traces), ctx);
  } catch (err) {
    return error(`trajectory check failed: ${(err as Error).message}`);
  }
}

function noTraces(traceErrors: readonly string[]): Verdict {
  if (traceErrors.length === 0) return error("no traces for this case");
  const shown = traceErrors.slice(0, 3).join("; ");
  const more = traceErrors.length > 3 ? ` (+${traceErrors.length - 3} more)` : "";
  return error(`no traces for this case: ${shown}${more}`, { traceErrors: [...traceErrors] });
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

/** Tool names in call order for check details: the first MAX_DETAIL_CALLS, plus the full count. */
function callNames(calls: readonly ToolCall[]): { calls: string[]; callCount: number } {
  return { calls: calls.slice(0, MAX_DETAIL_CALLS).map((c) => c.tool.name), callCount: calls.length };
}

const times = (n: number): string => `${n} ${n === 1 ? "time" : "times"}`;
const num = (n: number): string => n.toLocaleString("en-GB");

// --- tool checks -------------------------------------------------------------

function toolCalled(spec: Extract<Spec, { type: "tool-called" }>, t: Trajectory): Verdict {
  const byName = t.tools.filter((c) => matchesName(spec.name, c.tool.name));
  const matched = spec.args === undefined ? byName : byName.filter((c) => argsMatch(spec.args, c.tool.args));
  const n = matched.length;
  const needed = spec.max === undefined ? `needed at least ${spec.min}` : spec.min === spec.max ? `needed exactly ${spec.min}` : `needed ${spec.min} to ${spec.max}`;
  const withArgs = spec.args === undefined ? "" : " with matching args";
  const otherArgs = spec.args !== undefined && byName.length > n ? `; ${byName.length - n} other ${byName.length - n === 1 ? "call" : "calls"} had different args` : "";
  const message = `called ${spec.name}${withArgs} ${times(n)} (${needed}${otherArgs})`;
  const details = { ...callNames(t.tools), matched: n, min: spec.min, ...(spec.max !== undefined ? { max: spec.max } : {}), ...(spec.args ? { args: spec.args } : {}) };
  return verdict(n >= spec.min && (spec.max === undefined || n <= spec.max), message, message, details);
}

function toolNotCalled(spec: Extract<Spec, { type: "tool-not-called" }>, t: Trajectory): Verdict {
  const matched = t.tools.filter((c) => matchesName(spec.name, c.tool.name) && (spec.args === undefined || argsMatch(spec.args, c.tool.args)));
  const withArgs = spec.args === undefined ? "" : " with those args";
  const details = { ...callNames(t.tools), matched: matched.length, ...(spec.args ? { args: spec.args } : {}) };
  if (matched.length === 0) return pass(`${spec.name} was not called${withArgs}`, details);
  const names = spec.name.endsWith("*") ? ` (${[...new Set(matched.map((c) => c.tool.name))].join(", ")})` : "";
  return fail(`called ${spec.name}${withArgs} ${times(matched.length)}${names}, but it must not be called`, details);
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

function toolArgs(name: NamePattern, schema: JsonSchema, t: Trajectory, validate: SchemaValidator): Verdict {
  const calls = t.tools.filter((c) => matchesName(name, c.tool.name));
  if (calls.length === 0) return fail(`no calls to ${name}`, callNames(t.tools));
  const invalid = calls
    .map((c, index) => ({ index, callId: c.tool.callId ?? c.id, errors: validate(c.tool.args ?? null, schema) }))
    .filter((r) => r.errors.length > 0);
  const details = { calls: calls.length, invalidCount: invalid.length, invalid: invalid.slice(0, MAX_DETAIL_CALLS) };
  if (invalid.length === 0) return pass(`${calls.length} ${calls.length === 1 ? "call" : "calls"} to ${name}, all with valid args`, details);
  const first = invalid[0] as (typeof invalid)[number];
  const subject = `${invalid.length} of ${calls.length} ${calls.length === 1 ? "call" : "calls"} to ${name} ${invalid.length === 1 ? "has" : "have"}`;
  return fail(`${subject} invalid args: ${first.errors.slice(0, 2).join("; ")}`, details);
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

interface TokenTotals {
  /** Input tokens counted against the budget: all input, less cache reads when they are excluded. */
  input: number;
  output: number;
  total: number;
  /** Input tokens read from a prompt cache, or undefined when no span reported them. */
  cacheRead: number | undefined;
  /** LLM spans that report token counts. */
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
    if (s.cacheReadTokens !== undefined) cacheRead = (cacheRead ?? 0) + spanCacheRead;
    input += cached === "exclude" ? spanInput - spanCacheRead : spanInput;
    output += s.outputTokens ?? 0;
  }
  return { input, output, total: input + output, cacheRead, counted };
}

const NO_TOKENS = "the traces have no LLM spans with token counts";

function tokenBudget(spec: Extract<Spec, { type: "token-budget" }>, t: Trajectory): Verdict {
  const totals = tokenTotals(t.llm, spec.cached);
  if (totals.counted === 0) return error(NO_TOKENS);
  const limits = (["input", "output", "total"] as const).filter((k) => spec[k] !== undefined);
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
  };
  if (over.length > 0) return fail(over.map((k) => `${num(totals[k])} ${k} tokens, over the budget of ${num(spec[k] as number)}`).join("; ") + (leftOut ? ` (${leftOut})` : ""), details);
  const used = `${num(totals.total)} tokens (input ${num(totals.input)}, output ${num(totals.output)}${leftOut ? `; ${leftOut}` : ""})`;
  return pass(`${used}, within budget (${limits.map((k) => `${k} at most ${num(spec[k] as number)}`).join(", ")})`, details);
}

/** Estimated cost of the LLM spans, with cache reads and writes priced at the cache rates (see estimateCostUsd). */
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
  const details = { costUsd: cost, budgetUsd: usd, costIsEstimate: true };
  const shown = `estimated cost $${cost.toFixed(4)}`;
  return verdict(cost <= usd, `${shown} (budget $${usd})`, `${shown}, over the budget of $${usd}`, details);
}

function latencyBudget(budgetMs: number, t: Trajectory, durationMs: number | undefined): Verdict {
  let start = Infinity;
  let end = -Infinity;
  for (const s of t.spans) {
    if (s.startMs === null) continue;
    start = Math.min(start, s.startMs);
    end = Math.max(end, s.endMs ?? s.startMs);
  }
  let latency: number;
  let source: "traces" | "command";
  if (start !== Infinity) {
    latency = Math.max(0, end - start);
    source = "traces";
  } else if (durationMs !== undefined && durationMs > 0) {
    latency = durationMs;
    source = "command";
  } else {
    return error("cannot check latency: the traces have no timings and there is no command duration");
  }
  const what = source === "traces" ? "traces took" : "command took (traces have no timings)";
  const details = { latencyMs: latency, budgetMs, source };
  return verdict(latency <= budgetMs, `${what} ${num(latency)} ms (budget ${num(budgetMs)} ms)`, `${what} ${num(latency)} ms, over the budget of ${num(budgetMs)} ms`, details);
}

// --- loops and errors --------------------------------------------------------

function noLoop(limit: number, t: Trajectory): Verdict {
  const counts = new Map<string, { name: string; args: unknown; count: number }>();
  for (const c of t.tools) {
    const key = `${c.tool.name}\u0000${canonicalJson(c.tool.args ?? null)}`;
    const entry = counts.get(key) ?? { name: c.tool.name, args: c.tool.args ?? null, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  const ranked = [...counts.values()].sort((a, b) => b.count - a.count);
  const loops = ranked.filter((r) => r.count >= limit);
  const most = ranked[0]?.count ?? 0;
  const details = { limit, loops, mostRepeats: most };
  if (loops.length === 0) return pass(`no tool called ${limit} or more times with the same args (most: ${most})`, details);
  const top = loops[0] as (typeof loops)[number];
  const others = loops.length > 1 ? ` (+${loops.length - 1} more)` : "";
  return fail(`${top.name} called ${times(top.count)} with the same args (limit: fewer than ${limit})${others}`, details);
}

interface UnhandledError {
  trace: string;
  span: string;
  error: string;
  reason: "no later LLM call" | "trace ends with this error";
}

function unhandledErrors(trace: Trace): UnhandledError[] {
  const found: UnhandledError[] = [];
  const last = trace.spans.length - 1;
  const lastLlm = trace.spans.findLastIndex((s) => s.kind === "llm");
  trace.spans.forEach((s, i) => {
    if (s.error === undefined || s.error === null) return;
    const base = { trace: trace.id, span: s.tool?.name ?? s.name, error: truncateText(s.error, 200) };
    if (i === last) found.push({ ...base, reason: "trace ends with this error" });
    else if (s.kind === "tool" && i > lastLlm) found.push({ ...base, reason: "no later LLM call" });
  });
  return found;
}

function noErrorUnhandled(t: Trajectory): Verdict {
  const errored = t.spans.filter((s) => s.error !== undefined && s.error !== null).length;
  const unhandled = t.traces.flatMap(unhandledErrors);
  const details = { erroredSpans: errored, unhandled };
  if (unhandled.length === 0) {
    if (errored === 0) return pass("no errors in the traces", details);
    return pass(errored === 1 ? "1 error, followed by an LLM call" : `${errored} errors, each followed by an LLM call`, details);
  }
  const first = unhandled[0] as UnhandledError;
  const others = unhandled.length > 1 ? ` (+${unhandled.length - 1} more)` : "";
  const shortError = truncateText(first.error.replace(/\s+/g, " "), 80);
  const after = first.reason === "no later LLM call" ? "no LLM call came after it" : "the trace ends there";
  return fail(`${first.span} failed (${shortError}) and ${after}${others}`, details);
}
