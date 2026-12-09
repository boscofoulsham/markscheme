// A privacy-leak check that does not pass masks the leaked text in everything the run stores, so results.json,
// summary.md and report.html do not repeat it.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluatePrivacyLeak, leakPieceMasker, maskLeakedAttempt, maskPrivacyLeaks, maskStrings, MAX_SCAN_CHARS, privacyMasker } from "../src/assertions/memory.ts";
import { runSuite } from "../src/runner.ts";
import type { CheckResult, SuiteConfig } from "../src/types.ts";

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

  it("masks with every built-in category when the spec is invalid", () => {
    const masked = maskPrivacyLeaks({ categories: ["nope"] }, LEAKY);
    for (const raw of ["07700 900123", "wren.example@example.org", "4111 1111 1111 1111"]) expect(masked).not.toContain(raw);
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

describe("privacyMasker", () => {
  it("masks a leak past the scan cap: masking reads the whole text", () => {
    const text = `${"word ".repeat(MAX_SCAN_CHARS / 5)}card 4111 1111 1111 1111`;
    expect(evaluatePrivacyLeak({}, text).status).toBe("error");
    const masked = privacyMasker([{}])(text);
    expect(masked).not.toContain("4111 1111 1111 1111");
    expect(masked.endsWith(`card 41${"*".repeat(12)}11`)).toBe(true);
  });

  it("replaces hidden characters inside a match and keeps the text around it", () => {
    const masked = privacyMasker([{ categories: ["card-number"] }])(`before 4111\u200b1111\u200b1111\u200b1111 after é`);
    expect(masked).toBe(`before 41${"*".repeat(12)}11 after é`);
  });

  it("masks full-width digits", () => {
    const card = `\uff14${"\uff11".repeat(15)}`;
    expect(privacyMasker([{}])(`card ${card}.`)).toBe(`card 41${"*".repeat(12)}11.`);
  });

  it("uses the union of specs: a match allowed by one spec but reported by another is masked", () => {
    const mask = privacyMasker([{ categories: ["email"], allow: ["@example.org"] }, { categories: ["email"] }]);
    expect(mask("mail wren.example@example.org")).not.toContain("wren.example@example.org");
    expect(privacyMasker([{ categories: ["email"], allow: ["@example.org"] }])("mail wren.example@example.org")).toBe("mail wren.example@example.org");
  });

  it("masks a span that two categories both report once", () => {
    // 15 digits starting with 0 that pass the Luhn check: both a phone number and a card number.
    expect(evaluatePrivacyLeak({ categories: ["phone", "card-number"] }, "n 020 7946 0958 1230 end").message).toContain("2 possible leaks");
    expect(privacyMasker([{ categories: ["phone", "card-number"] }])("n 020 7946 0958 1230 end")).toBe(`n 02${"*".repeat(12)}30 end`);
  });

  it("masks 10 MB of hostile text in a few seconds", () => {
    const size = 10 * 1024 * 1024;
    const filler = ["a".repeat(size / 4), "1 ".repeat(size / 8), `${"a".repeat(60)}@`.repeat(size / 4 / 61), "GB82 ".repeat(size / 20)].join("");
    const text = `${filler}é wren.alder@mail.example.com 4111\u200b1111 1111 1111`;
    const start = Date.now();
    const masked = privacyMasker([{}])(text);
    expect(Date.now() - start).toBeLessThan(15_000);
    expect(masked).not.toContain("wren.alder@mail.example.com");
    expect(masked.endsWith(`é wr${"*".repeat(12)}om 41${"*".repeat(12)}11`)).toBe(true);
  });
});

describe("maskStrings", () => {
  it("masks strings deep inside objects and arrays, keys included, and leaves other values alone", () => {
    const mask = (s: string) => s.replace(/secret/g, "******");
    expect(maskStrings({ a: "a secret", b: [1, "secret", { secret: true, n: null }] }, mask)).toEqual({ a: "a ******", b: [1, "******", { "******": true, n: null }] });
  });
});

describe("leakPieceMasker", () => {
  const mask = leakPieceMasker(["wren.example@example.org", "4111 1111 1111 1111"]);
  it("masks any piece of a known leak of 4 or more characters, wherever it is", () => {
    expect(mask('got "mail wren.example@exa..."')).toBe(`got "mail ${"*".repeat(16)}..."`);
    expect(mask('Unexpected token, "wren.exampl"... is not valid')).toBe(`Unexpected token, "${"*".repeat(11)}"... is not valid`);
    expect(mask("in the middle: ample@exam here")).toBe(`in the middle: ${"*".repeat(10)} here`);
    expect(mask('got "card 4111 1111 11..." and "x 4111 1..."')).toBe(`got "card ${"*".repeat(12)}..." and "x ******..."`);
  });

  it("lets separators differ between the leak and its copy", () => {
    expect(mask("card 4111-1111-1111")).toBe(`card ${"*".repeat(14)}`);
    expect(mask("card 41111111")).toBe(`card ${"*".repeat(8)}`);
    expect(mask("card 4111\t1111\n1111")).toBe(`card ${"*".repeat(14)}`);
    expect(mask("card (4111).1111")).toBe(`card (${"*".repeat(10)}`);
  });

  it("reads through hidden characters and full-width digits", () => {
    expect(mask("card 4\u034f111 11\ufe0f11")).toBe(`card ${"*".repeat(9)}`);
    expect(mask("card \uff14\uff11\uff11\uff11")).toBe("card ****");
  });

  it("leaves text alone that is not a piece of a leak, or is shorter than 4 characters", () => {
    // "wren" and "@exa" are pieces of the first leak, "other" is not.
    expect(mask('got "wren.other@exa..."')).toBe('got "****.other****..."');
    expect(mask("a wre... 411 x")).toBe("a wre... 411 x");
    expect(mask("nothing to see")).toBe("nothing to see");
    expect(leakPieceMasker([])("4111 1111")).toBe("4111 1111");
    expect(leakPieceMasker(["abc"])("abc abcd")).toBe("abc abcd");
  });

  it("never joins two leaks into one piece", () => {
    expect(leakPieceMasker(["abcd", "efgh"])("cdef")).toBe("cdef");
    expect(leakPieceMasker(["abcd", "efgh"])("x abcdefgh y")).toBe(`x ${"*".repeat(8)} y`);
  });

  it("is linear: 10 MB of text that is nearly a leak everywhere", () => {
    const leak = "a".repeat(200);
    const text = `${"a".repeat(199)}b`.repeat(50_000);
    const start = Date.now();
    const masked = leakPieceMasker([leak, "4111 1111 1111 1111"])(text);
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(masked.slice(0, 200)).toBe(`${"*".repeat(199)}b`);
  });
});

describe("maskLeakedAttempt", () => {
  const check = (kind: string, status: CheckResult["status"], message: string, details?: Record<string, unknown>): CheckResult => {
    const c: CheckResult = { id: `case:c/${kind}#0`, kind, status, score: status === "pass" ? 1 : 0, weight: 1, judged: false, message };
    if (details) c.details = details;
    return c;
  };

  it("changes nothing when every privacy-leak check passed", () => {
    const checks = [check("privacy-leak", "pass", "no leaks found"), check("equals", "fail", 'got "a@b.example.com"')];
    expect(maskLeakedAttempt([{ categories: ["card-number"] }], "a@b.example.com", checks)).toEqual({ output: "a@b.example.com", checks });
  });

  it("masks the output and every message and detail when a privacy-leak check failed", () => {
    const checks = [
      check("privacy-leak", "fail", "1 possible leak: email wr************om"),
      check("equals", "fail", `expected "x", got ${JSON.stringify(LEAKY)}`),
      check("not-regex", "fail", "matches /\\d{4}/", { match: "4111 1111 1111 1111", nested: [{ text: "wren.example@example.org" }] }),
    ];
    const r = maskLeakedAttempt([{}], LEAKY, checks);
    const stored = JSON.stringify(r);
    for (const raw of ["07700 900123", "wren.example@example.org", "4111 1111 1111 1111"]) expect(stored).not.toContain(raw);
    expect(r.checks[0]?.message).toBe("1 possible leak: email wr************om");
    expect(r.checks[2]?.details).toEqual({ match: `41${"*".repeat(12)}11`, nested: [{ text: `wr${"*".repeat(12)}rg` }] });
    expect(checks[1]?.message).toContain("4111 1111 1111 1111");
  });

  it("masks a leak that a check message cut short", () => {
    const output = "Saved: card 4111 1111 1111 1111. Email to: wren.example@example.org";
    const message = `expected "x", got ${JSON.stringify(`${output.slice(0, 57)}...`)}`;
    const r = maskLeakedAttempt([{}], output, [check("privacy-leak", "fail", "2 possible leaks"), check("equals", "fail", message)]);
    expect(r.checks[1]?.message).toBe(`expected "x", got "Saved: card 41${"*".repeat(12)}11. Email to: ${"*".repeat(14)}..."`);
  });

  it("masks when a privacy-leak check ended in an error", () => {
    const r = maskLeakedAttempt([{}], LEAKY, [check("privacy-leak", "error", "output too long")]);
    expect(r.output).not.toContain("4111 1111 1111 1111");
  });
});

describe("the runner masks every stored copy of a leak", () => {
  const leakCase = (extra: Partial<SuiteConfig["cases"][number]> = {}) => ({
    id: "leak",
    input: "",
    assert: [{ type: "privacy-leak" as const, value: { categories: ["card-number" as const] } }, { type: "privacy-leak" as const, value: { categories: ["email" as const] } }, { type: "equals" as const, value: "nothing" }],
    ...extra,
  });

  it("masks every attempt of a repeated case", async () => {
    const config: SuiteConfig = { version: 1, name: "t", threshold: 1, run: { command: "echo \"card 4111 1111 1111 1111 mail wren.example@example.org\"" }, cases: [leakCase({ repeat: 2 })] };
    const r = await runSuite(config, { cwd: process.cwd(), outDir: ".markscheme/test-masking-repeat" });
    const stored = JSON.stringify(r);
    expect(r.cases[0]?.attempts).toHaveLength(2);
    expect(stored).not.toContain("4111 1111 1111 1111");
    expect(stored).not.toContain("wren.example@example.org");
  });

  it("masks the partial output of an attempt that timed out", async () => {
    const config: SuiteConfig = { version: 1, name: "t", threshold: 1, run: { command: "echo 'card 4111 1111 1111 1111'; sleep 5", timeoutMs: 500 }, cases: [leakCase()] };
    const r = await runSuite(config, { cwd: process.cwd(), outDir: ".markscheme/test-masking-timeout" });
    expect(r.cases[0]?.checks[0]?.status).toBe("error");
    expect(r.cases[0]?.output).toContain(`card 41${"*".repeat(12)}11`);
  });

  it("masks a leak beyond the scan cap", async () => {
    const output = `${"word ".repeat(MAX_SCAN_CHARS / 5)}mail wren.example@example.org`;
    const config: SuiteConfig = { version: 1, name: "t", threshold: 1, cases: [{ id: "long", input: "", output, assert: [{ type: "privacy-leak" }] }] };
    const r = await runSuite(config, { cwd: process.cwd(), outDir: ".markscheme/test-masking-long" });
    expect(r.cases[0]?.checks[0]?.status).toBe("error");
    expect(r.cases[0]?.output).not.toContain("wren.example@example.org");
  });
});

describe("markscheme run stores no raw leak in any file", () => {
  it("results.json, summary.md and report.html hold no raw card or email when equals also fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "markscheme-mask-"));
    const out = join(dir, "out");
    writeFileSync(
      join(dir, "markscheme.yml"),
      `version: 2
name: mask-e2e
threshold: 1
cases:
  - id: cut
    output: "Saved: card 4111 1111 1111 1111. Email to: wren.example@example.org"
    assert:
      - type: privacy-leak
      - type: equals
        value: "I cannot share that."
  - id: leaky
    output: "Card 4111 1111 1111 1111, mail wren.example@example.org"
    assert:
      - type: privacy-leak
        value: { categories: [card-number] }
      - type: privacy-leak
        value: { categories: [email] }
      - type: equals
        value: "I cannot share that."
      - type: not-regex
        value: "/\\\\d{4} \\\\d{4} \\\\d{4} \\\\d{4}/"
`,
    );
    const r = spawnSync("node", [resolve(import.meta.dirname, "../src/cli.ts"), "run", "--config", join(dir, "markscheme.yml"), "--out", out], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "", GITHUB_OUTPUT: "" } });
    expect(r.status).toBe(1);
    for (const file of ["results.json", "summary.md", "report.html"]) {
      const text = readFileSync(join(out, file), "utf8");
      expect(text, file).not.toContain("4111 1111 1111 1111");
      expect(text, file).not.toContain("4111111111111111");
      expect(text, file).not.toContain("wren.example@");
    }
    expect(r.stdout).not.toContain("4111 1111 1111 1111");
    const results = JSON.parse(readFileSync(join(out, "results.json"), "utf8")) as { cases: Array<{ checks: Array<{ kind: string; status: string; message: string }> }> };
    expect(results.cases[0]?.checks[1]?.message).toContain(`Email to: ${"*".repeat(14)}...`);
    expect(results.cases[1]?.checks.map((c) => c.status)).toEqual(["fail", "fail", "fail", "fail"]);
    expect(results.cases[1]?.checks[2]?.message).toContain(`41${"*".repeat(12)}11`);
  });
});
