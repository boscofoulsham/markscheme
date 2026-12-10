// The JSON schema validator behind `json-schema` and `tool-args`, keyword by keyword.
//
// Most cases are adapted by hand from the official JSON-Schema-Test-Suite
// (https://github.com/json-schema-org/JSON-Schema-Test-Suite, validation/tests/<keyword>.json, commit c03f61e,
// draft 2020-12 cases). Each group names its file. A root boolean schema is written as { allOf: [true] } or
// { allOf: [false] }, because a markscheme schema is always an object.
//
// A keyword the validator does not check must never pass silently: the schema is refused and the check is an
// error that names the keyword. Those cases are at the end.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateAssertion } from "../src/assertions.ts";
import {
  JSON_SCHEMA_KEYWORDS,
  JsonSchemaError,
  MAX_PATTERN_LENGTH,
  MAX_PATTERN_TEXT,
  MAX_SCHEMA_DEPTH,
  jsonSchemaProblems,
  validateJsonSchema,
} from "../src/assertions/json-schema.ts";
import { evaluateTrajectory, validateTrajectoryValue } from "../src/assertions/trajectory.ts";
import type { JsonSchema, Trace, TraceSpan } from "../src/types.ts";

interface SuiteGroup {
  file: string;
  description: string;
  schema: JsonSchema;
  tests: Array<[description: string, data: unknown, valid: boolean]>;
}

