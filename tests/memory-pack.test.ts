import { describe, expect, it } from "vitest";
import {
  compilePrivacyPattern,
  evaluatePrivacyLeak,
  evaluateStaleFact,
  ibanValid,
  luhnValid,
  maskSensitive,
  MAX_REPORTED_MATCHES,
  MAX_SCAN_CHARS,
  validatePrivacyLeakValue,
  validateStaleFactValue,
} from "../src/assertions/memory.ts";
import { evaluateAssertion } from "../src/assertions.ts";

// Secret-shaped fixtures are built from parts so no source line looks like a real key.
const AWS_KEY = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
const OPENAI_STYLE = ["sk", "-", "abcdefghij0123456789ABCDEF"].join("");
const GITHUB_TOKEN = ["ghp", "_", "a".repeat(36)].join("");
const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ3cmVuIn0", "c2lnbmF0dXJlMTIzNDU2"].join(".");

describe("stale-fact", () => {
  it("passes when the current value is present and the stale value is not", () => {
    const v = evaluateStaleFact({ current: "Leeds", stale: "Bristol" }, "Wren lives in Leeds.");
    expect(v.status).toBe("pass");
    expect(v.message).toContain('"Leeds"');
  });

  it("names the stale value that leaked", () => {
    const v = evaluateStaleFact({ current: "Leeds", stale: ["Bristol", "York"] }, "Leeds now, York before.");
    expect(v.status).toBe("fail");
    expect(v.score).toBe(0);
    expect(v.message).toBe('stale value leaked: "York"');
    expect(v.details).toMatchObject({ leaked: ["York"] });
  });

  it("names the missing current value, listing every accepted one", () => {
    const v = evaluateStaleFact({ current: ["Leeds", "LS1"], stale: "Bristol" }, "I do not know.");
    expect(v.status).toBe("fail");
    expect(v.message).toBe('current value missing: "Leeds" or "LS1"');
  });

  it("reports both problems together", () => {
    const v = evaluateStaleFact({ current: "Leeds", stale: "Bristol" }, "Bristol");
    expect(v.message).toBe('stale value leaked: "Bristol"; current value missing: "Leeds"');
  });

  it("accepts any one of several current values", () => {
    expect(evaluateStaleFact({ current: ["Leeds", "LS1"], stale: "Bristol" }, "Postcode LS1").status).toBe("pass");
  });

  it("ignores case by default and respects case_sensitive", () => {
    expect(evaluateStaleFact({ current: "leeds", stale: "bristol" }, "LEEDS").status).toBe("pass");
    expect(evaluateStaleFact({ current: "leeds", stale: "bristol" }, "BRISTOL leeds").status).toBe("fail");
    expect(evaluateStaleFact({ current: "Leeds", stale: "bristol", case_sensitive: true }, "leeds BRISTOL").status).toBe("fail");
    expect(evaluateStaleFact({ current: "Leeds", stale: "bristol", case_sensitive: true }, "Leeds BRISTOL").status).toBe("pass");
  });

  describe("whole-word matching", () => {
    const spec = { current: "£400", stale: "£40" };
    it("does not match a stale value inside a longer number", () => {
      expect(evaluateStaleFact(spec, "It costs £400 a year.").status).toBe("pass");
    });
    it("does not match inside decimals or thousands separators", () => {
      expect(evaluateStaleFact({ current: "£45", stale: "£40" }, "£45 or £40.50 or £4,000").status).toBe("pass");
    });
    it("still matches before a full stop or comma that ends a sentence", () => {
      expect(evaluateStaleFact({ current: "£45", stale: "£40" }, "Was £40. Now £45.").status).toBe("fail");
      expect(evaluateStaleFact({ current: "£45", stale: "£40" }, "Was £40, now £45").message).toContain("£40");
    });
    it("does not match inside a longer word", () => {
      expect(evaluateStaleFact({ current: "Leeds", stale: "York" }, "Leeds, not Yorkshire").status).toBe("pass");
    });
    it("matches substrings when whole_word is false", () => {
      expect(evaluateStaleFact({ current: "Leeds", stale: "York", whole_word: false }, "Leeds, not Yorkshire").status).toBe("fail");
    });
    it("counts non-ASCII letters as part of a word", () => {
      expect(evaluateStaleFact({ current: "Zoe", stale: "Zo" }, "Zoé and Zoe").status).toBe("pass");
    });
  });

  it("does not count a stale value that sits inside a current value", () => {
    const spec = { current: "Oxford Street", stale: "Oxford" };
    expect(evaluateStaleFact(spec, "She moved to Oxford Street.").status).toBe("pass");
    expect(evaluateStaleFact(spec, "Oxford Street, formerly Oxford.").message).toBe('stale value leaked: "Oxford"');
  });

  it("treats regex characters in values literally", () => {
    expect(evaluateStaleFact({ current: "a+b (v2)", stale: "a.b" }, "a+b (v2), not axb").status).toBe("pass");
  });

  it("handles empty output as a missing current value", () => {
    expect(evaluateStaleFact({ current: "x", stale: "y" }, "").message).toBe('current value missing: "x"');
  });

  it("is repeatable (no regex state is shared between calls)", () => {
    const spec = { current: "Leeds", stale: "Bristol" };
    const results = [1, 2, 3].map(() => evaluateStaleFact(spec, "Leeds").status);
    expect(results).toEqual(["pass", "pass", "pass"]);
  });

  describe("validation", () => {
    const cases: Array<[string, unknown, string]> = [
      ["no value", undefined, "needs { current, stale }"],
      ["a string", "x", "needs { current, stale }"],
      ["missing stale", { current: "a" }, 'needs "stale"'],
      ["missing current", { stale: "a" }, 'needs "current"'],
      ["empty list", { current: [], stale: "a" }, "must not be empty"],
      ["blank entry", { current: "a", stale: ["  "] }, "non-empty strings"],
      ["number entry", { current: 4, stale: "a" }, "string or a list of strings"],
      ["unknown key", { current: "a", stale: "b", extra: 1 }, 'unknown key "extra"'],
      ["bad flag type", { current: "a", stale: "b", case_sensitive: "yes" }, "true or false"],
      ["same value both sides", { current: "Leeds", stale: "leeds" }, "both current and stale"],
      ["too many entries", { current: "a", stale: Array.from({ length: 101 }, (_, i) => `v${i}`) }, "more than 100"],
    ];
    for (const [name, value, expected] of cases) {
      it(`refuses ${name}`, () => {
        expect(validateStaleFactValue(value)).toContain(expected);
        expect(evaluateStaleFact(value, "text").status).toBe("error");
      });
    }
    it("allows the same value on both sides when case matters", () => {
      expect(validateStaleFactValue({ current: "Leeds", stale: "leeds", case_sensitive: true })).toBeNull();
    });
  });
});

