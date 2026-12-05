import { describe, expect, it } from "vitest";
import { toPromptfooConfig } from "../src/promptfoo.ts";
import type { SuiteConfig } from "../src/types.ts";

const base: SuiteConfig = {
  version: 1,
  name: "greeter",
  threshold: 0.8,
  judge: "anthropic:claude-haiku-5-5",
  cases: [
    {
      id: "hello",
      input: "Say hello",
      output: "Hello there",
      vars: { tone: "warm" },
      assert: [
        { type: "contains", value: "Hello", weight: 2 },
        { type: "icontains", value: "THERE", name: "mentions there" },
        { type: "regex", value: "^Hello" },
        { type: "regex", value: "/^hello/i" },
        { type: "equals", value: "Hello there" },
        { type: "is-json" },
        { type: "json-schema", value: { type: "object" } },
        { type: "llm-rubric", value: "Is friendly." },
        { type: "no-em-dash" },
        { type: "exit-code" },
      ],
    },
  ],
};

describe("toPromptfooConfig", () => {
  it("uses an echo provider for fixed outputs and maps assertions", () => {
    const out = toPromptfooConfig(base);
    expect(out.providers).toEqual(["echo"]);
    expect(out.prompts).toEqual(["{{output}}"]);
    expect(out.description).toBe("greeter");
    expect(out.defaultTest).toEqual({ options: { provider: "anthropic:messages:claude-haiku-5-5" } });
    expect(out.tests).toEqual([
      {
        description: "hello",
        vars: { tone: "warm", input: "Say hello", output: "Hello there" },
        assert: [
          { type: "contains", value: "Hello", weight: 2 },
          { type: "icontains", value: "THERE", metric: "mentions there" },
          { type: "regex", value: "^Hello" },
          { type: "equals", value: "Hello there" },
          { type: "is-json" },
          { type: "is-json", value: { type: "object" } },
          { type: "llm-rubric", value: "Is friendly." },
        ],
      },
    ]);
    expect(out.comment).toContain('hello: regex#3 ("/^hello/i")');
    expect(out.comment).toContain("hello: no-em-dash#8");
    expect(out.comment).toContain("hello: exit-code#9");
    expect(out.comment).toContain("trims whitespace for equals");
  });

  it("uses an exec provider when cases run a command", () => {
    const out = toPromptfooConfig({
      version: 1,
      name: "cmd",
      threshold: 0.8,
      run: { command: "node agent.js" },
      cases: [
        { id: "a", input: "q", assert: [{ type: "contains", value: "x" }] },
        { id: "b", input: "q", output: "fixed", assert: [] },
      ],
    });
    expect(out.providers).toEqual(["exec:node agent.js"]);
    expect(out.prompts).toEqual(["{{input}}"]);
    expect(out.defaultTest).toBeUndefined();
    expect(out.comment).toMatch(/fixed outputs are ignored under the exec provider for: b/);
    expect(out.comment).not.toMatch(/no promptfoo equivalent/);
  });
});