const SUITE: SuiteGroup[] = [
  // type.json
  {
    file: "type.json",
    description: "integer type matches integers",
    schema: { type: "integer" },
    tests: [
      ["an integer is an integer", 1, true],
      ["a float with zero fractional part is an integer", 1.0, true],
      ["a float is not an integer", 1.1, false],
      ["a string is still not an integer, even if it looks like one", "1", false],
      ["an object is not an integer", {}, false],
      ["a boolean is not an integer", true, false],
      ["null is not an integer", null, false],
    ],
  },
  {
    file: "type.json",
    description: "number type matches numbers",
    schema: { type: "number" },
    tests: [
      ["an integer is a number", 1, true],
      ["a float is a number", 1.1, true],
      ["a string is not a number", "1", false],
      ["an array is not a number", [], false],
    ],
  },
  {
    file: "type.json",
    description: "null type matches only the null object",
    schema: { type: "null" },
    tests: [
      ["null is null", null, true],
      ["zero is not null", 0, false],
      ["an empty string is not null", "", false],
      ["false is not null", false, false],
    ],
  },
  {
    file: "type.json",
    description: "multiple types can be specified in an array",
    schema: { type: ["integer", "string"] },
    tests: [
      ["an integer is valid", 1, true],
      ["a string is valid", "foo", true],
      ["a float is invalid", 1.1, false],
      ["null is invalid", null, false],
    ],
  },
  // enum.json
  {
    file: "enum.json",
    description: "heterogeneous enum validation",
    schema: { enum: [6, "foo", [], true, { foo: 12 }] },
    tests: [
      ["one of the enum is valid", [], true],
      ["something else is invalid", null, false],
      ["objects are deep compared", { foo: false }, false],
      ["valid object matches", { foo: 12 }, true],
      ["extra properties in object is invalid", { foo: 12, boo: 42 }, false],
    ],
  },
  {
    file: "enum.json",
    description: "enum with false does not match 0",
    schema: { enum: [false] },
    tests: [
      ["false is valid", false, true],
      ["integer zero is invalid", 0, false],
    ],
  },
  {
    file: "enum.json",
    description: "enum with [1] does not match [true]",
    schema: { enum: [[1]] },
    tests: [
      ["[true] is invalid", [true], false],
      ["[1] is valid", [1], true],
      ["[1.0] is valid", [1.0], true],
    ],
  },
  {
    file: "enum.json",
    description: "characters with the same visual representation, but different number of code points",
    schema: { enum: ["ä"] },
    tests: [
      ["character uses the same code point", "ä", true],
      ["character looks the same but uses combining marks", "ä", false],
    ],
  },
  // const.json
  {
    file: "const.json",
    description: "const with object",
    schema: { const: { foo: "bar", baz: "bax" } },
    tests: [
      ["same object is valid", { foo: "bar", baz: "bax" }, true],
      ["same object with different property order is valid", { baz: "bax", foo: "bar" }, true],
      ["another object is invalid", { foo: "bar" }, false],
      ["another type is invalid", [1, 2], false],
    ],
  },
  {
    file: "const.json",
    description: "const with 0 does not match other zero-like types",
    schema: { const: 0 },
    tests: [
      ["false is invalid", false, false],
      ["integer zero is valid", 0, true],
      ["empty object is invalid", {}, false],
      ["empty string is invalid", "", false],
    ],
  },
  {
    file: "const.json",
    description: "const with null",
    schema: { const: null },
    tests: [
      ["null is valid", null, true],
      ["not null is invalid", 0, false],
    ],
  },
  // minimum.json, maximum.json, exclusiveMinimum.json, exclusiveMaximum.json
  {
    file: "minimum.json",
    description: "minimum validation",
    schema: { minimum: 1.1 },
    tests: [
      ["above the minimum is valid", 2.6, true],
      ["boundary point is valid", 1.1, true],
      ["below the minimum is invalid", 0.6, false],
      ["ignores non-numbers", "x", true],
    ],
  },
  {
    file: "minimum.json",
    description: "minimum validation with signed integer",
    schema: { minimum: -2 },
    tests: [
      ["negative above the minimum is valid", -1, true],
      ["boundary point is valid", -2, true],
      ["boundary point with float is valid", -2.0, true],
      ["float below the minimum is invalid", -2.0001, false],
    ],
  },
  {
    file: "maximum.json",
    description: "maximum validation",
    schema: { maximum: 3.0 },
    tests: [
      ["below the maximum is valid", 2.6, true],
      ["boundary point is valid", 3.0, true],
      ["above the maximum is invalid", 3.5, false],
      ["ignores non-numbers", "x", true],
    ],
  },
  {
    file: "exclusiveMinimum.json",
    description: "exclusiveMinimum validation",
    schema: { exclusiveMinimum: 1.1 },
    tests: [
      ["above the exclusiveMinimum is valid", 1.2, true],
      ["boundary point is invalid", 1.1, false],
      ["below the exclusiveMinimum is invalid", 0.6, false],
      ["ignores non-numbers", "x", true],
    ],
  },
  {
    file: "exclusiveMaximum.json",
    description: "exclusiveMaximum validation",
    schema: { exclusiveMaximum: 3.0 },
    tests: [
      ["below the exclusiveMaximum is valid", 2.2, true],
      ["boundary point is invalid", 3.0, false],
      ["above the exclusiveMaximum is invalid", 3.5, false],
    ],
  },
  // multipleOf.json
  {
    file: "multipleOf.json",
    description: "by int",
    schema: { multipleOf: 2 },
    tests: [
      ["int by int", 10, true],
      ["int by int fail", 7, false],
      ["ignores non-numbers", "foo", true],
    ],
  },
  {
    file: "multipleOf.json",
    description: "by number",
    schema: { multipleOf: 1.5 },
    tests: [
      ["zero is multiple of anything", 0, true],
      ["4.5 is multiple of 1.5", 4.5, true],
      ["-4.5 is multiple of 1.5", -4.5, true],
      ["35 is not multiple of 1.5", 35, false],
    ],
  },
  {
    file: "multipleOf.json",
    description: "by small number",
    schema: { multipleOf: 0.0001 },
    tests: [
      ["0.0075 is multiple of 0.0001", 0.0075, true],
      ["0.00751 is not multiple of 0.0001", 0.00751, false],
    ],
  },
  {
    file: "multipleOf.json",
    description: "instance very close to a multiple",
    schema: { multipleOf: 0.25 },
    tests: [
      ["8.75 is multiple of 0.25", 8.75, true],
      ["8.75000000000001 is not multiple of 0.25", 8.75000000000001, false],
    ],
  },
  {
    file: "multipleOf.json",
    description: "float division = inf",
    schema: { type: "integer", multipleOf: 0.123456789 },
    tests: [["invalid, but naive implementations may raise an overflow error", 1e308, false]],
  },
  {
    file: "multipleOf.json",
    description: "small multiple of large integer",
    schema: { type: "integer", multipleOf: 1e-8 },
    tests: [["any integer is a multiple of 1e-8", 12391239123, true]],
  },
  {
    file: "multipleOf.json",
    description: "instance much smaller than the divisor",
    schema: { multipleOf: 1 },
    tests: [["1e-20 is not a multiple of 1", 1e-20, false]],
  },
  // minLength.json, maxLength.json
  {
    file: "minLength.json",
    description: "minLength validation",
    schema: { minLength: 2 },
    tests: [
      ["longer is valid", "foo", true],
      ["exact length is valid", "fo", true],
      ["too short is invalid", "f", false],
      ["ignores non-strings", 1, true],
      ["one grapheme is not long enough", "\u{1F4A9}", false],
    ],
  },
  {
    file: "maxLength.json",
    description: "maxLength validation",
    schema: { maxLength: 2 },
    tests: [
      ["shorter is valid", "f", true],
      ["exact length is valid", "fo", true],
      ["too long is invalid", "foo", false],
      ["two graphemes is long enough", "\u{1F4A9}\u{1F4A9}", true],
    ],
  },
  // pattern.json and optional/ecmascript-regex.json
  {
    file: "pattern.json",
    description: "pattern validation",
    schema: { pattern: "^a*$" },
    tests: [
      ["a matching pattern is valid", "aaa", true],
      ["a non-matching pattern is invalid", "abc", false],
      ["ignores booleans", true, true],
      ["ignores integers", 123, true],
      ["ignores null", null, true],
    ],
  },
  {
    file: "pattern.json",
    description: "pattern is not anchored",
    schema: { pattern: "a+" },
    tests: [["matches a substring", "xxaayy", true]],
  },
  {
    file: "pattern.json",
    description: "pattern with Unicode property escape",
    schema: { type: "string", pattern: "^\\p{Letter}+$" },
    tests: [
      ["a valid case with a Unicode letter", "π", true],
      ["another valid case with multiple Unicode letters", "πλ", true],
      ["an invalid case where the string contains digits", "123", false],
    ],
  },
  {
    file: "optional/ecmascript-regex.json",
    description: "\\d in pattern matches [0-9], not Unicode digits",
    schema: { pattern: "^\\d+$" },
    tests: [
      ["ascii digits", "42", true],
      ["ascii non-digits", "-%#", false],
      ["non-ascii digits (BENGALI DIGIT FOUR, BENGALI DIGIT TWO)", "৪২", false],
    ],
  },
  // items.json and prefixItems.json
  {
    file: "items.json",
    description: "a schema given for items",
    schema: { items: { type: "integer" } },
    tests: [
      ["valid items", [1, 2, 3], true],
      ["wrong type of items", [1, "x"], false],
      ["ignores non-arrays", { foo: "bar" }, true],
      ["JavaScript pseudo-array is valid", { 0: "invalid", length: 1 }, true],
    ],
  },
  {
    file: "items.json",
    description: "items with boolean schema (false)",
    schema: { items: false },
    tests: [
      ["any non-empty array is invalid", [1, "foo", true], false],
      ["empty array is valid", [], true],
    ],
  },
  {
    file: "items.json",
    description: "prefixItems with no additional items allowed",
    schema: { prefixItems: [{}, {}, {}], items: false },
    tests: [
      ["empty array", [], true],
      ["equal number of items present", [1, 2, 3], true],
      ["additional items are not permitted", [1, 2, 3, 4], false],
    ],
  },
  {
    file: "prefixItems.json",
    description: "a schema given for prefixItems",
    schema: { prefixItems: [{ type: "integer" }, { type: "string" }] },
    tests: [
      ["correct types", [1, "foo"], true],
      ["wrong types", ["foo", 1], false],
      ["incomplete array of items", [1], true],
      ["array with additional items", [1, "foo", true], true],
      ["empty array", [], true],
    ],
  },
  // contains.json, minContains.json, maxContains.json
  {
    file: "contains.json",
    description: "contains keyword validation",
    schema: { contains: { minimum: 5 } },
    tests: [
      ["array with item matching schema (5) is valid", [3, 4, 5], true],
      ["array with two items matching schema (5, 6) is valid", [3, 4, 5, 6], true],
      ["array without items matching schema is invalid", [2, 3, 4], false],
      ["empty array is invalid", [], false],
      ["not array is valid", {}, true],
    ],
  },
  {
    file: "contains.json",
    description: "items + contains",
    schema: { items: { multipleOf: 2 }, contains: { multipleOf: 3 } },
    tests: [
      ["matches items, does not match contains", [2, 4, 8], false],
      ["does not match items, matches contains", [3, 6, 9], false],
      ["matches both items and contains", [6, 12], true],
      ["matches neither items nor contains", [1, 5], false],
    ],
  },
  {
    file: "minContains.json",
    description: "minContains=2 with contains",
    schema: { contains: { const: 1 }, minContains: 2 },
    tests: [
      ["empty data", [], false],
      ["all elements match, invalid minContains", [1], false],
      ["some elements match, invalid minContains", [1, 2], false],
      ["all elements match, valid minContains (exactly as needed)", [1, 1], true],
      ["some elements match, valid minContains", [1, 2, 1], true],
    ],
  },
  {
    file: "minContains.json",
    description: "minContains = 0 makes contains always pass",
    schema: { contains: { const: 1 }, minContains: 0 },
    tests: [
      ["empty data", [], true],
      ["minContains = 0 makes contains always pass", [2], true],
    ],
  },
  {
    file: "maxContains.json",
    description: "maxContains with contains",
    schema: { contains: { const: 1 }, maxContains: 1 },
    tests: [
      ["empty data", [], false],
      ["all elements match, valid maxContains", [1], true],
      ["all elements match, invalid maxContains", [1, 1], false],
      ["some elements match, invalid maxContains", [1, 2, 1], false],
    ],
  },
  {
    file: "maxContains.json",
    description: "maxContains without contains is ignored",
    schema: { maxContains: 1 },
    tests: [["two items still valid against lone maxContains", [1, 2], true]],
  },
  // minItems.json, maxItems.json
  {
    file: "minItems.json",
    description: "minItems validation",
    schema: { minItems: 1 },
    tests: [
      ["exact length is valid", [1], true],
      ["too short is invalid", [], false],
      ["ignores non-arrays", "", true],
    ],
  },
  {
    file: "maxItems.json",
    description: "maxItems validation",
    schema: { maxItems: 2 },
    tests: [
      ["exact length is valid", [1, 2], true],
      ["too long is invalid", [1, 2, 3], false],
      ["ignores non-arrays", "foobar", true],
    ],
  },
  // uniqueItems.json
  {
    file: "uniqueItems.json",
    description: "uniqueItems validation",
    schema: { uniqueItems: true },
    tests: [
      ["unique array of integers is valid", [1, 2], true],
      ["non-unique array of integers is invalid", [1, 1], false],
      ["numbers are unique if mathematically unequal", [1.0, 1.0, 1], false],
      ["false is not equal to zero", [0, false], true],
      ["true is not equal to one", [1, true], true],
      ["non-unique array of objects is invalid", [{ foo: "bar" }, { foo: "bar" }], false],
      ["property order of array of objects is ignored", [{ foo: "bar", bar: "foo" }, { bar: "foo", foo: "bar" }], false],
      ["non-unique array of nested objects is invalid", [{ foo: { bar: { baz: true } } }, { foo: { bar: { baz: true } } }], false],
      ["unique array of arrays is valid", [["foo"], ["bar"]], true],
      ["[1] and [true] are unique", [[1], [true]], true],
      ['{"a": false} and {"a": 0} are unique', [{ a: false }, { a: 0 }], true],
      ["unique heterogeneous types are valid", [{}, [1], true, null, 1, "{}"], true],
      ["non-unique heterogeneous types are invalid", [{}, [1], true, null, {}, 1], false],
      ["objects are non-unique despite key order", [{ a: 1, b: 2 }, { b: 2, a: 1 }], false],
    ],
  },
  {
    file: "uniqueItems.json",
    description: "uniqueItems=false validation",
    schema: { uniqueItems: false },
    tests: [["non-unique array of integers is valid", [1, 1], true]],
  },
  // properties.json
  {
    file: "properties.json",
    description: "object properties validation",
    schema: { properties: { foo: { type: "integer" }, bar: { type: "string" } } },
    tests: [
      ["both properties present and valid is valid", { foo: 1, bar: "baz" }, true],
      ["one property invalid is invalid", { foo: 1, bar: {} }, false],
      ["both properties invalid is invalid", { foo: [], bar: {} }, false],
      ["doesn't invalidate other properties", { quux: [] }, true],
      ["ignores arrays", [], true],
    ],
  },
  {
    file: "properties.json",
    description: "properties, patternProperties, additionalProperties interaction",
    schema: {
      properties: { foo: { type: "array", maxItems: 3 }, bar: { type: "array" } },
      patternProperties: { "f.o": { minItems: 2 } },
      additionalProperties: { type: "integer" },
    },
    tests: [
      ["property validates property", { foo: [1, 2] }, true],
      ["property invalidates property", { foo: [1, 2, 3, 4] }, false],
      ["patternProperty invalidates property", { foo: [] }, false],
      ["patternProperty validates nonproperty", { fxo: [1, 2] }, true],
      ["patternProperty invalidates nonproperty", { fxo: [] }, false],
      ["additionalProperty ignores property", { bar: [] }, true],
      ["additionalProperty validates others", { quux: 3 }, true],
      ["additionalProperty invalidates others", { quux: "foo" }, false],
    ],
  },
  {
    file: "properties.json",
    description: "properties with escaped characters",
    schema: { properties: { "foo\nbar": { type: "number" }, 'foo"bar': { type: "number" }, "foo\\bar": { type: "number" } } },
    tests: [
      ["object with all numbers is valid", { "foo\nbar": 1, 'foo"bar': 1, "foo\\bar": 1 }, true],
      ["object with strings is invalid", { "foo\nbar": "1", 'foo"bar': "1", "foo\\bar": "1" }, false],
    ],
  },
  {
    file: "properties.json",
    description: "properties whose names are JavaScript object property names",
    // Parsed from JSON: in an object literal, __proto__ would set the prototype instead of naming a property.
    schema: JSON.parse('{"properties": {"__proto__": {"type": "number"}, "toString": {"properties": {"length": {"type": "string"}}}, "constructor": {"type": "number"}}}'),
    tests: [
      ["ignores arrays", [], true],
      ["none of the properties mentioned", {}, true],
      ["__proto__ not valid", JSON.parse('{"__proto__": "foo"}'), false],
      ["toString not valid", { toString: { length: 37 } }, false],
      ["constructor not valid", { constructor: { length: 37 } }, false],
      ["all present and valid", JSON.parse('{"__proto__": 12, "toString": {"length": "foo"}, "constructor": 37}'), true],
    ],
  },
  // required.json
  {
    file: "required.json",
    description: "required validation",
    schema: { properties: { foo: {}, bar: {} }, required: ["foo"] },
    tests: [
      ["present required property is valid", { foo: 1 }, true],
      ["non-present required property is invalid", { bar: 1 }, false],
      ["ignores arrays", [], true],
      ["ignores strings", "", true],
    ],
  },
  {
    file: "required.json",
    description: "required with escaped characters",
    schema: { required: ["foo\nbar", 'foo"bar', "foo\\bar"] },
    tests: [
      ["object with all properties present is valid", { "foo\nbar": 1, 'foo"bar': 1, "foo\\bar": 1 }, true],
      ["object with some properties missing is invalid", { "foo\nbar": "1", 'foo"bar': "1" }, false],
    ],
  },
  {
    file: "required.json",
    description: "required properties whose names are JavaScript object property names",
    schema: { required: ["__proto__", "toString", "constructor"] },
    tests: [
      ["none of the properties mentioned", {}, false],
      ["__proto__ present", JSON.parse('{"__proto__": "foo"}'), false],
      ["all present", JSON.parse('{"__proto__": 12, "toString": {"length": "foo"}, "constructor": 37}'), true],
    ],
  },
  // additionalProperties.json
  {
    file: "additionalProperties.json",
    description: "additionalProperties being false does not allow other properties",
    schema: { properties: { foo: {}, bar: {} }, patternProperties: { "^v": {} }, additionalProperties: false },
    tests: [
      ["no additional properties is valid", { foo: 1 }, true],
      ["an additional property is invalid", { foo: 1, bar: 2, quux: "boom" }, false],
      ["ignores arrays", [1, 2, 3], true],
      ["patternProperties are not additional properties", { foo: 1, vroom: 2 }, true],
    ],
  },
  {
    file: "additionalProperties.json",
    description: "additionalProperties can exist by itself",
    schema: { additionalProperties: { type: "boolean" } },
    tests: [
      ["an additional valid property is valid", { foo: true }, true],
      ["an additional invalid property is invalid", { foo: 1 }, false],
    ],
  },
  {
    file: "additionalProperties.json",
    description: "additionalProperties does not look in applicators",
    schema: { allOf: [{ properties: { foo: {} } }], additionalProperties: { type: "boolean" } },
    tests: [["properties defined in allOf are not examined", { foo: 1, bar: true }, false]],
  },
  // patternProperties.json
  {
    file: "patternProperties.json",
    description: "multiple simultaneous patternProperties are validated",
    schema: { patternProperties: { "a*": { type: "integer" }, "aaa*": { maximum: 20 } } },
    tests: [
      ["a single valid match is valid", { a: 21 }, true],
      ["a simultaneous match is valid", { aaaa: 18 }, true],
      ["an invalid due to one is invalid", { a: "bar" }, false],
      ["an invalid due to the other is invalid", { aaaa: 31 }, false],
      ["an invalid due to both is invalid", { aaa: "foo", aaaa: 31 }, false],
    ],
  },
  {
    file: "patternProperties.json",
    description: "regexes are not anchored by default and are case sensitive",
    schema: { patternProperties: { "[0-9]{2,}": { type: "boolean" }, X_: { type: "string" } } },
    tests: [
      ["non recognized members are ignored", { "answer 1": "42" }, true],
      ["recognized members are accounted for", { a31b: null }, false],
      ["regexes are case sensitive", { a_x_3: 3 }, true],
      ["regexes are case sensitive, 2", { a_X_3: 3 }, false],
    ],
  },
  {
    file: "patternProperties.json",
    description: "patternProperties with boolean schemas",
    schema: { patternProperties: { "f.*": true, "b.*": false } },
    tests: [
      ["object with property matching schema true is valid", { foo: 1 }, true],
      ["object with property matching schema false is invalid", { bar: 2 }, false],
      ["object with a property matching both true and false is invalid", { foobar: 1 }, false],
      ["empty object is valid", {}, true],
    ],
  },
  // propertyNames.json
  {
    file: "propertyNames.json",
    description: "propertyNames validation",
    schema: { propertyNames: { maxLength: 3 } },
    tests: [
      ["all property names valid", { f: {}, foo: {} }, true],
      ["some property names invalid", { foo: {}, foobar: {} }, false],
      ["object without properties is valid", {}, true],
      ["ignores arrays", [1, 2, 3, 4], true],
    ],
  },
  {
    file: "propertyNames.json",
    description: "propertyNames validation with pattern",
    schema: { propertyNames: { pattern: "^a+$" } },
    tests: [
      ["matching property names valid", { a: {}, aa: {}, aaa: {} }, true],
      ["non-matching property name is invalid", { aaA: {} }, false],
    ],
  },
  {
    file: "propertyNames.json",
    description: "propertyNames with boolean schema false",
    schema: { propertyNames: false },
    tests: [
      ["object with any properties is invalid", { foo: 1 }, false],
      ["empty object is valid", {}, true],
    ],
  },
  // minProperties.json, maxProperties.json
  {
    file: "minProperties.json",
    description: "minProperties validation",
    schema: { minProperties: 1 },
    tests: [
      ["exact length is valid", { foo: 1 }, true],
      ["too short is invalid", {}, false],
      ["ignores arrays", [], true],
    ],
  },
  {
    file: "maxProperties.json",
    description: "maxProperties validation",
    schema: { maxProperties: 2 },
    tests: [
      ["exact length is valid", { foo: 1, bar: 2 }, true],
      ["too long is invalid", { foo: 1, bar: 2, baz: 3 }, false],
      ["ignores arrays", [1, 2, 3], true],
    ],
  },
  // dependentRequired.json and dependentSchemas.json
  {
    file: "dependentRequired.json",
    description: "single dependency",
    schema: { dependentRequired: { bar: ["foo"] } },
    tests: [
      ["neither", {}, true],
      ["nondependant", { foo: 1 }, true],
      ["with dependency", { foo: 1, bar: 2 }, true],
      ["missing dependency", { bar: 2 }, false],
      ["ignores arrays", ["bar"], true],
    ],
  },
  {
    file: "dependentRequired.json",
    description: "multiple dependents required",
    schema: { dependentRequired: { quux: ["foo", "bar"] } },
    tests: [
      ["with dependencies", { foo: 1, bar: 2, quux: 3 }, true],
      ["missing dependency", { foo: 1, quux: 2 }, false],
      ["missing both dependencies", { quux: 1 }, false],
    ],
  },
  {
    file: "dependentSchemas.json",
    description: "single dependency",
    schema: { dependentSchemas: { bar: { properties: { foo: { type: "integer" }, bar: { type: "integer" } } } } },
    tests: [
      ["valid", { foo: 1, bar: 2 }, true],
      ["no dependency", { foo: "quux" }, true],
      ["wrong type", { foo: "quux", bar: 2 }, false],
      ["wrong type both", { foo: "quux", bar: "quux" }, false],
    ],
  },
  // allOf.json, anyOf.json, oneOf.json, not.json
  {
    file: "allOf.json",
    description: "allOf",
    schema: { allOf: [{ properties: { bar: { type: "integer" } }, required: ["bar"] }, { properties: { foo: { type: "string" } }, required: ["foo"] }] },
    tests: [
      ["allOf", { foo: "baz", bar: 2 }, true],
      ["mismatch second", { foo: "baz" }, false],
      ["mismatch first", { bar: 2 }, false],
      ["wrong type", { foo: "baz", bar: "quux" }, false],
    ],
  },
  {
    file: "allOf.json",
    description: "allOf with boolean schemas, some false",
    schema: { allOf: [true, false] },
    tests: [["any value is invalid", "foo", false]],
  },
  {
    file: "anyOf.json",
    description: "anyOf",
    schema: { anyOf: [{ type: "integer" }, { minimum: 2 }] },
    tests: [
      ["first anyOf valid", 1, true],
      ["second anyOf valid", 2.5, true],
      ["both anyOf valid", 3, true],
      ["neither anyOf valid", 1.5, false],
    ],
  },
  {
    file: "anyOf.json",
    description: "anyOf with base schema",
    schema: { type: "string", anyOf: [{ maxLength: 2 }, { minLength: 4 }] },
    tests: [
      ["mismatch base schema", 3, false],
      ["one anyOf valid", "foobar", true],
      ["both anyOf invalid", "foo", false],
    ],
  },
  {
    file: "oneOf.json",
    description: "oneOf",
    schema: { oneOf: [{ type: "integer" }, { minimum: 2 }] },
    tests: [
      ["first oneOf valid", 1, true],
      ["second oneOf valid", 2.5, true],
      ["both oneOf valid", 3, false],
      ["neither oneOf valid", 1.5, false],
    ],
  },
  {
    file: "oneOf.json",
    description: "oneOf with boolean schemas, more than one true",
    schema: { oneOf: [true, true, false] },
    tests: [["any value is invalid", "foo", false]],
  },
  {
    file: "oneOf.json",
    description: "oneOf complex types",
    schema: { oneOf: [{ properties: { bar: { type: "integer" } }, required: ["bar"] }, { properties: { foo: { type: "string" } }, required: ["foo"] }] },
    tests: [
      ["first oneOf valid (complex)", { bar: 2 }, true],
      ["second oneOf valid (complex)", { foo: "baz" }, true],
      ["both oneOf valid (complex)", { foo: "baz", bar: 2 }, false],
      ["neither oneOf valid (complex)", { foo: 2, bar: "quux" }, false],
    ],
  },
  {
    file: "not.json",
    description: "not",
    schema: { not: { type: "integer" } },
    tests: [
      ["allowed", "foo", true],
      ["disallowed", 1, false],
    ],
  },
  {
    file: "not.json",
    description: "not more complex schema",
    schema: { not: { type: "object", properties: { foo: { type: "string" } } } },
    tests: [
      ["match", 1, true],
      ["other match", { foo: 1 }, true],
      ["mismatch", { foo: "bar" }, false],
    ],
  },
  {
    file: "not.json",
    description: "double negation",
    schema: { not: { not: {} } },
    tests: [["any value is valid", "foo", true]],
  },
  // if-then-else.json
  {
    file: "if-then-else.json",
    description: "ignore then without if",
    schema: { then: { const: 0 } },
    tests: [["valid when invalid against lone then", "hello", true]],
  },
  {
    file: "if-then-else.json",
    description: "validate against correct branch, then vs else",
    schema: { if: { exclusiveMaximum: 0 }, then: { minimum: -10 }, else: { multipleOf: 2 } },
    tests: [
      ["valid through then", -1, true],
      ["invalid through then", -100, false],
      ["valid through else", 4, true],
      ["invalid through else", 3, false],
    ],
  },
  {
    file: "if-then-else.json",
    description: "non-interference across combined schemas",
    schema: { allOf: [{ if: { exclusiveMaximum: 0 } }, { then: { minimum: -10 } }, { else: { multipleOf: 2 } }] },
    tests: [
      ["valid, but would have been invalid through then", -100, true],
      ["valid, but would have been invalid through else", 3, true],
    ],
  },
  {
    file: "if-then-else.json",
    description: "if with boolean schema false",
    schema: { if: false, then: { const: "then" }, else: { const: "else" } },
    tests: [
      ["boolean schema false in if always chooses the else path (invalid)", "then", false],
      ["boolean schema false in if always chooses the else path (valid)", "else", true],
    ],
  },
  // boolean_schema.json
  {
    file: "boolean_schema.json",
    description: "boolean schema 'true'",
    schema: { allOf: [true] },
    tests: [
      ["number is valid", 1, true],
      ["null is valid", null, true],
      ["empty object is valid", {}, true],
    ],
  },
  {
    file: "boolean_schema.json",
    description: "boolean schema 'false'",
    schema: { allOf: [false] },
    tests: [
      ["number is invalid", 1, false],
      ["null is invalid", null, false],
      ["empty array is invalid", [], false],
    ],
  },
  // ref.json and infinite-loop-detection.json
  {
    file: "ref.json",
    description: "root pointer ref",
    schema: { properties: { foo: { $ref: "#" } }, additionalProperties: false },
    tests: [
      ["match", { foo: false }, true],
      ["recursive match", { foo: { foo: false } }, true],
      ["mismatch", { bar: false }, false],
      ["recursive mismatch", { foo: { bar: false } }, false],
    ],
  },
  {
    file: "ref.json",
    description: "relative pointer ref to object",
    schema: { properties: { foo: { type: "integer" }, bar: { $ref: "#/properties/foo" } } },
    tests: [
      ["match", { bar: 3 }, true],
      ["mismatch", { bar: true }, false],
    ],
  },
  {
    file: "ref.json",
    description: "relative pointer ref to array",
    schema: { prefixItems: [{ type: "integer" }, { $ref: "#/prefixItems/0" }] },
    tests: [
      ["match array", [1, 2], true],
      ["mismatch array", [1, "foo"], false],
    ],
  },
  {
    file: "ref.json",
    description: "escaped pointer ref",
    schema: {
      $defs: { "tilde~field": { type: "integer" }, "slash/field": { type: "integer" }, "percent%field": { type: "integer" } },
      properties: { tilde: { $ref: "#/$defs/tilde~0field" }, slash: { $ref: "#/$defs/slash~1field" }, percent: { $ref: "#/$defs/percent%25field" } },
    },
    tests: [
      ["slash invalid", { slash: "aoeu" }, false],
      ["tilde invalid", { tilde: "aoeu" }, false],
      ["percent invalid", { percent: "aoeu" }, false],
      ["slash valid", { slash: 123 }, true],
      ["tilde valid", { tilde: 123 }, true],
      ["percent valid", { percent: 123 }, true],
    ],
  },
  {
    file: "ref.json",
    description: "nested refs",
    schema: { $defs: { a: { type: "integer" }, b: { $ref: "#/$defs/a" }, c: { $ref: "#/$defs/b" } }, $ref: "#/$defs/c" },
    tests: [
      ["nested ref valid", 5, true],
      ["nested ref invalid", "a", false],
    ],
  },
  {
    file: "ref.json",
    description: "ref applies alongside sibling keywords",
    schema: { $defs: { reffed: { type: "array" } }, properties: { foo: { $ref: "#/$defs/reffed", maxItems: 2 } } },
    tests: [
      ["ref valid, maxItems valid", { foo: [] }, true],
      ["ref valid, maxItems invalid", { foo: [1, 2, 3] }, false],
      ["ref invalid", { foo: "string" }, false],
    ],
  },
  {
    file: "ref.json",
    description: "property named $ref that is not a reference",
    schema: { properties: { $ref: { type: "string" } } },
    tests: [
      ["property named $ref valid", { $ref: "a" }, true],
      ["property named $ref invalid", { $ref: 2 }, false],
    ],
  },
  {
    file: "ref.json",
    description: "$ref to boolean schema false",
    schema: { $ref: "#/$defs/bool", $defs: { bool: false } },
    tests: [["any value is invalid", "foo", false]],
  },
  {
    file: "ref.json",
    description: "Recursive references between schemas (draft-07 definitions)",
    schema: {
      definitions: { node: { type: "object", properties: { value: { type: "number" }, subtree: { $ref: "#/definitions/tree" } }, required: ["value"] }, tree: { type: "object", properties: { nodes: { type: "array", items: { $ref: "#/definitions/node" } } }, required: ["nodes"] } },
      $ref: "#/definitions/tree",
    },
    tests: [
      ["valid tree", { nodes: [{ value: 1.1, subtree: { nodes: [{ value: 2.2 }] } }, { value: 3 }] }, true],
      ["invalid tree", { nodes: [{ value: 1.1, subtree: { nodes: [{ value: "string is invalid" }] } }] }, false],
    ],
  },
  {
    file: "infinite-loop-detection.json",
    description: "evaluating the same schema location against the same data location twice is not a sign of an infinite loop",
    schema: { $defs: { int: { type: "integer" } }, allOf: [{ properties: { foo: { $ref: "#/$defs/int" } } }, { additionalProperties: { $ref: "#/$defs/int" } }] },
    tests: [
      ["passing case", { foo: 1 }, true],
      ["failing case", { foo: "a string" }, false],
    ],
  },
];