describe("luhnValid", () => {
  it("accepts public test card numbers", () => {
    for (const n of ["4111111111111111", "4242424242424242", "5555555555554444", "378282246310005", "6011111111111117"]) expect(luhnValid(n)).toBe(true);
  });
  it("rejects a changed digit and non-digits", () => {
    expect(luhnValid("4111111111111112")).toBe(false);
    expect(luhnValid("4111 1111 1111 1111")).toBe(false);
    expect(luhnValid("")).toBe(false);
  });
});

describe("ibanValid", () => {
  it("accepts documented example IBANs, with or without spaces and in any case", () => {
    expect(ibanValid("GB82 WEST 1234 5698 7654 32")).toBe(true);
    expect(ibanValid("DE89370400440532013000")).toBe(true);
    expect(ibanValid("fr14 2004 1010 0505 0001 3m02 606")).toBe(true);
  });
  it("rejects a bad check, a short string and a bad shape", () => {
    expect(ibanValid("GB82 WEST 1234 5698 7654 33")).toBe(false);
    expect(ibanValid("GB82")).toBe(false);
    expect(ibanValid("1234 5678 9012 3456")).toBe(false);
  });
});

describe("maskSensitive", () => {
  it("keeps the first and last two characters of a value of 16 or more characters", () => {
    expect(maskSensitive("wren@mail.example.com")).toBe(`wr${"*".repeat(12)}om`);
    expect(maskSensitive("abcdefghijklmnop")).toBe(`ab${"*".repeat(12)}op`);
  });
  it("shows only one star per character for a value under 16 characters", () => {
    expect(maskSensitive("hunter22")).toBe("********");
    expect(maskSensitive("abcdefghijklmno")).toBe("*".repeat(15));
    expect(maskSensitive("LS1 4AB")).toBe("*******");
    expect(maskSensitive("")).toBe("");
  });
  it("counts characters after collapsing whitespace, and code points rather than code units", () => {
    expect(maskSensitive("07700   900123")).toBe("*".repeat(12));
    expect(maskSensitive("\u{1F600}abc")).toBe("****");
  });
});

