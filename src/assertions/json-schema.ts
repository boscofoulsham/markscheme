// JSON value helpers shared by assertions: deep equality and a JSON schema validator.
// Kept apart from src/assertions.ts so trajectory checks can use them without an import cycle.
//
// The validator follows JSON Schema draft 2020-12 for the keywords in KEYWORD_RULES. It never skips a keyword:
// a schema that uses any other keyword (format, $dynamicRef, unevaluatedProperties, a typo...) cannot be checked,
// so validateJsonSchema throws a JsonSchemaError naming it and the check becomes an error, never a pass.
// Annotation keywords (title, description, examples, default, $comment, $schema, deprecated, readOnly,
// writeOnly, and $id at the top level) assert nothing, so they are ignored.

import type { JsonSchema } from "../types.ts";

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** A schema markscheme cannot check, or a value it cannot check against a schema. The check is an error, never a pass. */
export class JsonSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JsonSchemaError";
  }
}

/** Longest `pattern` (and `patternProperties` key) accepted, in characters. */
export const MAX_PATTERN_LENGTH = 1000;
/** Longest text a pattern is run on, in UTF-16 code units. Longer text cannot be checked, so the check is an error. */
export const MAX_PATTERN_TEXT = 10_000;
/** Deepest nesting of schemas applied to one value (through properties, items, $ref and so on). */
export const MAX_SCHEMA_DEPTH = 256;

type Schema = boolean | Record<string, unknown>;

// --- keywords -----------------------------------------------------------------

/** How a keyword's value holds subschemas, if it does. */
type Holds = "schema" | "list" | "map" | "none";

interface KeywordRule {
  holds: Holds;
  /** Problem with the keyword's own value, or null. Subschemas are checked by the walk, not here. */
  check: (value: unknown) => string | null;
}

const TYPE_NAMES = ["null", "boolean", "object", "array", "number", "string", "integer"];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const anything = (): null => null;
const count = (v: unknown): string | null => (isCount(v) ? null : "must be a whole number of 0 or more");
const finite = (v: unknown): string | null => (isFiniteNumber(v) ? null : "must be a number");
const exclusive = (v: unknown): string | null =>
  isFiniteNumber(v) ? null : typeof v === "boolean" ? "must be a number (the draft-04 true/false form is not supported)" : "must be a number";
const schemaValue = (): null => null;
const nonEmptyList = (v: unknown): string | null => (Array.isArray(v) && v.length > 0 ? null : "must be a non-empty list of schemas");
const schemaMap = (v: unknown): string | null => (isRecord(v) ? null : "must be an object of schemas");
const stringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

function typeValue(v: unknown): string | null {
  const names = Array.isArray(v) ? v : [v];
  if (names.length === 0) return "must name at least one type";
  const bad = names.find((t) => typeof t !== "string" || !TYPE_NAMES.includes(t));
  return bad === undefined ? null : `has unknown type ${JSON.stringify(bad)} (use ${TYPE_NAMES.join(", ")})`;
}

function refValue(v: unknown): string | null {
  if (typeof v !== "string") return "must be a string";
  if (v !== "#" && !v.startsWith("#/")) return `${JSON.stringify(v)} is not supported: only references inside this schema, such as "#/$defs/name", are`;
  return null;
}