describe("validateJsonSchema on cases from the JSON-Schema-Test-Suite", () => {
  for (const group of SUITE) {
    describe(`${group.file}: ${group.description}`, () => {
      for (const [description, data, valid] of group.tests) {
        it(description, () => {
          const errors = validateJsonSchema(data, group.schema);
          expect(errors.length === 0, errors.join("; ")).toBe(valid);
        });
      }
    });
  }

  it("names the problem and where it is", () => {
    const schema = {
      type: "object",
      properties: {
        id: { type: "string", pattern: "^rst_\\d+$" },
        tags: { type: "array", uniqueItems: true, contains: { const: "vip" } },
        size: { type: "integer", exclusiveMinimum: 0, multipleOf: 2 },
        kind: { oneOf: [{ const: "a" }, { const: "b" }] },
        note: { not: { const: "" } },
        when: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
      dependentRequired: { size: ["id"] },
      propertyNames: { pattern: "^[a-z]+$" },
      maxProperties: 6,
    };
    expect(validateJsonSchema({ id: "rst_1", tags: ["vip"], size: 2, kind: "a", note: "x", when: null }, schema)).toEqual([]);
    expect(validateJsonSchema({ id: "abc", tags: ["x", "x"], size: 0, kind: "c", note: "", when: 3, Bad: 1 }, schema)).toEqual([
      "$: more than 6 properties",
      '$.id: does not match pattern "^rst_\\\\d+$"',
      "$.tags: items [0] and [1] are equal, but items must be unique",
      '$.tags: no item matches the "contains" schema',
      "$.size: must be more than 0",
      '$.kind: matches none of the 2 "oneOf" schemas',
      '$.note: matches the "not" schema, so it is not allowed',
      '$.when: matches none of the 2 "anyOf" schemas',
      '$ (property name "Bad"): does not match pattern "^[a-z]+$"',
    ]);
    expect(validateJsonSchema({ size: 3 }, schema)).toEqual(["$.size: not a multiple of 2", '$: property "size" needs property "id"']);
    expect(validateJsonSchema(4, { oneOf: [{ minimum: 1 }, { maximum: 9 }] })).toEqual(['$: matches 2 of the "oneOf" schemas (0, 1), not exactly one']);
    expect(validateJsonSchema([1], { contains: { const: 1 }, minContains: 2 })).toEqual(['$: 1 items match the "contains" schema, fewer than 2']);
    expect(validateJsonSchema([1, 1], { contains: { const: 1 }, maxContains: 1 })).toEqual(['$: 2 items match the "contains" schema, more than 1']);
    expect(validateJsonSchema(5, { exclusiveMaximum: 5 })).toEqual(["$: must be less than 5"]);
    expect(validateJsonSchema({}, { minProperties: 1 })).toEqual(["$: fewer than 1 properties"]);
    expect(validateJsonSchema([1], { items: false })).toEqual(["$[0]: no value is allowed here"]);
  });

  it("ignores annotation keywords, which assert nothing", () => {
    const schema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "https://example.com/booking",
      $comment: "note",
      title: "Booking",
      description: "A booking",
      examples: [{ size: 2 }],
      default: {},
      deprecated: false,
      properties: { size: { type: "integer", readOnly: true, writeOnly: false, title: "Size" } },
    };
    expect(jsonSchemaProblems(schema)).toEqual([]);
    expect(validateJsonSchema({ size: 2 }, schema)).toEqual([]);
    expect(validateJsonSchema({ size: "2" }, schema)).toEqual(["$.size: expected integer, got string"]);
  });

  it("passes the four schemas from review round 11 only on values that satisfy them", () => {
    const pattern = { type: "object", properties: { a: { pattern: "^\\d+$" } } };
    const oneOf = { oneOf: [{ type: "number" }, { type: "boolean" }] };
    const ref = { $ref: "#/definitions/n", definitions: { n: { type: "number" } } };
    const unique = { type: "array", uniqueItems: true };
    expect(validateJsonSchema({ a: "x" }, pattern)).toEqual(['$.a: does not match pattern "^\\\\d+$"']);
    expect(validateJsonSchema({ a: "12" }, pattern)).toEqual([]);
    expect(validateJsonSchema("x", oneOf)).toEqual(['$: matches none of the 2 "oneOf" schemas']);
    expect(validateJsonSchema(true, oneOf)).toEqual([]);
    expect(validateJsonSchema("x", ref)).toEqual(["$: expected number, got string"]);
    expect(validateJsonSchema([1, 1], unique)).toEqual(["$: items [0] and [1] are equal, but items must be unique"]);
  });
});

