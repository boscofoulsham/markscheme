// Reading a checker's final answer against a JSON Schema, and reshaping a schema for CLIs that are stricter about
// what they accept. The answer is untrusted text: it is parsed, never evaluated.
//
// Limits: the validator covers type, enum, const, required, properties, additionalProperties, items, anyOf and
// oneOf. Other keywords (lengths, patterns, ranges) are not checked here.

export type Schema = Record<string, unknown>;

export type Parsed = { ok: true; value: unknown } | { ok: false; reason: string };

const MAX_DEPTH = 40;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesType(value: unknown, type: string): boolean {
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isObject(value);
  if (type === "integer") return Number.isInteger(value);
  return typeof value === type;
}

function properties(schema: Schema): Record<string, Schema> {
  return isObject(schema.properties) ? (schema.properties as Record<string, Schema>) : {};
}

function branches(schema: Schema): Schema[] | undefined {
  const list = schema.anyOf ?? schema.oneOf;
  return Array.isArray(list) ? list.filter(isObject) : undefined;
}

/** The first thing wrong with the value, or undefined. */
function problem(value: unknown, schema: Schema, at: string, depth: number): string | undefined {
  if (depth > MAX_DEPTH) return `${at} is nested too deeply`;
  const any = branches(schema);
  if (any && !any.some((branch) => problem(value, branch, at, depth + 1) === undefined)) return `${at} matches none of the allowed shapes`;
  const types = typeof schema.type === "string" ? [schema.type] : Array.isArray(schema.type) ? (schema.type as string[]) : [];
  if (types.length > 0 && !types.some((type) => matchesType(value, type))) return `${at} is not of type ${types.join(" or ")}`;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return `${at} has a value outside the allowed set`;
  if (schema.const !== undefined && value !== schema.const) return `${at} is not the required constant`;
  if (Array.isArray(value)) {
    if (!isObject(schema.items)) return undefined;
    for (const [i, item] of value.entries()) {
      const found = problem(item, schema.items, `${at}[${i}]`, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (!isObject(value)) return undefined;
  const props = properties(schema);
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const missing = required.find((key) => !Object.hasOwn(value, key));
  if (missing !== undefined) return `${at} is missing "${missing}"`;
  for (const [key, item] of Object.entries(value)) {
    const sub = Object.hasOwn(props, key) ? props[key] : isObject(schema.additionalProperties) ? schema.additionalProperties : undefined;
    if (!sub) {
      if (schema.additionalProperties === false) return `${at} has an unexpected key "${key.slice(0, 60)}"`;
      continue;
    }
    const found = problem(item, sub, `${at}.${key.slice(0, 60)}`, depth + 1);
    if (found) return found;
  }
  return undefined;
}

export function validate(value: unknown, schema: Schema): Parsed {
  const found = problem(value, schema, "answer", 0);
  return found ? { ok: false, reason: found } : { ok: true, value };
}

/** Strict: the whole answer must be the JSON, apart from one code fence around it. */
export function parseAnswer(text: string, schema: Schema): Parsed {
  let body = text.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i.exec(body);
  if (fenced?.[1] !== undefined) body = fenced[1].trim();
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { ok: false, reason: "answer is not valid JSON" };
  }
  return validate(value, schema);
}

/** Added to the prompt for a CLI that has no schema flag. */
export function schemaInstruction(schema: Schema): string {
  return `\n\nReply with only one JSON object that matches this JSON Schema. No prose before or after it and no code fence.\n${JSON.stringify(schema)}\n`;
}

/** Keywords the strict structured output mode refuses or that change nothing. */
const DROPPED = new Set(["$schema", "$id", "default", "examples"]);
const UNSUPPORTED = ["allOf", "not", "patternProperties", "if", "$ref"];

function nullable(schema: Schema): Schema {
  if (typeof schema.type === "string") {
    return { ...schema, type: [schema.type, "null"], ...(Array.isArray(schema.enum) ? { enum: [...schema.enum, null] } : {}) };
  }
  return { anyOf: [schema, { type: "null" }] };
}

function strict(schema: Schema, depth: number): Schema | undefined {
  if (depth > MAX_DEPTH || UNSUPPORTED.some((key) => key in schema)) return undefined;
  const out: Schema = {};
  for (const [key, value] of Object.entries(schema)) if (!DROPPED.has(key)) out[key] = value;
  const any = branches(schema);
  if (any) {
    const converted = any.map((branch) => strict(branch, depth + 1));
    if (converted.some((branch) => branch === undefined)) return undefined;
    delete out.oneOf;
    out.anyOf = converted;
  }
  if (isObject(schema.items)) {
    const items = strict(schema.items, depth + 1);
    if (!items) return undefined;
    out.items = items;
  }
  const isObjectSchema = schema.type === "object" || (Array.isArray(schema.type) && schema.type.includes("object")) || "properties" in schema;
  if (!isObjectSchema) return out;
  // A map of arbitrary keys cannot be written in strict mode.
  if (!isObject(schema.properties) || isObject(schema.additionalProperties)) return undefined;
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const props: Record<string, Schema> = {};
  for (const [key, sub] of Object.entries(properties(schema))) {
    const converted = strict(sub, depth + 1);
    if (!converted) return undefined;
    props[key] = required.has(key) ? converted : nullable(converted);
  }
  return { ...out, properties: props, required: Object.keys(props), additionalProperties: false };
}

/**
 * The schema as OpenAI's strict mode wants it: every property required and no others, with the optional ones
 * allowing null. Undefined when it cannot be written that way; the caller then asks in the prompt instead.
 */
export function toStrictSchema(schema: Schema): Schema | undefined {
  return schema.type === "object" ? strict(schema, 0) : undefined;
}

/** Undoes toStrictSchema on an answer: a null for an optional property means it was left out. */
export function dropNulls(value: unknown, schema: Schema, depth = 0): unknown {
  if (depth > MAX_DEPTH) return value;
  const any = branches(schema);
  if (any) {
    for (const branch of any) {
      const cleaned = dropNulls(value, branch, depth + 1);
      if (validate(cleaned, branch).ok) return cleaned;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return isObject(schema.items) ? value.map((item) => dropNulls(item, schema.items as Schema, depth + 1)) : value;
  }
  if (!isObject(value)) return value;
  const props = properties(schema);
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const entries = Object.entries(value).flatMap(([key, item]): [string, unknown][] => {
    const sub = Object.hasOwn(props, key) ? props[key] : undefined;
    if (!sub) return [[key, item]];
    if (item === null && !required.has(key) && !validate(null, sub).ok) return [];
    return [[key, dropNulls(item, sub, depth + 1)]];
  });
  return Object.fromEntries(entries);
}