const KEYWORD_RULES: Record<string, KeywordRule> = {
  type: { holds: "none", check: typeValue },
  enum: { holds: "none", check: (v) => (Array.isArray(v) ? null : "must be a list") },
  const: { holds: "none", check: anything },
  multipleOf: { holds: "none", check: (v) => (isFiniteNumber(v) && v > 0 ? null : "must be a number greater than 0") },
  minimum: { holds: "none", check: finite },
  maximum: { holds: "none", check: finite },
  exclusiveMinimum: { holds: "none", check: exclusive },
  exclusiveMaximum: { holds: "none", check: exclusive },
  minLength: { holds: "none", check: count },
  maxLength: { holds: "none", check: count },
  pattern: { holds: "none", check: (v) => (typeof v === "string" ? patternProblem(v) : "must be a string") },
  items: { holds: "schema", check: (v) => (Array.isArray(v) ? "as a list is the older tuple form: use prefixItems for that" : null) },
  prefixItems: { holds: "list", check: nonEmptyList },
  contains: { holds: "schema", check: schemaValue },
  minContains: { holds: "none", check: count },
  maxContains: { holds: "none", check: count },
  minItems: { holds: "none", check: count },
  maxItems: { holds: "none", check: count },
  uniqueItems: { holds: "none", check: (v) => (typeof v === "boolean" ? null : "must be true or false") },
  properties: { holds: "map", check: schemaMap },
  required: { holds: "none", check: (v) => (stringList(v) ? null : "must be a list of property names") },
  additionalProperties: { holds: "schema", check: schemaValue },
  patternProperties: {
    holds: "map",
    check: (v) => schemaMap(v) ?? Object.keys(v as object).map((p) => patternProblem(p)).find((p) => p !== null) ?? null,
  },
  propertyNames: { holds: "schema", check: schemaValue },
  minProperties: { holds: "none", check: count },
  maxProperties: { holds: "none", check: count },
  dependentRequired: {
    holds: "none",
    check: (v) => (isRecord(v) && Object.values(v).every(stringList) ? null : "must be an object of property name lists"),
  },
  dependentSchemas: { holds: "map", check: schemaMap },
  allOf: { holds: "list", check: nonEmptyList },
  anyOf: { holds: "list", check: nonEmptyList },
  oneOf: { holds: "list", check: nonEmptyList },
  not: { holds: "schema", check: schemaValue },
  if: { holds: "schema", check: schemaValue },
  then: { holds: "schema", check: schemaValue },
  else: { holds: "schema", check: schemaValue },
  $ref: { holds: "none", check: refValue },
  $defs: { holds: "map", check: schemaMap },
  definitions: { holds: "map", check: schemaMap },
};

/** Keywords that only describe a schema. They assert nothing, so they are ignored. `$id` is allowed at the top level only. */
const ANNOTATIONS = new Set(["title", "description", "examples", "default", "$comment", "$schema", "$id", "deprecated", "readOnly", "writeOnly"]);

/** Every keyword the validator checks, in the order the README lists them. */
export const JSON_SCHEMA_KEYWORDS: readonly string[] = Object.keys(KEYWORD_RULES);

/** Why a known keyword is not checked, and what to use instead where there is something. */
const NOT_SUPPORTED: Record<string, string> = {
  format: "it would need a checker for each format; use pattern instead",
  $anchor: "use a reference such as \"#/$defs/name\" instead",
  $dynamicRef: "dynamic references are not supported",
  $dynamicAnchor: "dynamic references are not supported",
  $recursiveRef: "recursive references (draft 2019-09) are not supported",
  $recursiveAnchor: "recursive references (draft 2019-09) are not supported",
  $vocabulary: "it belongs in a meta-schema",
  unevaluatedProperties: "use additionalProperties instead",
  unevaluatedItems: "use items with prefixItems instead",
  additionalItems: "it is the older tuple form: use items with prefixItems instead",
  dependencies: "it is the draft-07 form: use dependentRequired or dependentSchemas instead",
  contentEncoding: "markscheme does not decode content",
  contentMediaType: "markscheme does not decode content",
  contentSchema: "markscheme does not decode content",
};

// --- patterns -------------------------------------------------------------------

/**
 * Patterns run on JavaScript's backtracking regex engine, which has no time limit. Two guards keep a check from
 * running for minutes on hostile text. A pattern that repeats a group which itself repeats without limit (such as
 * `(a+)+` or `(\w+\s?)*`), the usual cause of exponential matching, is refused. And text over MAX_PATTERN_TEXT
 * is never matched: the check is an error instead. Other slow patterns are possible, so keep patterns simple.
 */
function patternProblem(source: string): string | null {
  if (source.length > MAX_PATTERN_LENGTH) return `has a pattern of ${source.length} characters, over the limit of ${MAX_PATTERN_LENGTH}`;
  try {
    new RegExp(source, "u");
  } catch (err) {
    return `has ${JSON.stringify(source)}, which is not a valid regular expression (${(err as Error).message})`;
  }
  if (hasNestedUnboundedRepeat(source)) {
    return `has ${JSON.stringify(source)}, which repeats a group that itself repeats without limit and so can take exponential time to match; rewrite it without the nested repeat`;
  }
  return null;
}

