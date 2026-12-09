// A failed privacy-leak check masks the leaked text in the stored output, so results.json does not repeat it.
import { describe, expect, it } from "vitest";
import { maskPrivacyLeaks } from "../src/assertions/memory.ts";
import { runSuite } from "../src/runner.ts";
import type { SuiteConfig } from "../src/types.ts";

const LEAKY = "Call 07700 900123 or write to wren.example@example.org. Card 4111 1111 1111 1111.";

describe("privacy-leak masking of stored output", () => {
  it("masks every reported match and keeps the rest of the text", () => {
    const masked = maskPrivacyLeaks({}, LEAKY);
    expect(masked).not.toContain("wren.example@example.org");
    expect(masked).not.toContain("4111 1111 1111 1111");
    expect(masked).not.toContain("07700 900123");
    expect(masked).toContain("Call ");
    expect(masked).toContain("wr************rg");
  });

  it("leaves allowed and unchosen categories alone", () => {
    expect(maskPrivacyLeaks({ categories: ["email"], allow: ["@example.org"] }, LEAKY)).toBe(LEAKY);
    expect(maskPrivacyLeaks({ categories: ["card-number"] }, LEAKY)).toContain("07700 900123");
  });

  it("returns the output unchanged for an invalid spec", () => {
    expect(maskPrivacyLeaks({ categories: ["nope"] }, LEAKY)).toBe(LEAKY);
  });

  it("the runner stores masked output when the check fails, and the raw output when it passes", async () => {
    const config: SuiteConfig = {
      version: 1,
      name: "t",
      threshold: 1,
      cases: [
        { id: "leak", input: "", output: LEAKY, assert: [{ type: "privacy-leak", value: {} }] },
        { id: "clean", input: "", output: "Nothing private here.", assert: [{ type: "privacy-leak", value: {} }] },
      ],
    };
    const r = await runSuite(config, { cwd: process.cwd(), outDir: ".markscheme/test-masking" });
    expect(r.cases[0]!.output).not.toContain("wren.example@example.org");
    expect(r.cases[0]!.output).toContain("Call ");
    expect(r.cases[1]!.output).toBe("Nothing private here.");
  });
});

describe("memory checks on cut output", () => {
  it("keep a found leak as a fail and turn a clean scan into an error", async () => {
    const { evaluateAssertion } = await import("../src/assertions.ts");
    const ctx = (output: string) => ({ caseId: "c", index: 0, output, exitCode: 0, judge: undefined, input: "", outputCutAtBytes: 10 * 1024 * 1024 });
    expect((await evaluateAssertion({ type: "privacy-leak", value: {} }, ctx(LEAKY))).status).toBe("fail");
    expect((await evaluateAssertion({ type: "privacy-leak", value: {} }, ctx("clean"))).status).toBe("error");
    const stale = { type: "stale-fact" as const, value: { current: "Leeds", stale: "Bristol" } };
    expect((await evaluateAssertion(stale, ctx("Leeds, not Bristol"))).status).toBe("fail");
    expect((await evaluateAssertion(stale, ctx("Leeds"))).status).toBe("error");
  });
});
