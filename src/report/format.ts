// Number and text formatting for the report. Output is plain text: callers escape it.

export const NOT_AVAILABLE = "n/a";

export function percent(value: number | null | undefined, digits = 1): string {
  return value === null || value === undefined || !Number.isFinite(value) ? NOT_AVAILABLE : `${(value * 100).toFixed(digits)}%`;
}

export function fixed(value: number | null | undefined, digits = 3): string {
  return value === null || value === undefined || !Number.isFinite(value) ? NOT_AVAILABLE : value.toFixed(digits);
}

/** "83.3% [60.0%, 95.0%]" */
export function interval(rate: number, lo: number, hi: number): string {
  return `${percent(rate)} [${percent(lo)}, ${percent(hi)}]`;
}

export function duration(ms: number): string {
  if (!Number.isFinite(ms)) return NOT_AVAILABLE;
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

export function integer(value: number): string {
  return Number.isFinite(value) ? Math.round(value).toLocaleString("en-GB") : NOT_AVAILABLE;
}

/**
 * A count or other plain number as text: String(value) when it is a finite number, otherwise "n/a". The result holds
 * only digits, a sign, a decimal point or an exponent, so it is safe in HTML even when a results file put text where a
 * number belongs.
 */
export function num(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : NOT_AVAILABLE;
}

/** Cost is always an estimate from the price table; null means a model had no price. */
export function costEstimate(usd: number | null): string {
  if (usd === null) return "not priced";
  return typeof usd === "number" && Number.isFinite(usd) ? `$${usd.toFixed(4)} (estimate)` : NOT_AVAILABLE;
}