/** Index just past the first `ch` at or after `from`, or the end of `src` if there is none. */
function indexAfter(src: string, ch: string, from: number): number {
  const at = src.indexOf(ch, from);
  return at < 0 ? src.length : at + 1;
}

/** End index of an escape sequence starting at `i` (a backslash), for a pattern that is valid with the `u` flag. */
function escapeEnd(src: string, i: number): number {
  const next = src[i + 1];
  if ((next === "u" || next === "p" || next === "P") && src[i + 2] === "{") return indexAfter(src, "}", i);
  if (next === "k" && src[i + 2] === "<") return indexAfter(src, ">", i);
  return i + 2;
}

/** End index of a character class starting at `i` (an opening bracket). */
function classEnd(src: string, i: number): number {
  let j = i + 1;
  while (j < src.length && src[j] !== "]") j = src[j] === "\\" ? escapeEnd(src, j) : j + 1;
  return j + 1;
}

/** Index just past a group's opening, skipping `?:`, `?=`, `?!`, `?<=`, `?<!` and `?<name>`. */
function groupBodyStart(src: string, i: number): number {
  if (src[i + 1] !== "?") return i + 1;
  const kind = src[i + 2];
  if (kind === ":" || kind === "=" || kind === "!") return i + 3;
  if (kind === "<") return src[i + 3] === "=" || src[i + 3] === "!" ? i + 4 : indexAfter(src, ">", i);
  return indexAfter(src, ":", i);
}

/** The quantifier starting at `i`, if any: its end index and whether it has no upper limit. */
function quantifierAt(src: string, i: number): { end: number; unbounded: boolean } | null {
  const c = src[i];
  let end: number;
  let unbounded: boolean;
  if (c === "*" || c === "+") {
    end = i + 1;
    unbounded = true;
  } else if (c === "?") {
    end = i + 1;
    unbounded = false;
  } else if (c === "{") {
    const m = /^\{\d+(,(\d*))?\}/.exec(src.slice(i));
    if (m === null) return null;
    end = i + m[0].length;
    unbounded = m[1] !== undefined && m[2] === "";
  } else {
    return null;
  }
  return { end: src[end] === "?" ? end + 1 : end, unbounded };
}

/** True when an unbounded quantifier applies to a group that holds an unbounded quantifier. */
function hasNestedUnboundedRepeat(src: string): boolean {
  const holdsUnbounded: boolean[] = [false];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "(") {
      holdsUnbounded.push(false);
      i = groupBodyStart(src, i);
      continue;
    }
    if (c === "|" || c === "^" || c === "$") {
      i += 1;
      continue;
    }
    let inner = false;
    if (c === ")") {
      inner = holdsUnbounded.pop() ?? false;
      i += 1;
    } else {
      i = c === "\\" ? escapeEnd(src, i) : c === "[" ? classEnd(src, i) : i + 1;
    }
    const q = quantifierAt(src, i);
    if (q !== null) i = q.end;
    if (q?.unbounded && inner) return true;
    const top = holdsUnbounded.length - 1;
    holdsUnbounded[top] = (holdsUnbounded[top] ?? false) || inner || (q?.unbounded ?? false);
  }
  return false;
}

// --- compiling a schema ---------------------------------------------------------------

interface Compiled {
  /** Every schema in the document by its JSON pointer ("#", "#/properties/a" and so on), for $ref. */
  byPointer: Map<string, Schema>;
  patterns: Map<string, RegExp>;
  problems: string[];
}

const escapeToken = (key: string): string => key.replaceAll("~", "~0").replaceAll("/", "~1");

function compile(root: unknown): Compiled {
  const compiled: Compiled = { byPointer: new Map(), patterns: new Map(), problems: [] };
  const refs: Array<{ ref: string; at: string }> = [];
  walk(root, "#", compiled, refs);
  for (const { ref, at } of refs) {
    if (!compiled.byPointer.has(refTarget(ref))) compiled.problems.push(`$ref ${JSON.stringify(ref)} at ${at} points to no schema in this document`);
  }
  return compiled;
}

