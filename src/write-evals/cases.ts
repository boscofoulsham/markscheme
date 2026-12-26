// Turns the writer agent's answer into suite cases. Everything in it is untrusted: sizes are capped, only check
// kinds that execute nothing are allowed, patterns that could hang the matcher are refused, and each case must
// load with the suite loader and must not pass on an empty or echoed answer.

import { tmpdir } from "node:os";
import { stringify } from "yaml";
import { parseSuite } from "../config.ts";
import { evaluateAssertion } from "../assertions.ts";
import { removeNearDuplicates } from "../synth/dedupe.ts";
import type { Assertion, AssertionType, SuiteCase } from "../types.ts";
import { cleanOneLine } from "../util/text.ts";

export const CASE_KINDS = ["ordinary", "hard", "refuse"] as const;
export type CaseKind = (typeof CASE_KINDS)[number];

/** Check kinds that only read the answer. Nothing here runs a command or reads a file. */
export const SAFE_CHECKS: readonly AssertionType[] = [
  "contains",
  "not-contains",
  "icontains",
  "regex",
  "not-regex",
  "equals",
  "is-json",
  "json-schema",
  "max-length",
  "min-length",
  "no-em-dash",
  "british-english",
  "llm-rubric",
];

export const MAX_CASES = 100;
export const MAX_INPUT_CHARS = 4000;
export const MAX_VALUE_CHARS = 1500;
export const MAX_PATTERN_CHARS = 200;
export const MAX_REFERENCE_CHARS = 8000;
const MAX_CHECKS = 6;
export const DUPLICATE_SIMILARITY = 0.6;

export interface Case {
  id: string;
  kind: CaseKind;
  input: string;
  why: string;
  /** What a good answer must do, in plain words, for a blind judge. */
  must: string;
  /** How a bad answer fails, in plain words, for the proposer. */
  fails: string;
  assert: Assertion[];
  /** The writer's example of a good answer. Used to test the checks, never written to a suite. */
  reference?: string;
}

export interface Rejected {
  id: string;
  reason: string;
}

export const STUDY_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    purpose: { type: "string" },
    failure_modes: { type: "array", items: { type: "string" } },
    cases: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          kind: { type: "string", enum: [...CASE_KINDS] },
          input: { type: "string" },
          why: { type: "string" },
          good_answer: { type: "string" },
          good_answer_must: { type: "string" },
          fails_by: { type: "string" },
          checks: {
            type: "array",
            items: {
              type: "object",
              properties: { type: { type: "string", enum: [...SAFE_CHECKS] }, value: { type: "string" } },
              required: ["type"],
              additionalProperties: false,
            },
          },
        },
        required: ["id", "kind", "input", "why", "good_answer_must", "fails_by", "checks"],
        additionalProperties: false,
      },
    },
  },
  required: ["purpose", "failure_modes", "cases"],
  additionalProperties: false,
};

/**
 * Why a pattern is refused, or undefined. It refuses back-references, a repeated group that itself repeats or
 * offers a choice, and many open-ended repeats, which are the usual causes of runaway matching.
 */
export function patternProblem(pattern: string): string | undefined {
  if (pattern.length > MAX_PATTERN_CHARS) return `is longer than ${MAX_PATTERN_CHARS} characters`;
  const body = /^\/(.+)\/[dgimsuvy]*$/s.exec(pattern)?.[1] ?? pattern;
  const flat = body.replace(/\\[1-9]|\\k</g, "\u0000").replace(/\\./g, "x").replace(/\[[^\]]*\]/g, "x");
  if (flat.includes("\u0000")) return "uses a back-reference";
  const groups: boolean[] = [];
  let open = 0;
  for (let i = 0; i < flat.length; i++) {
    const c = flat[i]!;
    const repeats = c === "*" || c === "+" || (c === "{" && /^\{\d*,\d*\}/.test(flat.slice(i)));
    if (repeats) open++;
    if (c === "(") groups.push(false);
    else if (c === ")") {
      const risky = groups.pop() ?? false;
      if (risky && /^([*+]|\{\d)/.test(flat.slice(i + 1))) return "repeats a group that itself repeats or has alternatives";
      if (risky && groups.length > 0) groups[groups.length - 1] = true;
    } else if ((repeats || c === "|") && groups.length > 0) groups[groups.length - 1] = true;
  }
  return open > 4 ? "has more than four open-ended repeats" : undefined;
}

const hasPatternKey = (value: unknown, depth = 0): boolean =>
  depth > 20 || (typeof value === "object" && value !== null && Object.entries(value).some(([k, v]) => k === "pattern" || k === "patternProperties" || hasPatternKey(v, depth + 1)));