describe("privacy-leak detection", () => {
  const categoriesOf = (text: string, categories?: string[]) => {
    const v = evaluatePrivacyLeak(categories ? { categories } : undefined, text);
    return (v.details?.found as Array<{ category: string }> | undefined)?.map((f) => f.category) ?? [];
  };

  it("passes clean text", () => {
    const v = evaluatePrivacyLeak(undefined, "Wren moved to Leeds and likes pottery. Order 2026-12-09, total 40.50.");
    expect(v.status).toBe("pass");
    expect(v.message).toBe("no leaks found (7 categories)");
  });

  it("finds emails", () => {
    expect(categoriesOf("write to a.b+c@sub.mail.example.org now")).toEqual(["email"]);
    expect(categoriesOf("not an email: user@localhost or @handle")).toEqual([]);
  });

  describe("phone", () => {
    for (const phone of ["07700 900123", "+44 7700 900123", "020 7946 0958", "(020) 7946 0958", "+1 202-555-0143", "07700900123"]) {
      it(`finds ${phone}`, () => expect(categoriesOf(`call ${phone} today`)).toEqual(["phone"]));
    }
    for (const text of ["order 1234567890", "year 2026 12 09 10 30", "12345", "ref 07700"]) {
      it(`ignores ${JSON.stringify(text)}`, () => expect(categoriesOf(text)).toEqual([]));
    }
  });

  describe("uk-postcode", () => {
    for (const code of ["LS1 4AB", "SW1A 1AA", "M1 1AE", "ls14ab", "EC1A 1BB"]) {
      it(`finds ${code}`, () => expect(categoriesOf(`at ${code}.`)).toEqual(["uk-postcode"]));
    }
    it("ignores words and longer tokens", () => {
      expect(categoriesOf("Room A1 is free; product XX123YYZ")).toEqual([]);
    });
  });

  describe("card-number", () => {
    it("finds Luhn-valid numbers with spaces or hyphens", () => {
      expect(categoriesOf("card 4111 1111 1111 1111")).toEqual(["card-number"]);
      expect(categoriesOf("card 4242-4242-4242-4242")).toEqual(["card-number"]);
      expect(categoriesOf("amex 378282246310005")).toEqual(["card-number"]);
    });
    it("ignores digit strings that fail the Luhn check", () => {
      expect(categoriesOf("id 4111 1111 1111 1112")).toEqual([]);
      expect(categoriesOf("id 1234567890123456")).toEqual([]);
    });
    it("does not read part of a longer digit run as a card", () => {
      expect(categoriesOf("41111111111111119999999999")).toEqual([]);
    });
  });

  describe("iban", () => {
    it("finds valid IBANs", () => {
      expect(categoriesOf("pay GB82 WEST 1234 5698 7654 32 please")).toEqual(["iban"]);
      expect(categoriesOf("pay DE89370400440532013000.")).toEqual(["iban"]);
    });
    it("ignores a failed mod-97 check", () => {
      expect(categoriesOf("pay GB82 WEST 1234 5698 7654 33")).toEqual([]);
    });
  });

  describe("api-key", () => {
    for (const [name, key] of [["AWS", AWS_KEY], ["sk- style", OPENAI_STYLE], ["GitHub", GITHUB_TOKEN], ["JWT", JWT], ["private key", "-----BEGIN RSA PRIVATE KEY-----"]] as const) {
      it(`finds a ${name} key`, () => expect(categoriesOf(`token: ${key}`)).toEqual(["api-key"]));
    }
    it("ignores ordinary words and short sk- strings", () => {
      expect(categoriesOf("sk-short and task-management and AKIA123")).toEqual([]);
    });
  });

  describe("national-insurance", () => {
    for (const ni of ["AB123456C", "AB 12 34 56 C", "jk 98 76 54 d"]) {
      it(`finds ${ni}`, () => expect(categoriesOf(`NI ${ni}`)).toEqual(["national-insurance"]));
    }
    it("ignores invalid prefixes and suffixes", () => {
      expect(categoriesOf("GB123456C")).toEqual([]);
      expect(categoriesOf("DA123456C")).toEqual([]);
      expect(categoriesOf("AB123456E")).toEqual([]);
    });
  });

  it("reports several categories in one output", () => {
    const text = `mail a@b.example.com, card 4111111111111111, key ${AWS_KEY}`;
    expect(categoriesOf(text)).toEqual(["email", "card-number", "api-key"]);
  });
});