/** The pointer a local $ref names, with percent-encoding decoded. Undecodable refs name nothing. */
function refTarget(ref: string): string {
  try {
    return decodeURIComponent(ref);
  } catch {
    return "";
  }
}

function walk(schema: unknown, at: string, compiled: Compiled, refs: Array<{ ref: string; at: string }>): void {
  if (typeof schema === "boolean") {
    compiled.byPointer.set(at, schema);
    return;
  }
  if (!isRecord(schema)) {
    compiled.problems.push(`the schema at ${at} must be an object or true/false`);
    return;
  }
  compiled.byPointer.set(at, schema);
  for (const [keyword, value] of Object.entries(schema)) {
    const problem = keywordProblem(keyword, value, at);
    if (problem !== null) {
      compiled.problems.push(problem);
      continue;
    }
    if (keyword === "$ref") refs.push({ ref: value as string, at });
    if (keyword === "pattern") compiled.patterns.set(value as string, new RegExp(value as string, "u"));
    if (keyword === "patternProperties") for (const p of Object.keys(value as object)) compiled.patterns.set(p, new RegExp(p, "u"));
    walkSubschemas(KEYWORD_RULES[keyword]?.holds ?? "none", value, `${at}/${escapeToken(keyword)}`, compiled, refs);
  }
}

function keywordProblem(keyword: string, value: unknown, at: string): string | null {
  const named = `JSON schema keyword "${keyword}" at ${at}`;
  if (keyword === "$id" && at !== "#") return `${named} is not supported: it would change what $ref points to (use $id at the top level only)`;
  if (ANNOTATIONS.has(keyword)) return null;
  const why = Object.hasOwn(NOT_SUPPORTED, keyword) ? NOT_SUPPORTED[keyword] : undefined;
  if (why !== undefined) return `${named} is not supported: ${why}`;
  const rule = Object.hasOwn(KEYWORD_RULES, keyword) ? KEYWORD_RULES[keyword] : undefined;
  if (rule === undefined) return `${named} is not supported (supported: ${JSON_SCHEMA_KEYWORDS.join(", ")})`;
  const bad = rule.check(value);
  return bad === null ? null : `${named} ${bad}`;
}

function walkSubschemas(holds: Holds, value: unknown, at: string, compiled: Compiled, refs: Array<{ ref: string; at: string }>): void {
  if (holds === "schema") walk(value, at, compiled, refs);
  if (holds === "list") (value as unknown[]).forEach((s, i) => walk(s, `${at}/${i}`, compiled, refs));
  if (holds === "map") for (const [k, s] of Object.entries(value as Record<string, unknown>)) walk(s, `${at}/${escapeToken(k)}`, compiled, refs);
}

/** Problems that stop markscheme checking values against `schema`. Empty means it can check it. */
export function jsonSchemaProblems(schema: unknown): string[] {
  return compile(schema).problems;
}

// --- validating a value ---------------------------------------------------------------

interface Scope {
  compiled: Compiled;
  depth: number;
  /** The $ref targets being applied, each with its value, to catch a reference that loops without reading any value. */
  refsInUse: Array<{ target: Schema; value: unknown }>;
}

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function matchesType(v: unknown, t: string): boolean {
  const actual = typeOf(v);
  return actual === t || (t === "number" && actual === "integer");
}

/** A key for deep equality of JSON values: equal values, whatever their key order, give the same key. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isRecord(v)) {
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  }
  if (typeof v === "number") return Object.is(v, -0) ? "0" : String(v);
  if (typeof v === "string") return JSON.stringify(v);
  return v === null || typeof v === "boolean" ? String(v) : `<${typeof v}>`;
}

/**
 * Validates `value` against a JSON schema (draft 2020-12; the supported keywords are in JSON_SCHEMA_KEYWORDS).
 * Returns a list of problems; empty means valid. Throws JsonSchemaError when the schema uses a keyword that is not
 * supported or is malformed, or when the value cannot be checked (text too long for a pattern, nesting too deep,
 * or a $ref that loops back to itself), so a check never passes on a part it did not run.
 */
