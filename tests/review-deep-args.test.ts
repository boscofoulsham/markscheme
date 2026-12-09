// Review items render tool arguments from untrusted traces; deeply nested arguments must not overflow the stack.
import { describe, expect, it } from "vitest";
import { itemsFromTraces } from "../src/review/items.ts";
import type { Trace } from "../src/types.ts";

describe("review items with deeply nested tool arguments", () => {
  it("renders a trace whose arguments nest 200,000 levels deep without throwing", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 200_000; i++) deep = { a: deep };
    const trace: Trace = {
      id: "t1",
      format: "otel-genai",
      spans: [{ id: "s1", kind: "tool", name: "execute_tool search", startMs: null, endMs: null, tool: { name: "search", args: deep } }],
    };
    expect(() => itemsFromTraces([trace])).not.toThrow();
  });
});
