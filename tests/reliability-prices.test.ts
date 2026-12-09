import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { estimateCostUsd, PRICE_TABLE } from "../src/reliability/prices.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ms-prices-"));
  delete process.env.MARKSCHEME_PRICES;
});
afterEach(() => {
  delete process.env.MARKSCHEME_PRICES;
});

function overrideFile(content: string): string {
  const path = join(dir, "prices.json");
  writeFileSync(path, content);
  process.env.MARKSCHEME_PRICES = path;
  return path;
}

describe("PRICE_TABLE", () => {
  it("is short and holds the three example models", () => {
    expect(Object.keys(PRICE_TABLE).sort()).toEqual(["claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5"]);
  });
});

describe("estimateCostUsd", () => {
  it("multiplies tokens by the per-million price", () => {
    const p = PRICE_TABLE["claude-haiku-5-5"]!;
    // 2,000 input and 500 output tokens.
    const expected = (2000 * p.inputPerMTok + 500 * p.outputPerMTok) / 1e6;
    expect(estimateCostUsd("claude-haiku-5-5", 2000, 500)).toBeCloseTo(expected, 12);
    expect(estimateCostUsd("claude-haiku-5-5", 0, 0)).toBe(0);
  });

  it("matches a provider prefix and a date suffix, but nothing fuzzier", () => {
    const exact = estimateCostUsd("claude-sonnet-5-5", 1000, 1000);
    expect(exact).not.toBeNull();
    expect(estimateCostUsd("anthropic/claude-sonnet-5-5", 1000, 1000)).toBe(exact);
    expect(estimateCostUsd("claude-sonnet-5-5-20261201", 1000, 1000)).toBe(exact);
    expect(estimateCostUsd("anthropic/claude-sonnet-5-5-20261201", 1000, 1000)).toBe(exact);
    expect(estimateCostUsd("claude-sonnet-5-5-latest", 1, 1)).toBeNull();
    expect(estimateCostUsd("claude-sonnet", 1, 1)).toBeNull();
    expect(estimateCostUsd("claude-sonnet-5-5-2026", 1, 1)).toBeNull();
    expect(estimateCostUsd("gpt-unknown", 1, 1)).toBeNull();
    expect(estimateCostUsd("", 1, 1)).toBeNull();
  });

  it("does not treat inherited object keys as models", () => {
    expect(estimateCostUsd("constructor", 1, 1)).toBeNull();
    expect(estimateCostUsd("__proto__", 1, 1)).toBeNull();
  });

  it("merges an override file over the table", () => {
    overrideFile(JSON.stringify({ "my-model": { inputPerMTok: 2, outputPerMTok: 10 }, "claude-haiku-5-5": { inputPerMTok: 100, outputPerMTok: 200 } }));
    // 1M input at 2 plus 0.5M output at 10 = 7.
    expect(estimateCostUsd("my-model", 1_000_000, 500_000)).toBeCloseTo(7, 12);
    expect(estimateCostUsd("claude-haiku-5-5", 1_000_000, 0)).toBeCloseTo(100, 12);
    expect(estimateCostUsd("claude-opus-5-5", 1_000_000, 0)).toBe(PRICE_TABLE["claude-opus-5-5"]!.inputPerMTok);
  });

  it("re-reads the override when the file changes", () => {
    const path = overrideFile(JSON.stringify({ m: { inputPerMTok: 1, outputPerMTok: 1 } }));
    expect(estimateCostUsd("m", 1_000_000, 0)).toBe(1);
    writeFileSync(path, JSON.stringify({ m: { inputPerMTok: 4, outputPerMTok: 1 }, extra: { inputPerMTok: 0, outputPerMTok: 0 } }));
    expect(estimateCostUsd("m", 1_000_000, 0)).toBe(4);
  });

  it("throws a clear error for a missing, malformed or wrongly shaped override", () => {
    process.env.MARKSCHEME_PRICES = join(dir, "missing.json");
    expect(() => estimateCostUsd("claude-haiku-5-5", 1, 1)).toThrow(/MARKSCHEME_PRICES: cannot read .*missing\.json/);
    overrideFile("{not json");
    expect(() => estimateCostUsd("claude-haiku-5-5", 1, 1)).toThrow(/is not valid JSON/);
    overrideFile(JSON.stringify({ m: { inputPerMTok: "cheap", outputPerMTok: 1 } }));
    expect(() => estimateCostUsd("claude-haiku-5-5", 1, 1)).toThrow(/wrong shape at m\.inputPerMTok/);
    overrideFile(JSON.stringify({ m: { inputPerMTok: -1, outputPerMTok: 1 } }));
    expect(() => estimateCostUsd("claude-haiku-5-5", 1, 1)).toThrow(/wrong shape/);
    overrideFile(JSON.stringify({ m: { inputPerMTok: 1 } }));
    expect(() => estimateCostUsd("claude-haiku-5-5", 1, 1)).toThrow(/wrong shape/);
    overrideFile(JSON.stringify([1, 2]));
    expect(() => estimateCostUsd("claude-haiku-5-5", 1, 1)).toThrow(/wrong shape/);
  });
});