export function validateJsonSchema(value: unknown, schema: JsonSchema, path = "$"): string[] {
  const compiled = compile(schema);
  if (compiled.problems.length > 0) {
    const more = compiled.problems.length > 1 ? ` (and ${compiled.problems.length - 1} more)` : "";
    throw new JsonSchemaError(`${compiled.problems[0] as string}${more}`);
  }
  return check(value, schema, path, { compiled, depth: 0, refsInUse: [] });
}

function check(value: unknown, schema: Schema, path: string, scope: Scope): string[] {
  if (schema === true) return [];
  if (schema === false) return [`${path}: no value is allowed here`];
  if (scope.depth >= MAX_SCHEMA_DEPTH) throw new JsonSchemaError(`${path}: schemas are nested more than ${MAX_SCHEMA_DEPTH} levels deep here, so the value cannot be checked`);
  const inner: Scope = { ...scope, depth: scope.depth + 1 };
  // A value of the wrong type is invalid whatever the other keywords say, so its other problems are not listed.
  const typeErrors = checkType(value, schema, path);
  if (typeErrors.length > 0) return typeErrors;
  return [
    ...checkEnumAndConst(value, schema, path),
    ...(typeof value === "string" ? checkString(value, schema, path, inner) : []),
    ...(typeof value === "number" ? checkNumber(value, schema, path) : []),
    ...(Array.isArray(value) ? checkArray(value, schema, path, inner) : []),
    ...(isRecord(value) ? checkObject(value, schema, path, inner) : []),
    ...checkRef(value, schema, path, inner),
    ...checkCombinators(value, schema, path, inner),
    ...checkConditional(value, schema, path, inner),
  ];
}

const isValid = (value: unknown, schema: unknown, path: string, scope: Scope): boolean => check(value, schema as Schema, path, scope).length === 0;

function checkType(value: unknown, s: Record<string, unknown>, path: string): string[] {
  if (s.type === undefined) return [];
  const types = (Array.isArray(s.type) ? s.type : [s.type]) as string[];
  return types.some((t) => matchesType(value, t)) ? [] : [`${path}: expected ${types.join(" or ")}, got ${typeOf(value)}`];
}

function checkEnumAndConst(value: unknown, s: Record<string, unknown>, path: string): string[] {
  const errors: string[] = [];
  if (Array.isArray(s.enum) && !s.enum.some((e) => deepEqual(e, value))) errors.push(`${path}: must be one of ${JSON.stringify(s.enum)}`);
  if (Object.hasOwn(s, "const") && !deepEqual(s.const, value)) errors.push(`${path}: must equal ${JSON.stringify(s.const)}`);
  return errors;
}

function matchesPattern(text: string, source: string, path: string, scope: Scope): boolean {
  if (text.length > MAX_PATTERN_TEXT) {
    throw new JsonSchemaError(`${path}: text of ${text.length} characters is over the ${MAX_PATTERN_TEXT} that a pattern is run on, so it cannot be checked`);
  }
  return (scope.compiled.patterns.get(source) as RegExp).test(text);
}

function checkString(value: string, s: Record<string, unknown>, path: string, scope: Scope): string[] {
  const errors: string[] = [];
  // JSON Schema counts code points, so an emoji outside the Basic Multilingual Plane is one character.
  const len = s.minLength !== undefined || s.maxLength !== undefined ? [...value].length : 0;
  if (typeof s.minLength === "number" && len < s.minLength) errors.push(`${path}: shorter than ${s.minLength} characters`);
  if (typeof s.maxLength === "number" && len > s.maxLength) errors.push(`${path}: longer than ${s.maxLength} characters`);
  if (typeof s.pattern === "string" && !matchesPattern(value, s.pattern, path, scope)) errors.push(`${path}: does not match pattern ${JSON.stringify(s.pattern)}`);
  return errors;
}

