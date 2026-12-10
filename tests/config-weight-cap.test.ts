// Suite weights share compare's cap, so every results file markscheme writes can be compared.
import { describe, expect, it } from "vitest";
import { ConfigError, parseSuite } from "../src/config.ts";

const suite = (weight: number) => `cases:\n  - id: c\n    output: hi\n    assert:\n      - { type: contains, value: hi, weight: ${weight} }\n`;

describe("assertion weight cap", () => {
  it("accepts weights from 0 to 1000000", () => {
    expect(parseSuite(suite(0), process.cwd()).cases[0]!.assert[0]!.weight).toBe(0);
    expect(parseSuite(suite(1_000_000), process.cwd()).cases[0]!.assert[0]!.weight).toBe(1_000_000);
  });

  it("refuses a weight above 1000000", () => {
    expect(() => parseSuite(suite(1_000_001), process.cwd())).toThrow(ConfigError);
    try {
      parseSuite(suite(1e308), process.cwd());
    } catch (err) {
      expect((err as ConfigError).issues.join("\n")).toMatch(/must be 1000000 or less/);
    }
  });
});
