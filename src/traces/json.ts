// JSON helpers for trace ingestion. Trace files are untrusted data: they are parsed, never executed.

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

const NANOS_PER_MS = 1_000_000n;

/**
 * Converts an OTel nanosecond timestamp (decimal string or number) to Unix milliseconds, rounding
 * down. Zero, negative or unreadable values give null (OTLP uses 0 for "not set").
 */
export function nanosToMs(v: unknown): number | null {
  if (typeof v === "string" && /^\d{1,30}$/.test(v)) {
    const ms = Number(BigInt(v) / NANOS_PER_MS);
    return ms > 0 ? ms : null;
  }
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    const ms = Math.floor(v / 1e6);
    return ms > 0 ? ms : null;
  }
  return null;
}

/** Parses an ISO 8601 timestamp to Unix milliseconds, or null. */
export function isoToMs(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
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

/** Tool arguments: parsed when the string is JSON, otherwise kept as the raw string. */
export function parseToolArgs(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/** Tool results become text: strings as they are, anything else as JSON, then truncated. */
export function resultText(v: unknown): string {
  return truncateText(typeof v === "string" ? v : (JSON.stringify(v) ?? String(v)));
}

/** JSON with object keys sorted at every level, so equal values give equal text. */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(sortKeys(v)) ?? "null";
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!isRecord(v)) return v;
  const out: JsonRecord = {};
  for (const key of Object.keys(v).sort()) out[key] = sortKeys(v[key]);
  return out;
}

/** Non-negative finite number from a number or numeric string, else undefined. */
export function count(v: unknown): number | undefined {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}