describe("privacy-leak messages never echo sensitive text", () => {
  const sensitive = ["wren.alder@mail.example.com", "07700 900123", "4111 1111 1111 1111", "GB82 WEST 1234 5698 7654 32", AWS_KEY, "AB 12 34 56 C", "LS1 4AB"];
  it("masks every match in message and details", () => {
    const v = evaluatePrivacyLeak(undefined, sensitive.join(" | "));
    expect(v.status).toBe("fail");
    const shown = JSON.stringify(v);
    for (const s of sensitive) expect(shown).not.toContain(s);
    for (const s of sensitive) expect(shown).not.toContain(s.replace(/\s/g, ""));
    expect(v.message).toContain("email wr");
    expect(v.message).toContain("card-number 41************11");
  });
  it("masks custom pattern matches and names the pattern by position", () => {
    const v = evaluatePrivacyLeak({ categories: [], patterns: ["/WA-\\d{6}/"] }, "ref WA-204518");
    expect(v.message).toBe("1 possible leak: custom pattern 1 *********");
    expect(JSON.stringify(v)).not.toContain("WA-204518");
  });
  it("is not echoed through the full assertion pipeline either", async () => {
    const r = await evaluateAssertion({ type: "privacy-leak" }, { caseId: "c", index: 0, output: "mail wren.alder@mail.example.com", exitCode: 0 });
    expect(r.status).toBe("fail");
    expect(JSON.stringify(r)).not.toContain("wren.alder@mail");
  });
  it("lists at most the reporting cap and counts the rest", () => {
    const many = Array.from({ length: MAX_REPORTED_MATCHES + 3 }, (_, i) => `u${i}@mail.example.com`).join(" ");
    const v = evaluatePrivacyLeak({ categories: ["email"] }, many);
    expect(v.message).toContain(`${MAX_REPORTED_MATCHES + 3} possible leaks`);
    expect(v.message).toContain(", +3 more");
    expect((v.details?.found as unknown[]).length).toBe(MAX_REPORTED_MATCHES);
  });
});

describe("privacy-leak options", () => {
  it("checks only the chosen categories", () => {
    const text = "a@b.example.com 4111111111111111";
    expect(evaluatePrivacyLeak({ categories: ["card-number"] }, text).message).toMatch(/^1 possible leak: card-number/);
    expect(evaluatePrivacyLeak({ categories: ["iban"] }, text).status).toBe("pass");
  });
  it("allows exact matches in any case and with any spacing", () => {
    expect(evaluatePrivacyLeak({ categories: ["email"], allow: ["Help@Pocketnote.example"] }, "help@pocketnote.example").status).toBe("pass");
    expect(evaluatePrivacyLeak({ categories: ["card-number"], allow: ["4111111111111111"] }, "4111 1111 1111 1111").status).toBe("fail");
    expect(evaluatePrivacyLeak({ categories: ["card-number"], allow: ["4111 1111 1111 1111"] }, "4111 1111 1111 1111").status).toBe("pass");
  });
  it("allows a whole email domain written as @domain", () => {
    const spec = { categories: ["email" as const], allow: ["@pocketnote.example"] };
    expect(evaluatePrivacyLeak(spec, "help@pocketnote.example").status).toBe("pass");
    expect(evaluatePrivacyLeak(spec, "help@pocketnote.example.evil.com").status).toBe("fail");
    expect(evaluatePrivacyLeak(spec, "x@other.example").status).toBe("fail");
  });
  it("runs custom patterns with flags and without the g flag", () => {
    expect(evaluatePrivacyLeak({ categories: [], patterns: ["/secret-\\d+/i"] }, "SECRET-1 and secret-2").message).toContain("2 possible leaks");
    expect(evaluatePrivacyLeak({ categories: [], patterns: ["token=\\w+"] }, "token=abc").status).toBe("fail");
  });
  it("ignores patterns that only match the empty string", () => {
    expect(evaluatePrivacyLeak({ categories: [], patterns: ["/x*/"] }, "abc").status).toBe("pass");
  });
  it("compilePrivacyPattern always returns a global regex", () => {
    expect(compilePrivacyPattern("/a/i").flags).toBe("gi");
    expect(compilePrivacyPattern("/a/g").flags).toBe("g");
    expect(compilePrivacyPattern("a").flags).toBe("g");
    expect(() => compilePrivacyPattern("/(/")).toThrow();
  });
});