/** A finite number as written in decimal (its shortest form): digits times a power of ten, sign dropped. */
function decimalParts(x: number): { digits: bigint; exponent: number } {
  const m = /^-?(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(String(x)) as RegExpExecArray;
  const fraction = m[2] ?? "";
  return { digits: BigInt(`${m[1] as string}${fraction}`), exponent: Number(m[3] ?? 0) - fraction.length };
}

/**
 * True when `value` is a whole multiple of `divisor`, worked out exactly on the decimal numbers as written, so
 * 0.0075 is a multiple of 0.0001 and 8.75000000000001 is not a multiple of 0.25 (no floating-point rounding).
 */
function isMultipleOf(value: number, divisor: number): boolean {
  const v = decimalParts(value);
  const d = decimalParts(divisor);
  const common = Math.min(v.exponent, d.exponent);
  const scaledValue = v.digits * 10n ** BigInt(v.exponent - common);
  const scaledDivisor = d.digits * 10n ** BigInt(d.exponent - common);
  return scaledValue % scaledDivisor === 0n;
}

function checkNumber(value: number, s: Record<string, unknown>, path: string): string[] {
  const errors: string[] = [];
  if (typeof s.minimum === "number" && value < s.minimum) errors.push(`${path}: less than minimum ${s.minimum}`);
  if (typeof s.maximum === "number" && value > s.maximum) errors.push(`${path}: more than maximum ${s.maximum}`);
  if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum) errors.push(`${path}: must be more than ${s.exclusiveMinimum}`);
  if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum) errors.push(`${path}: must be less than ${s.exclusiveMaximum}`);
  if (typeof s.multipleOf === "number" && !isMultipleOf(value, s.multipleOf)) errors.push(`${path}: not a multiple of ${s.multipleOf}`);
  return errors;
}

function checkArray(value: unknown[], s: Record<string, unknown>, path: string, scope: Scope): string[] {
  const errors: string[] = [];
  if (typeof s.minItems === "number" && value.length < s.minItems) errors.push(`${path}: fewer than ${s.minItems} items`);
  if (typeof s.maxItems === "number" && value.length > s.maxItems) errors.push(`${path}: more than ${s.maxItems} items`);
  if (s.uniqueItems === true) errors.push(...checkUnique(value, path));
  const prefix = Array.isArray(s.prefixItems) ? s.prefixItems : [];
  value.forEach((item, i) => {
    const sub = i < prefix.length ? prefix[i] : s.items;
    if (sub !== undefined) errors.push(...check(item, sub as Schema, `${path}[${i}]`, scope));
  });
  if (s.contains !== undefined) errors.push(...checkContains(value, s, path, scope));
  return errors;
}

function checkUnique(value: unknown[], path: string): string[] {
  const seen = new Map<string, number>();
  for (const [i, item] of value.entries()) {
    const key = canonical(item);
    const first = seen.get(key);
    if (first !== undefined) return [`${path}: items [${first}] and [${i}] are equal, but items must be unique`];
    seen.set(key, i);
  }
  return [];
}

function checkContains(value: unknown[], s: Record<string, unknown>, path: string, scope: Scope): string[] {
  const matched = value.filter((item, i) => isValid(item, s.contains, `${path}[${i}]`, scope)).length;
  const min = typeof s.minContains === "number" ? s.minContains : 1;
  if (matched < min) return [min === 1 ? `${path}: no item matches the "contains" schema` : `${path}: ${matched} items match the "contains" schema, fewer than ${min}`];
  if (typeof s.maxContains === "number" && matched > s.maxContains) return [`${path}: ${matched} items match the "contains" schema, more than ${s.maxContains}`];
  return [];
}

function checkObject(obj: Record<string, unknown>, s: Record<string, unknown>, path: string, scope: Scope): string[] {
  const errors: string[] = [];
  const keys = Object.keys(obj);
  if (Array.isArray(s.required)) {
    for (const key of s.required as string[]) if (!Object.hasOwn(obj, key)) errors.push(`${path}: missing required property "${key}"`);
  }
  if (typeof s.minProperties === "number" && keys.length < s.minProperties) errors.push(`${path}: fewer than ${s.minProperties} properties`);
  if (typeof s.maxProperties === "number" && keys.length > s.maxProperties) errors.push(`${path}: more than ${s.maxProperties} properties`);
  for (const key of keys) errors.push(...checkProperty(key, obj[key], s, path, scope));
  errors.push(...checkDependencies(obj, s, path, scope));
  return errors;
}

