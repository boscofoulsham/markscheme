// One-way export of a markscheme suite to a promptfoo config object.
// Assertions promptfoo has no equivalent for are listed in the `comment` field rather than dropped silently.

import type { Assertion, SuiteConfig } from "./types.ts";

export interface PromptfooAssertion {
  type: string;
  value?: unknown;
  weight?: number;
  metric?: string;
}

export interface PromptfooTest {
  description: string;
  vars: Record<string, string>;
  assert: PromptfooAssertion[];
}

export interface PromptfooConfig {
  description: string;
  prompts: string[];
  providers: string[];
  defaultTest?: { options: { provider: string } };
  tests: PromptfooTest[];
  /** Notes on what could not be exported. Not a promptfoo key: the CLI prints it as YAML comments. */
  comment?: string;
}

const DIRECT: Record<string, string> = {
  contains: "contains",
  "not-contains": "not-contains",
  icontains: "icontains",
  regex: "regex",
  "not-regex": "not-regex",
  equals: "equals",
  "is-json": "is-json",
  "json-schema": "is-json",
  "llm-rubric": "llm-rubric",
};

function mapAssertion(a: Assertion): PromptfooAssertion | null {
  const type = DIRECT[a.type];
  if (type === undefined) return null;
  // promptfoo takes a bare pattern, so "/pattern/flags" with flags cannot be carried over faithfully.
  if ((a.type === "regex" || a.type === "not-regex") && typeof a.value === "string") {
    const m = /^\/(.+)\/([dgimsuvy]*)$/s.exec(a.value);
    if (m && m[2] !== "") return null;
    if (m) return withCommon({ type, value: m[1] }, a);
  }
  if (a.type === "equals" && typeof a.value !== "string") return null;
  const out: PromptfooAssertion = { type };
  if (a.value !== undefined) out.value = a.value;
  return withCommon(out, a);
}

function withCommon(out: PromptfooAssertion, a: Assertion): PromptfooAssertion {
  if (a.weight !== undefined) out.weight = a.weight;
  if (a.name !== undefined) out.metric = a.name;
  return out;
}

/** Maps a markscheme judge spec to a promptfoo grader provider id, where there is an obvious one. */
function graderFor(judge: string | undefined): string | undefined {
  if (!judge) return undefined;
  const [vendor, ...rest] = judge.split(":");
  const model = rest.join(":");
  if (vendor === "anthropic" && model) return `anthropic:messages:${model}`;
  return undefined;
}

/**
 * Converts a suite into a promptfoo config. When every case has a fixed output, an `echo` provider
 * replays it (prompt "{{output}}"); otherwise the run command becomes an `exec:` provider fed "{{input}}".
 */
export function toPromptfooConfig(config: SuiteConfig): PromptfooConfig {
  const allFixed = config.cases.every((c) => c.output !== undefined);
  const notes: string[] = [];
  const unmapped: string[] = [];

  const tests: PromptfooTest[] = config.cases.map((c) => {
    const vars: Record<string, string> = { ...(c.vars ?? {}), input: c.input };
    if (c.output !== undefined) vars.output = c.output;
    const assert: PromptfooAssertion[] = [];
    c.assert.forEach((a, i) => {
      const mapped = mapAssertion(a);
      if (mapped) assert.push(mapped);
      else unmapped.push(`${c.id}: ${a.type}#${i}${a.value !== undefined ? ` (${JSON.stringify(a.value)})` : ""}`);
    });
    return { description: c.id, vars, assert };
  });

  let providers: string[];
  let prompts: string[];
  if (allFixed || !config.run) {
    providers = ["echo"];
    prompts = ["{{output}}"];
  } else {
    providers = [`exec:${config.run.command}`];
    prompts = ["{{input}}"];
    notes.push("exec provider: promptfoo passes the prompt as an argument, not on stdin, and does not set MARKSCHEME_* variables.");
    const fixed = config.cases.filter((c) => c.output !== undefined).map((c) => c.id);
    if (fixed.length > 0) notes.push(`fixed outputs are ignored under the exec provider for: ${fixed.join(", ")}.`);
  }
  if (unmapped.length > 0) notes.push(`assertions with no promptfoo equivalent (not exported): ${unmapped.join("; ")}.`);
  if (tests.some((t) => t.assert.some((a) => a.type === "equals"))) notes.push("markscheme trims whitespace for equals; promptfoo compares exactly.");

  const out: PromptfooConfig = { description: config.name, prompts, providers, tests };
  const grader = graderFor(config.judge);
  if (grader && tests.some((t) => t.assert.some((a) => a.type === "llm-rubric"))) out.defaultTest = { options: { provider: grader } };
  out.comment = ["Exported from markscheme (one way).", ...notes].join("\n");
  return out;
}
