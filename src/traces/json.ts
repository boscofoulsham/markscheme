// JSON helpers for trace ingestion. Trace files are untrusted data: they are parsed, never executed.

import { createHash } from "node:crypto";

export type JsonRecord = Record<string, unknown>;

export function isRecord(v: unknown): v is JsonRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Keys whose values are OTel nanosecond timestamps. */
const NANO_KEYS = new Set(["start_time_unix_nano", "end_time_unix_nano", "startTimeUnixNano", "endTimeUnixNano"]);

/**
 * Parses JSON text. Nanosecond timestamps written as JSON numbers are larger than 2^53, so JSON.parse
 * would round them. For the timestamp keys above, the reviver keeps the number's source digits as a
 * string instead (Node 22 passes the source text as the reviver's third argument), so they convert to
 * milliseconds exactly. A tool argument with one of these key names is affected in the same way.
 */
export function parseJson(text: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  try {
    return { ok: true, value: JSON.parse(text, keepNanoDigits) };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

function keepNanoDigits(key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value === "number" && NANO_KEYS.has(key) && typeof context?.source === "string") return context.source;
  return value;
}

const NANOS_PER_MICRO = 1_000n;

/**
 * Converts an OTel nanosecond timestamp (decimal string or number) to Unix milliseconds, kept to within a microsecond so
 * that the order of spans less than a millisecond apart is not lost (a mocked or replayed model call can be that
 * short). Zero, negative or unreadable values give null (OTLP uses 0 for "not set").
 */
export function nanosToMs(v: unknown): number | null {
  if (typeof v === "string" && /^\d{1,30}$/.test(v)) {
    const ms = Number(BigInt(v) / NANOS_PER_MICRO) / 1000;
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    const ms = Math.floor(v / 1e3) / 1000;
    return ms > 0 ? ms : null;
  }
  return null;
}

/**
 * Converts an ISO 8601 time to Unix milliseconds. Digits of the seconds past the third (the Python SDK writes
 * microseconds) are kept to the microsecond, as in nanosToMs.
 */
export function isoToMs(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) return null;
  const fraction = /[T ]\d{2}:\d{2}:\d{2}\.\d{3}(\d{1,3})/.exec(v);
  return fraction === null ? ms : ms + Number((fraction[1] ?? "").padEnd(3, "0")) / 1000;
}

/** Tool results are kept to this many characters (UTF-16 code units). */
export const TOOL_RESULT_MAX_CHARS = 4000;
const TRUNCATION_MARK = " ...[truncated]";

/** Truncates text to at most `max` characters, ending with a marker when cut, never splitting a surrogate pair. */
export function truncateText(text: string, max = TOOL_RESULT_MAX_CHARS): string {
  if (text.length <= max) return text;
  let cut = max - TRUNCATION_MARK.length;
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return text.slice(0, cut) + TRUNCATION_MARK;
}

/** A tool call's recorded arguments: their value, or unknown with the reason, worded to follow the field that held them. */
export type ToolArgs = { known: true; value: unknown } | { known: false; reason: string };

/**
 * Reads a tool call's recorded arguments. A value that is not a string (an object from OTLP kvlistValue or a Claude
 * Code tool_use input) is kept as it is. A string must hold JSON. When the JSON is itself a string (arguments encoded
 * twice), that string is parsed once more, and it must give a value that is not a string. Anything else is unknown:
 * text that is not JSON (often cut off by an attribute length limit) is not the arguments the tool was given, so it
 * must not be compared as if it were.
 */
export function readToolArgs(v: unknown): ToolArgs {
  if (typeof v !== "string") return { known: true, value: v };
  const once = parseArgsText(v);
  if (once === undefined) return { known: false, reason: "is not valid JSON (it may have been cut off)" };
  if (typeof once.value !== "string") return { known: true, value: once.value };
  const twice = parseArgsText(once.value);
  if (twice === undefined || typeof twice.value === "string") return { known: false, reason: "is a JSON string that does not hold JSON" };
  return { known: true, value: twice.value };
}

function parseArgsText(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
}