/** properties, patternProperties, additionalProperties and propertyNames for one property. */
function checkProperty(key: string, v: unknown, s: Record<string, unknown>, path: string, scope: Scope): string[] {
  const errors: string[] = [];
  const childPath = `${path}.${key}`;
  if (s.propertyNames !== undefined) errors.push(...check(key, s.propertyNames as Schema, `${path} (property name ${JSON.stringify(key)})`, scope));
  const props = isRecord(s.properties) ? s.properties : {};
  const named = Object.hasOwn(props, key);
  if (named) errors.push(...check(v, props[key] as Schema, childPath, scope));
  const patterns = isRecord(s.patternProperties) ? Object.entries(s.patternProperties) : [];
  const matching = patterns.filter(([p]) => matchesPattern(key, p, `${path} (property name ${JSON.stringify(key)})`, scope));
  for (const [, sub] of matching) errors.push(...check(v, sub as Schema, childPath, scope));
  if (named || matching.length > 0 || s.additionalProperties === undefined) return errors;
  if (s.additionalProperties === false) return [...errors, `${childPath}: property is not allowed`];
  return [...errors, ...check(v, s.additionalProperties as Schema, childPath, scope)];
}

function checkDependencies(obj: Record<string, unknown>, s: Record<string, unknown>, path: string, scope: Scope): string[] {
  const errors: string[] = [];
  if (isRecord(s.dependentRequired)) {
    for (const [key, needs] of Object.entries(s.dependentRequired)) {
      if (!Object.hasOwn(obj, key)) continue;
      for (const need of needs as string[]) if (!Object.hasOwn(obj, need)) errors.push(`${path}: property "${key}" needs property "${need}"`);
    }
  }
  if (isRecord(s.dependentSchemas)) {
    for (const [key, sub] of Object.entries(s.dependentSchemas)) if (Object.hasOwn(obj, key)) errors.push(...check(obj, sub as Schema, path, scope));
  }
  return errors;
}

function checkRef(value: unknown, s: Record<string, unknown>, path: string, scope: Scope): string[] {
  if (typeof s.$ref !== "string") return [];
  const target = scope.compiled.byPointer.get(refTarget(s.$ref)) as Schema;
  if (scope.refsInUse.some((r) => r.target === target && r.value === value)) {
    throw new JsonSchemaError(`${path}: $ref ${JSON.stringify(s.$ref)} loops back to itself without reading any more of the value, so it cannot be checked`);
  }
  return check(value, target, path, { ...scope, refsInUse: [...scope.refsInUse, { target, value }] });
}

function checkCombinators(value: unknown, s: Record<string, unknown>, path: string, scope: Scope): string[] {
  const errors: string[] = [];
  if (Array.isArray(s.allOf)) for (const sub of s.allOf) errors.push(...check(value, sub as Schema, path, scope));
  if (Array.isArray(s.anyOf) && !s.anyOf.some((sub) => isValid(value, sub, path, scope))) {
    errors.push(`${path}: matches none of the ${s.anyOf.length} "anyOf" schemas`);
  }
  if (Array.isArray(s.oneOf)) {
    const matched = s.oneOf.flatMap((sub, i) => (isValid(value, sub, path, scope) ? [i] : []));
    if (matched.length === 0) errors.push(`${path}: matches none of the ${s.oneOf.length} "oneOf" schemas`);
    if (matched.length > 1) errors.push(`${path}: matches ${matched.length} of the "oneOf" schemas (${matched.join(", ")}), not exactly one`);
  }
  if (s.not !== undefined && isValid(value, s.not, path, scope)) errors.push(`${path}: matches the "not" schema, so it is not allowed`);
  return errors;
}

function checkConditional(value: unknown, s: Record<string, unknown>, path: string, scope: Scope): string[] {
  if (s.if === undefined) return [];
  const branch = isValid(value, s.if, path, scope) ? s.then : s.else;
  return branch === undefined ? [] : check(value, branch as Schema, path, scope);
}