/** The JsonSchemaError message validateJsonSchema throws, or null when it returns. */
function thrown(value: unknown, schema: JsonSchema): string | null {
  try {
    validateJsonSchema(value, schema);
    return null;
  } catch (err) {
    expect(err).toBeInstanceOf(JsonSchemaError);
    return (err as Error).message;
  }
}

describe("keywords markscheme does not check", () => {
  it.each([
    ["format", { properties: { email: { type: "string", format: "email" } } }, 'JSON schema keyword "format" at #/properties/email is not supported: it would need a checker for each format; use pattern instead'],
    ["$dynamicRef", { $dynamicRef: "#node" }, 'JSON schema keyword "$dynamicRef" at # is not supported: dynamic references are not supported'],
    ["$dynamicAnchor", { $defs: { a: { $dynamicAnchor: "node" } } }, 'JSON schema keyword "$dynamicAnchor" at #/$defs/a is not supported: dynamic references are not supported'],
    ["$recursiveRef", { $recursiveRef: "#" }, 'JSON schema keyword "$recursiveRef" at # is not supported: recursive references (draft 2019-09) are not supported'],
    ["$anchor", { $defs: { a: { $anchor: "x" } } }, 'JSON schema keyword "$anchor" at #/$defs/a is not supported: use a reference such as "#/$defs/name" instead'],
    ["$vocabulary", { $vocabulary: {} }, 'JSON schema keyword "$vocabulary" at # is not supported: it belongs in a meta-schema'],
    ["unevaluatedProperties", { allOf: [{ unevaluatedProperties: false }] }, 'JSON schema keyword "unevaluatedProperties" at #/allOf/0 is not supported: use additionalProperties instead'],
    ["unevaluatedItems", { unevaluatedItems: false }, 'JSON schema keyword "unevaluatedItems" at # is not supported: use items with prefixItems instead'],
    ["additionalItems", { additionalItems: false }, 'JSON schema keyword "additionalItems" at # is not supported: it is the older tuple form: use items with prefixItems instead'],
    ["dependencies", { dependencies: { a: ["b"] } }, 'JSON schema keyword "dependencies" at # is not supported: it is the draft-07 form: use dependentRequired or dependentSchemas instead'],
    ["contentMediaType", { contentMediaType: "application/json" }, 'JSON schema keyword "contentMediaType" at # is not supported: markscheme does not decode content'],
    ["contentEncoding", { not: { contentEncoding: "base64" } }, 'JSON schema keyword "contentEncoding" at #/not is not supported: markscheme does not decode content'],
    ["$id below the top level", { properties: { a: { $id: "a.json" } } }, 'JSON schema keyword "$id" at #/properties/a is not supported: it would change what $ref points to (use $id at the top level only)'],
  ])("refuses %s, naming it", (_name, schema, message) => {
    expect(jsonSchemaProblems(schema)).toEqual([message]);
    expect(thrown("x", schema)).toBe(message);
  });

  it("refuses an unknown keyword or a typo, and lists the supported keywords", () => {
    const message = thrown({}, { type: "object", requried: ["a"] }) ?? "";
    expect(message).toMatch(/^JSON schema keyword "requried" at # is not supported \(supported: type, enum, const, /);
    for (const keyword of JSON_SCHEMA_KEYWORDS) expect(message).toContain(keyword);
  });

  it.each([
    ["a remote $ref", { $ref: "https://example.com/s.json" }, 'JSON schema keyword "$ref" at # "https://example.com/s.json" is not supported: only references inside this schema, such as "#/$defs/name", are'],
    ["a relative file $ref", { $ref: "other.json#/$defs/a" }, 'JSON schema keyword "$ref" at # "other.json#/$defs/a" is not supported: only references inside this schema, such as "#/$defs/name", are'],
    ["an anchor $ref", { $ref: "#node" }, 'JSON schema keyword "$ref" at # "#node" is not supported: only references inside this schema, such as "#/$defs/name", are'],
    ["a $ref to nothing", { $ref: "#/$defs/missing" }, '$ref "#/$defs/missing" at # points to no schema in this document'],
    ["a $ref into a non-schema value", { enum: [{ type: "string" }], $ref: "#/enum/0" }, '$ref "#/enum/0" at # points to no schema in this document'],
    ["a $ref into an annotation", { examples: [{}], $ref: "#/examples/0" }, '$ref "#/examples/0" at # points to no schema in this document'],
  ])("refuses %s", (_name, schema, message) => {
    expect(thrown("x", schema)).toBe(message);
  });

  it.each([
    ["items as a list", { items: [{ type: "string" }] }, 'JSON schema keyword "items" at # as a list is the older tuple form: use prefixItems for that'],
    ["a boolean exclusiveMinimum", { minimum: 1, exclusiveMinimum: true }, 'JSON schema keyword "exclusiveMinimum" at # must be a number (the draft-04 true/false form is not supported)'],
    ["an unknown type", { type: "int" }, 'JSON schema keyword "type" at # has unknown type "int" (use null, boolean, object, array, number, string, integer)'],
    ["an empty type list", { type: [] }, 'JSON schema keyword "type" at # must name at least one type'],
    ["a negative minLength", { minLength: -1 }, 'JSON schema keyword "minLength" at # must be a whole number of 0 or more'],
    ["a fractional maxItems", { maxItems: 1.5 }, 'JSON schema keyword "maxItems" at # must be a whole number of 0 or more'],
    ["a zero multipleOf", { multipleOf: 0 }, 'JSON schema keyword "multipleOf" at # must be a number greater than 0'],
    ["a string maximum", { maximum: "5" }, 'JSON schema keyword "maximum" at # must be a number'],
    ["required as a string", { required: "a" }, 'JSON schema keyword "required" at # must be a list of property names'],
    ["an enum that is not a list", { enum: "a" }, 'JSON schema keyword "enum" at # must be a list'],
    ["uniqueItems as a string", { uniqueItems: "yes" }, 'JSON schema keyword "uniqueItems" at # must be true or false'],
    ["an empty anyOf", { anyOf: [] }, 'JSON schema keyword "anyOf" at # must be a non-empty list of schemas'],
    ["properties as a list", { properties: [] }, 'JSON schema keyword "properties" at # must be an object of schemas'],
    ["dependentRequired with a string", { dependentRequired: { a: "b" } }, 'JSON schema keyword "dependentRequired" at # must be an object of property name lists'],
    ["a subschema that is a number", { properties: { a: 3 } }, "the schema at #/properties/a must be an object or true/false"],
    ["a $ref that is not a string", { $ref: 1 }, 'JSON schema keyword "$ref" at # must be a string'],
  ])("refuses a malformed keyword: %s", (_name, schema, message) => {
    expect(thrown("x", schema)).toBe(message);
  });

  it("reports every problem in the schema, including ones in unused definitions", () => {
    const schema = { $defs: { unused: { format: "date" } }, properties: { a: { pattern: "(" }, b: { minimum: "1" } } };
    expect(jsonSchemaProblems(schema)).toEqual([
      'JSON schema keyword "format" at #/$defs/unused is not supported: it would need a checker for each format; use pattern instead',
      expect.stringMatching(/^JSON schema keyword "pattern" at #\/properties\/a has "\(", which is not a valid regular expression \(/),
      'JSON schema keyword "minimum" at #/properties/b must be a number',
    ]);
    expect(thrown({}, schema)).toMatch(/^JSON schema keyword "format" at #\/\$defs\/unused is not supported: .* \(and 2 more\)$/);
  });

  it("refuses an unsupported keyword even when the value would never reach it", () => {
    expect(thrown(1, { type: "string", not: { format: "email" } })).toMatch(/keyword "format" at #\/not/);
    expect(thrown({}, { properties: { absent: { format: "uuid" } } })).toMatch(/keyword "format" at #\/properties\/absent/);
  });

  it("treats a property called format or $id as a property, not a keyword", () => {
    const schema = { properties: { format: { type: "string" }, $id: { type: "integer" } }, required: ["format"] };
    expect(jsonSchemaProblems(schema)).toEqual([]);
    expect(validateJsonSchema({ format: "csv", $id: 1 }, schema)).toEqual([]);
    expect(validateJsonSchema({ format: 1 }, schema)).toEqual(["$.format: expected string, got integer"]);
  });
});

describe("patterns", () => {
  it("uses Unicode mode, so a character outside the Basic Multilingual Plane is one character", () => {
    expect(validateJsonSchema("\u{1F600}", { pattern: "^.$" })).toEqual([]);
    expect(thrown("a", { pattern: "\\_" })).toMatch(/has "\\\\_", which is not a valid regular expression/);
  });

  it.each(["^(a+)+$", "(\\w+\\s?)*", "^(?:x*y*)+$", "((a)+)+", "^(a{2,})*$", "(?<word>\\w+,)+"])("refuses %s, which repeats a group that itself repeats without limit", (pattern) => {
    expect(thrown("a", { pattern })).toBe(
      `JSON schema keyword "pattern" at # has ${JSON.stringify(pattern)}, which repeats a group that itself repeats without limit and so can take exponential time to match; rewrite it without the nested repeat`,
    );
  });

  it.each(["^-?\\d+(\\.\\d+)?$", "^(\\d{3}-){2}\\d{4}$", "^[a-z]+(,[a-z]{1,3})?$", "^(ab)+$", "[(+]+", "\\(a+\\)+", "^\\u{1F600}+(x)+$", "^\\p{L}+(\\d)*$"])("accepts %s", (pattern) => {
    expect(jsonSchemaProblems({ pattern })).toEqual([]);
  });

  it("refuses the nested repeat in patternProperties too", () => {
    expect(jsonSchemaProblems({ patternProperties: { "^(a*)*$": {} } })).toEqual([
      'JSON schema keyword "patternProperties" at # has "^(a*)*$", which repeats a group that itself repeats without limit and so can take exponential time to match; rewrite it without the nested repeat',
    ]);
  });

  it("refuses a pattern over the length limit", () => {
    expect(jsonSchemaProblems({ pattern: "a".repeat(MAX_PATTERN_LENGTH) })).toEqual([]);
    expect(jsonSchemaProblems({ pattern: "a".repeat(MAX_PATTERN_LENGTH + 1) })).toEqual([`JSON schema keyword "pattern" at # has a pattern of ${MAX_PATTERN_LENGTH + 1} characters, over the limit of ${MAX_PATTERN_LENGTH}`]);
  });

  it("cannot check text over the limit against a pattern, so it throws rather than passing or failing", () => {
    expect(validateJsonSchema("b".repeat(MAX_PATTERN_TEXT), { pattern: "a" })).toEqual(['$: does not match pattern "a"']);
    expect(thrown({ id: "a".repeat(MAX_PATTERN_TEXT + 1) }, { properties: { id: { pattern: "a" } } })).toBe(
      `$.id: text of ${MAX_PATTERN_TEXT + 1} characters is over the ${MAX_PATTERN_TEXT} that a pattern is run on, so it cannot be checked`,
    );
    expect(thrown({ ["k".repeat(MAX_PATTERN_TEXT + 1)]: 1 }, { patternProperties: { k: {} } })).toMatch(/^\$ \(property name "k+"\): text of 10001 characters is over/);
    expect(validateJsonSchema("a".repeat(MAX_PATTERN_TEXT + 1), { maxLength: 1 })).toEqual(["$: longer than 1 characters"]);
  });
});

describe("values that cannot be checked", () => {
  it("throws on a $ref that loops back to itself without reading any of the value", () => {
    const schema = { $defs: { a: { $ref: "#/$defs/b" }, b: { $ref: "#/$defs/a" } }, $ref: "#/$defs/a" };
    expect(jsonSchemaProblems(schema)).toEqual([]);
    expect(thrown(1, schema)).toBe('$: $ref "#/$defs/a" loops back to itself without reading any more of the value, so it cannot be checked');
    expect(thrown(1, { $ref: "#" })).toBe('$: $ref "#" loops back to itself without reading any more of the value, so it cannot be checked');
  });

  it("follows a recursive $ref that reads deeper into the value each time", () => {
    const list = { type: "object", properties: { next: { $ref: "#" }, n: { type: "integer" } } };
    expect(validateJsonSchema({ n: 1, next: { n: 2, next: { n: 3 } } }, list)).toEqual([]);
    expect(validateJsonSchema({ n: 1, next: { n: "two" } }, list)).toEqual(["$.next.n: expected integer, got string"]);
  });

  it("throws on nesting deeper than the limit instead of overflowing the stack", () => {
    let deep: unknown = 1;
    for (let i = 0; i < MAX_SCHEMA_DEPTH + 10; i++) deep = [deep];
    expect(thrown(deep, { items: { $ref: "#" } })).toMatch(new RegExp(`^\\$(\\[0\\])+: schemas are nested more than ${MAX_SCHEMA_DEPTH} levels deep here, so the value cannot be checked$`));
    // Each level applies two schemas (items, then the $ref target), so half the limit in levels still fits.
    let shallow: unknown = 1;
    for (let i = 0; i < MAX_SCHEMA_DEPTH / 2 - 1; i++) shallow = [shallow];
    expect(validateJsonSchema(shallow, { items: { $ref: "#" } })).toEqual([]);
  });
});

describe("the json-schema assertion", () => {
  const run = (value: unknown, output: string) => evaluateAssertion({ type: "json-schema", value } as never, { caseId: "c", index: 0, output, exitCode: 0 });

  it("fails on oneOf, pattern and uniqueItems problems, which it once ignored", async () => {
    expect(await run({ oneOf: [{ type: "number" }, { type: "boolean" }] }, '"x"')).toMatchObject({ status: "fail", message: 'does not match the JSON schema: $: matches none of the 2 "oneOf" schemas' });
    expect(await run({ properties: { id: { pattern: "^rst_\\d+$" } } }, '{"id":"abc"}')).toMatchObject({ status: "fail" });
    expect(await run({ uniqueItems: true }, "[1,1]")).toMatchObject({ status: "fail" });
    expect(await run({ properties: { id: { pattern: "^rst_\\d+$" } } }, '{"id":"rst_12"}')).toMatchObject({ status: "pass" });
  });

  it("is an error, naming the keyword, when the schema uses one it does not check", async () => {
    const r = await run({ properties: { email: { format: "email" } } }, '{"email":"not an email"}');
    expect(r.status).toBe("error");
    expect(r.message).toContain('JSON schema keyword "format" at #/properties/email is not supported');
    expect((await run({ properties: { email: { format: "email" } } }, '{"email":"a@b.co"}')).status).toBe("error");
  });

  it("is an error when the output has text too long to run a pattern on", async () => {
    const r = await run({ properties: { id: { pattern: "^x" } } }, JSON.stringify({ id: "x".repeat(MAX_PATTERN_TEXT + 1) }));
    expect(r.status).toBe("error");
    expect(r.message).toContain("so it cannot be checked");
  });
});

describe("tool-args", () => {
  let nextId = 0;
  const call = (args: unknown): TraceSpan => {
    nextId += 1;
    return { id: `s${nextId}`, kind: "tool", name: "execute_tool book", startMs: nextId, endMs: nextId + 1, tool: { name: "book", callId: `c${nextId}`, args } };
  };
  const run = (schema: JsonSchema, spans: TraceSpan[]) => {
    const trace: Trace = { id: "t", format: "otel-genai", spans };
    return evaluateTrajectory({ type: "tool-args", value: { name: "book", schema } }, { caseId: "c", index: 0, output: "", exitCode: null, traces: [trace] });
  };
  const ID = { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^rst_\\d+$" } } };

  it("fails a call whose argument breaks a pattern, and passes calls that keep it", async () => {
    expect(await run(ID, [call({ id: "rst_1" }), call({ id: "anything" })])).toMatchObject({
      status: "fail",
      message: '1 of 2 calls to book has invalid args: $.id: does not match pattern "^rst_\\\\d+$"',
      details: { invalidCount: 1 },
    });
    expect(await run(ID, [call({ id: "rst_1" }), call({ id: "rst_22" })])).toMatchObject({ status: "pass", message: "2 calls to book, all with valid args" });
  });

  it("checks oneOf, $ref and uniqueItems in arguments", async () => {
    const schema = { $defs: { slot: { type: "string", enum: ["lunch", "dinner"] } }, properties: { slots: { type: "array", uniqueItems: true, items: { $ref: "#/$defs/slot" } }, size: { oneOf: [{ type: "integer" }, { const: "large" }] } } };
    expect(await run(schema, [call({ slots: ["lunch", "dinner"], size: 2 })])).toMatchObject({ status: "pass" });
    expect(await run(schema, [call({ slots: ["lunch", "lunch"], size: 2 })])).toMatchObject({ status: "fail" });
    expect(await run(schema, [call({ slots: ["brunch"], size: 2 })])).toMatchObject({ status: "fail" });
    expect(await run(schema, [call({ slots: [], size: 2.5 })])).toMatchObject({ status: "fail" });
  });

  it("is an error at config time, naming the keyword, when the schema uses one it does not check", async () => {
    const schema = { properties: { when: { type: "string", format: "date-time" } } };
    const message =
      '"tool-args" schema cannot be checked: JSON schema keyword "format" at #/properties/when is not supported: it would need a checker for each format; use pattern instead';
    expect(validateTrajectoryValue("tool-args", { name: "book", schema })).toBe(message);
    expect(await run(schema, [call({ when: "not a date" })])).toMatchObject({ status: "error", message });
  });

  it("is an error when an argument is too long to run a pattern on, and a fail when another call is invalid", async () => {
    const short = call({ id: "rst_1" });
    const long = call({ id: `rst_${"1".repeat(MAX_PATTERN_TEXT)}` });
    expect(await run(ID, [short, long])).toMatchObject({
      status: "error",
      message: `the args of 1 of 2 calls to book cannot be validated: $.id: text of ${MAX_PATTERN_TEXT + 4} characters is over the ${MAX_PATTERN_TEXT} that a pattern is run on, so it cannot be checked`,
      details: { uncheckedCount: 1, unchecked: [{ index: 1, callId: long.tool?.callId }] },
    });
    const bad = call({ id: "bad" });
    const longAgain = call({ id: `rst_${"1".repeat(MAX_PATTERN_TEXT)}` });
    expect(await run(ID, [bad, longAgain])).toMatchObject({ status: "fail", details: { invalidCount: 1, uncheckedCount: 1 } });
  });
});

describe("README", () => {
  const readme = readFileSync(resolve(import.meta.dirname, "..", "README.md"), "utf8");

  const row = (kind: string) => readme.split("\n").find((line) => line.startsWith(`| \`${kind}\` |`)) ?? "";

  it("the json-schema row names every keyword the validator checks", () => {
    for (const keyword of JSON_SCHEMA_KEYWORDS) expect(row("json-schema"), `json-schema row lacks ${keyword}`).toContain(`\`${keyword}\``);
  });

  it("the tool-args row points to the json-schema keywords", () => {
    expect(row("tool-args")).toContain("same keywords as `json-schema`");
  });
});

describe("a json-schema check with a keyword markscheme does not check", () => {
  it("is refused when the suite loads", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { loadSuite } = await import("../src/config.ts");
    const dir = mkdtempSync(join(tmpdir(), "ms-schema-load-"));
    const path = join(dir, "markscheme.yml");
    writeFileSync(path, `name: s\nthreshold: 1\ncases:\n  - id: a\n    output: '{"email":"x"}'\n    assert:\n      - type: json-schema\n        value: { type: object, properties: { email: { type: string, format: email } } }\n`);
    await expect(loadSuite(path)).rejects.toThrow(/"json-schema" schema cannot be checked: .*format/);
  });
});
