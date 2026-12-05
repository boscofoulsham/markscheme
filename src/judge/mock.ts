// Fixture-driven judge for tests and deterministic demos. Makes no network calls.
//
// Fixture format (JSON):
// {
//   "byHash":      { "<sha256 of input, hex>": { ...output } },
//   "bySubstring": { "text the input contains": { ...output } },
//   "default":     { ...output }
// }
// Lookup order: byHash, then bySubstring (first match in file order), then default. An output object
// of the form { "$error": "reason" } yields status "error". With no fixture and no default, the mock
// answers with a placeholder built from the schema (first enum value, empty strings and so on).

import { readFileSync } from "node:fs";
import type { Judge, JudgeRequest, JudgeResponse, JsonSchema } from "../types.ts";
import { sha256 } from "./cache.ts";
import { validateAgainstSchema } from "./prompt.ts";

export interface MockFixture {
  byHash?: Record<string, unknown>;
  bySubstring?: Record<string, unknown>;
  default?: unknown;
}

export function loadMockFixture(path: string): MockFixture {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(`mock judge: cannot read fixture file "${path}"`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`mock judge: fixture file "${path}" is not valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`mock judge: fixture file "${path}" must contain a JSON object`);
  }
  return parsed as MockFixture;
}

/** A deterministic value that satisfies the simple parts of a schema. */
export function placeholderFromSchema(schema: JsonSchema): unknown {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if ("const" in schema) return schema.const;
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "object": {
      const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
      return Object.fromEntries(Object.entries(props).map(([k, v]) => [k, placeholderFromSchema(v)]));
    }
    case "array": return [];
    case "string": return "";
    case "number":
    case "integer": return 0;
    case "boolean": return false;
    default: return null;
  }
}

function lookup(fixture: MockFixture, input: string): { found: boolean; output?: unknown } {
  const hash = sha256(input);
  if (fixture.byHash && Object.hasOwn(fixture.byHash, hash)) return { found: true, output: fixture.byHash[hash] };
  for (const [needle, output] of Object.entries(fixture.bySubstring ?? {})) {
    if (needle && input.includes(needle)) return { found: true, output };
  }
  if ("default" in fixture) return { found: true, output: fixture.default };
  return { found: false };
}

export function createMockJudge(fixture: MockFixture = {}, id = "mock"): Judge {
  const model = "mock";
  return {
    id,
    available: () => true,
    async judge<T>(req: JudgeRequest): Promise<JudgeResponse<T>> {
      const hit = lookup(fixture, req.input);
      const output = hit.found ? hit.output : placeholderFromSchema(req.schema);
      if (output && typeof output === "object" && "$error" in output) {
        return { status: "error", reason: `mock: ${String((output as { $error: unknown }).$error)}`, model };
      }
      const valid = validateAgainstSchema(output, req.schema);
      if (!valid.ok) return { status: "error", reason: `mock: ${valid.reason}`, model };
      return { status: "ok", output: structuredClone(output) as T, model, cached: false };
    },
  };
}
