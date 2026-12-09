// JSON value helpers shared by assertions: deep equality and a small JSON schema validator.
// Kept apart from src/assertions.ts so trajectory checks can use them without an import cycle.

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

/**
 * Validates `value` against a JSON schema subset: type, properties, required, items, enum, const,
 * additionalProperties (false or a schema), minLength/maxLength, minimum/maximum, minItems/maxItems.
 * Unknown keywords are ignored. Returns a list of problems; empty means valid.
 */
export function validateJsonSchema(value: unknown, schema: JsonSchema, path = "$"): string[] {
  const errors: string[] = [];
  const s = schema as Record<string, unknown>;

  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
    if (!types.some((t) => matchesType(value, t))) {
      errors.push(`${path}: expected ${types.join(" or ")}, got ${typeOf(value)}`);
      return errors;
    }
  }
  if (Array.isArray(s.enum) && !s.enum.some((e) => deepEqual(e, value))) {
    errors.push(`${path}: must be one of ${JSON.stringify(s.enum)}`);
  }
  if ("const" in s && !deepEqual(s.const, value)) errors.push(`${path}: must equal ${JSON.stringify(s.const)}`);

  if (typeof value === "string") {
    const len = [...value].length;
    if (typeof s.minLength === "number" && len < s.minLength) errors.push(`${path}: shorter than ${s.minLength} characters`);
    if (typeof s.maxLength === "number" && len > s.maxLength) errors.push(`${path}: longer than ${s.maxLength} characters`);
  }
  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) errors.push(`${path}: less than minimum ${s.minimum}`);
    if (typeof s.maximum === "number" && value > s.maximum) errors.push(`${path}: more than maximum ${s.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) errors.push(`${path}: fewer than ${s.minItems} items`);
    if (typeof s.maxItems === "number" && value.length > s.maxItems) errors.push(`${path}: more than ${s.maxItems} items`);
    if (s.items && typeof s.items === "object" && !Array.isArray(s.items)) {
      value.forEach((item, i) => errors.push(...validateJsonSchema(item, s.items as JsonSchema, `${path}[${i}]`)));
    }
  }
  if (typeOf(value) === "object") {
    const obj = value as Record<string, unknown>;
    const props = (s.properties && typeof s.properties === "object" ? s.properties : {}) as Record<string, JsonSchema>;
    if (Array.isArray(s.required)) {
      for (const key of s.required as string[]) {
        if (!Object.hasOwn(obj, key)) errors.push(`${path}: missing required property "${key}"`);
      }
    }
    for (const [key, v] of Object.entries(obj)) {
      const childPath = `${path}.${key}`;
      if (Object.hasOwn(props, key)) errors.push(...validateJsonSchema(v, props[key] as JsonSchema, childPath));
      else if (s.additionalProperties === false) errors.push(`${childPath}: property is not allowed`);
      else if (s.additionalProperties && typeof s.additionalProperties === "object") {
        errors.push(...validateJsonSchema(v, s.additionalProperties as JsonSchema, childPath));
      }
    }
  }
  return errors;
}