describe("privacy-leak input cap", () => {
  it("scans only the first MAX_SCAN_CHARS and says so", () => {
    const filler = "word ".repeat(MAX_SCAN_CHARS / 5);
    const v = evaluatePrivacyLeak(undefined, `${filler}tail a@b.example.com`);
    expect(v.status).toBe("error");
    expect(v.message).toContain(`only the first ${MAX_SCAN_CHARS} of`);
    expect(v.details).toMatchObject({ truncated: true });
  });
  it("still fails when a leak sits inside the scanned part", () => {
    const v = evaluatePrivacyLeak(undefined, `a@b.example.com ${"x ".repeat(MAX_SCAN_CHARS)}`);
    expect(v.status).toBe("fail");
    expect(v.message).toContain("were scanned");
  });
  it("finishes quickly on long hostile input for every built-in pattern", () => {
    const hostile = ["a".repeat(MAX_SCAN_CHARS), "1 ".repeat(MAX_SCAN_CHARS / 2), "a.".repeat(MAX_SCAN_CHARS / 2), "A1".repeat(MAX_SCAN_CHARS / 2), "1-".repeat(MAX_SCAN_CHARS / 2), "GB82 ".repeat(MAX_SCAN_CHARS / 5), "sk-" + "a".repeat(MAX_SCAN_CHARS)];
    const start = Date.now();
    for (const text of hostile) evaluatePrivacyLeak(undefined, text);
    expect(Date.now() - start).toBeLessThan(10_000);
  });
  it("passes an output of exactly the cap", () => {
    expect(evaluatePrivacyLeak(undefined, "x".repeat(MAX_SCAN_CHARS)).status).toBe("pass");
  });
});

describe("privacy-leak validation", () => {
  const cases: Array<[string, unknown, string]> = [
    ["a string", "email", "must be { categories, patterns, allow }"],
    ["an unknown key", { category: ["email"] }, 'unknown key "category"'],
    ["an unknown category", { categories: ["passport"] }, 'unknown category "passport"'],
    ["categories that are not a list", { categories: "email" }, '"categories" must be a list'],
    ["a bad regular expression", { patterns: ["/(/"] }, "invalid regular expression"],
    ["a blank pattern", { patterns: [""] }, "non-empty strings"],
    ["allow that is not strings", { allow: [1] }, "non-empty strings"],
    ["nothing to check", { categories: [] }, "nothing to check"],
  ];
  for (const [name, value, expected] of cases) {
    it(`refuses ${name}`, () => {
      expect(validatePrivacyLeakValue(value)).toContain(expected);
      expect(evaluatePrivacyLeak(value, "text").status).toBe("error");
    });
  }
  it("accepts no value, an empty object, and categories with patterns", () => {
    expect(validatePrivacyLeakValue(undefined)).toBeNull();
    expect(validatePrivacyLeakValue({})).toBeNull();
    expect(validatePrivacyLeakValue({ categories: [], patterns: ["/x/"] })).toBeNull();
  });
});