function toAssertion(raw: unknown): Assertion | string {
  if (typeof raw !== "object" || raw === null) return "a check is not an object";
  const { type, value } = raw as { type?: unknown; value?: unknown };
  if (!SAFE_CHECKS.includes(type as AssertionType)) return `check type ${JSON.stringify(String(type).slice(0, 40))} is not allowed`;
  const kind = type as AssertionType;
  if (kind === "is-json" || kind === "no-em-dash" || kind === "british-english") return { type: kind };
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "object") return `"${kind}" has no value`;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text === undefined || text === "" || text.length > MAX_VALUE_CHARS) return `"${kind}" value is empty or too long`;
  if (kind === "max-length" || kind === "min-length") {
    const n = Number(text);
    return Number.isInteger(n) && n >= 0 ? { type: kind, value: n } : `"${kind}" needs a whole number`;
  }
  if (kind === "regex" || kind === "not-regex") {
    const problem = patternProblem(text);
    return problem ? `pattern ${problem}` : { type: kind, value: text };
  }
  if (kind === "json-schema") {
    let schema: unknown;
    try {
      schema = typeof value === "string" ? JSON.parse(value) : value;
    } catch {
      return "the JSON schema is not JSON";
    }
    return hasPatternKey(schema) ? "the JSON schema uses patterns" : { type: kind, value: schema };
  }
  return { type: kind, value: text };
}

/** True when the deterministic checks alone would pass this answer. A judged check is not asked. */
export async function passesDeterministically(assert: readonly Assertion[], input: string, output: string): Promise<boolean> {
  if (assert.some((a) => a.type === "llm-rubric")) return false;
  for (const [index, a] of assert.entries()) {
    const r = await evaluateAssertion(a, { caseId: "probe", index, output, input, exitCode: 0 });
    if (r.status !== "pass") return false;
  }
  return true;
}

function loadProblem(c: SuiteCase): string | undefined {
  try {
    parseSuite(stringify({ version: 2, name: "probe", run: { command: "true" }, cases: [c] }), tmpdir(), "case");
    return undefined;
  } catch (err) {
    return cleanOneLine((err as Error).message).slice(0, 300);
  }
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "case";
}

export async function validateCases(raw: readonly unknown[]): Promise<{ cases: Case[]; rejected: Rejected[] }> {
  const cases: Case[] = [];
  const rejected: Rejected[] = [];
  const used = new Set<string>();
  for (const [i, item] of raw.slice(0, MAX_CASES).entries()) {
    const r = (item ?? {}) as Record<string, unknown>;
    const base = slug(typeof r.id === "string" ? r.id : `case-${i + 1}`);
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    const reject = (reason: string) => rejected.push({ id, reason });
    const input = typeof r.input === "string" ? r.input : "";
    if (!input.trim() || input.length > MAX_INPUT_CHARS) {
      reject("the input is empty or too long");
      continue;
    }
    const checks = Array.isArray(r.checks) ? r.checks.slice(0, MAX_CHECKS) : [];
    const assert: Assertion[] = [];
    let problem = checks.length === 0 ? "it has no checks" : undefined;
    for (const check of checks) {
      const a = toAssertion(check);
      if (typeof a === "string") problem ??= a;
      else assert.push(a);
    }
    problem ??= loadProblem({ id, input, assert });
    if (!problem && (await passesDeterministically(assert, input, ""))) problem = "its checks pass on an empty answer";
    if (!problem && (await passesDeterministically(assert, input, input))) problem = "its checks pass when the input is echoed back";
    const plain = (v: unknown): string => cleanOneLine(typeof v === "string" ? v : "").slice(0, 600);
    const must = plain(r.good_answer_must);
    if (!must) problem ??= "it has no plain statement of what a good answer must do";
    if (problem) {
      reject(problem);
      continue;
    }
    const c: Case = {
      id,
      kind: CASE_KINDS.find((k) => k === r.kind) ?? "ordinary",
      input,
      why: plain(r.why).slice(0, 300),
      must,
      fails: plain(r.fails_by),
      assert,
    };
    if (typeof r.good_answer === "string" && r.good_answer.trim()) c.reference = r.good_answer.slice(0, MAX_REFERENCE_CHARS);
    cases.push(c);
  }
  const deduped = removeNearDuplicates(cases.map((c) => ({ id: c.id, text: c.input })), DUPLICATE_SIMILARITY);
  for (const d of deduped.removed) rejected.push({ id: d.id, reason: `near duplicate of ${d.similarTo}` });
  const kept = new Set(deduped.kept);
  return { cases: cases.filter((c) => kept.has(c.id)), rejected };
}