/** Tool results become text: strings as they are, anything else as JSON, then truncated. */
export function resultText(v: unknown): string {
  return truncateText(typeof v === "string" ? v : (JSON.stringify(v) ?? String(v)));
}

/** Deepest nesting of arrays and objects that trace checks compare or validate. */
export const MAX_JSON_DEPTH = 64;
/** Stands in for a value nested deeper than MAX_JSON_DEPTH. */
export const TOO_DEEP_MARKER = `[nested more than ${MAX_JSON_DEPTH} levels deep]`;

/**
 * True when `v` nests arrays or objects more than `max` levels deep (a scalar is 0 levels, [] is 1). The walk uses its
 * own stack rather than recursion, so untrusted values of any depth are safe to check.
 */
export function nestedTooDeep(v: unknown, max = MAX_JSON_DEPTH): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: v, depth: 0 }];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    if (typeof item.value !== "object" || item.value === null) continue;
    if (item.depth >= max) return true;
    for (const child of Object.values(item.value)) stack.push({ value: child, depth: item.depth + 1 });
  }
  return false;
}

/**
 * JSON with object keys sorted at every level, so equal values give equal text. Arrays and objects nested more than
 * MAX_JSON_DEPTH levels deep are replaced by TOO_DEEP_MARKER, so this never overflows the stack. Callers that compare
 * untrusted values check nestedTooDeep first, because values that differ only below that depth give the same text.
 */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(sortKeys(v, 0)) ?? "null";
}

function sortKeys(v: unknown, depth: number): unknown {
  if (typeof v !== "object" || v === null) return v;
  if (depth >= MAX_JSON_DEPTH) return TOO_DEEP_MARKER;
  if (Array.isArray(v)) return v.map((x) => sortKeys(x, depth + 1));
  const out: JsonRecord = {};
  for (const key of Object.keys(v).sort()) out[key] = sortKeys((v as JsonRecord)[key], depth + 1);
  return out;
}

/**
 * A SHA-256 digest of canonicalJson(v), so equal digests mean equal values. A value nested more than MAX_JSON_DEPTH
 * levels deep gives null, because canonicalJson cannot tell such values apart: callers treat null as matching nothing.
 */
export function jsonFingerprint(v: unknown): string | null {
  if (nestedTooDeep(v)) return null;
  return createHash("sha256").update(canonicalJson(v)).digest("base64");
}

/** Largest token count kept, so counts and their sums stay finite, exact whole numbers. */
export const MAX_TOKEN_COUNT = Number.MAX_SAFE_INTEGER;

/** A whole number from 0 to MAX_TOKEN_COUNT, from a number or a numeric string, else undefined. */
export function count(v: unknown): number | undefined {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/**
 * A token count, as count. An absent value (undefined or null) gives undefined. Any other value that count rejects also
 * gives undefined, with a problem naming `key` added to `problems`, so a hostile count such as 1e308 is reported (and
 * can never make a sum overflow). Use it for counts whose loss would make totals too low.
 */
export function tokenCount(v: unknown, key: string, problems: string[]): number | undefined {
  if (v === undefined || v === null) return undefined;
  const n = count(v);
  if (n !== undefined) return n;
  problems.push(`${key} is not a whole number from 0 to ${MAX_TOKEN_COUNT} (got ${describeValue(v)}), so it was ignored`);
  return undefined;
}

/** Adds token counts, capped at MAX_TOKEN_COUNT. */
export function addTokens(a: number, b: number): number {
  return Math.min(a + b, MAX_TOKEN_COUNT);
}

/** A short, safe description of an untrusted value for a problem message. */
export function describeValue(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(truncateText(v, 40));
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return Array.isArray(v) ? "a list" : typeof v === "object" ? "an object" : typeof v;
}

export function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** Stands in for the name of a tool call whose name cannot be read. The brackets and space keep it apart from real tool names. */
export const UNNAMED_TOOL = "(unnamed tool)";

/** A tool name with surrounding white space removed, or undefined when `v` is not a string or is blank. */
export function readToolName(v: unknown): string | undefined {
  return typeof v === "string" ? nonEmptyString(v.trim()) : undefined;
}
