// Small helpers shared by assertion modules.

import type { CheckResult } from "../types.ts";

export interface Verdict {
  status: CheckResult["status"];
  score?: number;
  message: string;
  details?: Record<string, unknown>;
}

export const pass = (message: string, details?: Record<string, unknown>): Verdict => ({ status: "pass", message, details });
export const fail = (message: string, details?: Record<string, unknown>): Verdict => ({ status: "fail", message, details });
export const error = (message: string, details?: Record<string, unknown>): Verdict => ({ status: "error", message, details });
export const verdict = (ok: boolean, okMessage: string, failMessage: string, details?: Record<string, unknown>): Verdict =>
  ok ? pass(okMessage, details) : fail(failMessage, details);

export function parseJson(text: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  try {
    return { ok: true, value: JSON.parse(text.trim()) };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

