// v2.1 last review round: invisible characters that are not format characters, pieces of leaks in stored check
// messages, the stale-fact input cap, and the JSON Web Token pattern on long hostile runs.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluatePrivacyLeak,
  evaluateStaleFact,
  maskLeakedAttempt,
  MAX_LEAK_CHARS,
  MAX_SCAN_CHARS,
  normaliseForScan,
  normaliseValue,
  originalSpan,
  privacyMasker,
} from "../src/assertions/memory.ts";
import type { CheckResult } from "../src/types.ts";

const EMAIL = "wren.alder@mail.example.com";
const CARD = "4111 1111 1111 1111";
const MASKED_EMAIL = `wr${"*".repeat(12)}om`;
const MASKED_CARD = `41${"*".repeat(12)}11`;
const MB = 1024 * 1024;

/** Invisible characters that are not format characters (\p{Cf}), each with a name for the test title. */
const HIDDEN: Array<[string, string]> = [
  ["combining grapheme joiner U+034F", "\u034f"],
  ["variation selector U+FE0E", "\ufe0e"],
  ["variation selector U+FE0F", "\ufe0f"],
  ["variation selector supplement U+E0100", "\u{e0100}"],
  ["variation selector supplement U+E01EF", "\u{e01ef}"],
  ["Hangul filler U+3164", "\u3164"],
  ["Hangul choseong filler U+115F", "\u115f"],
  ["Hangul jungseong filler U+1160", "\u1160"],
  ["half-width Hangul filler U+FFA0", "\uffa0"],
];

const categoriesOf = (text: string): string[] =>
  ((evaluatePrivacyLeak(undefined, text).details?.found as Array<{ category: string }> | undefined) ?? []).map((f) => f.category);

describe("hidden characters that are not format characters", () => {
  for (const [name, ch] of HIDDEN) {
    describe(name, () => {
      it("does not hide a stale value", () => {
        const v = evaluateStaleFact({ current: "Leeds", stale: "Bristol" }, `Leeds, not Bris${ch}tol`);
        expect(v.status).toBe("fail");
        expect(v.message).toBe('stale value leaked: "Bristol"');
      });

      it("does not hide an email or a card number from privacy-leak", () => {
        expect(categoriesOf(`mail wren.alder${ch}@mail.example.com`)).toEqual(["email"]);
        expect(categoriesOf(`card 4${ch}111 1111 1111 1111`)).toEqual(["card-number"]);
      });

      it("is masked with the value it was inside", () => {
        const text = `mail wren.alder${ch}@mail.example.com card 4${ch}111 1111 1111 1111 end`;
        expect(privacyMasker([{}])(text)).toBe(`mail ${MASKED_EMAIL} card ${MASKED_CARD} end`);
      });
    });
  }

  it("does not keep a letter and its accent apart", () => {
    expect(evaluateStaleFact({ current: "Leeds", stale: "Zoë" }, "Leeds, Zoe\u034f\u0308").status).toBe("fail");
    expect(evaluateStaleFact({ current: "Leeds", stale: "Zoë" }, "Leeds, Zoe\u3164\u0308").status).toBe("fail");
    expect(normaliseValue("e\ufe0f\u0301")).toBe("é");
  });

  it("refuses a value made only of hidden characters", () => {
    expect(evaluateStaleFact({ current: "\u034f\u3164", stale: "a" }, "a").status).toBe("error");
  });

  it("maps a match back over the hidden characters inside it, and no further", () => {
    const original = `x 4\u034f111\u{e0100} y`;
    const scan = normaliseForScan(original);
    expect(scan.text).toBe("x 4111 y");
    // "4111" ends with the variation selector after its last digit (a surrogate pair), but not the space after it.
    expect(originalSpan(scan, 2, 6)).toEqual([2, 9]);
    expect(originalSpan(scan, 7, 8)).toEqual([10, 11]);
  });

  it("normalises in pieces exactly as the whole text would be normalised", () => {
    // Letters, digits, accents, every hidden character above, Hangul jamo that compose, half-width kana and sound
    // marks, Thai sara am, full-width digits and ligatures, in many mixes.
    const pool = ["a", "e", "4", " ", "é", "\u0301", "\u0308", "\u200b", "\u00ad", "\u1100", "\u1161", "\u11a8", "\uac00", "\u3131", "\u314f", "\u3133", "\uffa3", "\uff76", "\uff9e", "\u0e01", "\u0e33", "\uff14", "\ufb01", "\u212b", ...HIDDEN.map(([, ch]) => ch)];
    let seed = 7;
    const nextIndex = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let round = 0; round < 20_000; round++) {
      let text = "";
      for (let i = 0, len = 1 + nextIndex(8); i < len; i++) text += pool[nextIndex(pool.length)];
      expect(normaliseForScan(text).text, JSON.stringify(text)).toBe(normaliseValue(text));
    }
  });
});

describe("stale-fact input cap", () => {
  it("still fails on a stale value in the scanned part, and says the output was cut", () => {
    const v = evaluateStaleFact({ current: "Leeds", stale: "Bristol" }, `Bristol ${"x".repeat(MAX_SCAN_CHARS)}`);
    expect(v.status).toBe("fail");
    expect(v.message).toBe(`stale value leaked: "Bristol"; current value missing: "Leeds" (only the first ${MAX_SCAN_CHARS} of ${MAX_SCAN_CHARS + 8} characters were scanned)`);
  });

  it("reports an error, not a pass, when no stale value is in the scanned part", () => {
    const output = `Leeds ${"x".repeat(MAX_SCAN_CHARS)} Bristol`;
    const v = evaluateStaleFact({ current: "Leeds", stale: "Bristol" }, output);
    expect(v.status).toBe("error");
    expect(v.message).toBe(
      `no stale value in the scanned part (mentions the current value "Leeds"), but the output was too long to scan fully (only the first ${MAX_SCAN_CHARS} of ${output.length} characters were scanned)`,
    );
    expect(v.details).toMatchObject({ scanned_chars: MAX_SCAN_CHARS, truncated: true });
  });

  it("passes an output of exactly the cap", () => {
    expect(evaluateStaleFact({ current: "Leeds", stale: "Bristol" }, `Leeds${" ".repeat(MAX_SCAN_CHARS - 5)}`).status).toBe("pass");
  });

  it("is quick and small on 10 MB of one digit with current \"5\" and whole_word false", () => {
    const output = "5".repeat(10 * MB);
    const heapBefore = process.memoryUsage().heapUsed;
    const start = Date.now();
    expect(evaluateStaleFact({ current: "5", stale: "6", whole_word: false }, output).status).toBe("error");
    expect(evaluateStaleFact({ current: "55555", stale: "5", whole_word: false }, output).status).toBe("error");
    expect(evaluateStaleFact({ current: "5", stale: "55", whole_word: false }, output).status).toBe("fail");
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(200 * MB);
  });

  it("is quick and small with 20 overlapping current values on 2.5 MB", () => {
    const current = Array.from({ length: 20 }, (_, i) => "a".repeat(i + 2));
    const output = "a".repeat(2.5 * MB);
    const heapBefore = process.memoryUsage().heapUsed;
    const start = Date.now();
    // "a" lies inside a current match everywhere, so every stale match in the scanned part has to be checked.
    expect(evaluateStaleFact({ current, stale: "a", whole_word: false }, output).status).toBe("error");
    expect(evaluateStaleFact({ current, stale: ["b", "a".repeat(30)], whole_word: false }, output).status).toBe("fail");
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(200 * MB);
  });

  it("stays within the bound with 100 long current values and 100 stale values that all match everywhere", () => {
    const current = Array.from({ length: 100 }, (_, i) => "a".repeat(101 + i));
    const stale = Array.from({ length: 100 }, (_, i) => "a".repeat(i + 1));
    const start = Date.now();
    // Every stale match lies inside a current match, so every one is checked.
    expect(evaluateStaleFact({ current, stale, whole_word: false }, "a".repeat(MAX_SCAN_CHARS)).status).toBe("pass");
    expect(Date.now() - start).toBeLessThan(10_000);
  });
});

describe("JSON Web Tokens and long runs", () => {
  const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ3cmVuIn0", "c2lnbmF0dXJlLXZhbHVl"].join(".");

  it("finds a token after a space, a colon or a quote, but not inside a longer run", () => {
    expect(categoriesOf(`token ${jwt}`)).toEqual(["api-key"]);
    expect(categoriesOf(`"auth":"${jwt}"`)).toEqual(["api-key"]);
    expect(categoriesOf(`x-${jwt}`)).toEqual([]);
  });

  it("masks 10 MB of \"-eyJ\" and one email within the bound", () => {
    const text = `${"-eyJ".repeat((10 * MB) / 4)} ${EMAIL}`;
    const start = Date.now();
    const masked = privacyMasker([{}])(text);
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(masked.endsWith(` ${MASKED_EMAIL}`)).toBe(true);
    // The email is past the scan cap, so the check reports an error rather than a pass.
    expect(evaluatePrivacyLeak({}, text).status).toBe("error");
    expect(Date.now() - start).toBeLessThan(10_000);
  });
});

describe("detector nits", () => {
  it("masks the whole of an email with non-ASCII letters", () => {
    expect(privacyMasker([{}])("mail wrén.alder@mail.example.com.")).toBe(`mail ${MASKED_EMAIL}.`);
    expect(privacyMasker([{}])("mail zoë@exämple.com now")).toBe(`mail ${"*".repeat(15)} now`);
  });

  it("finds card numbers separated by tabs, but not by \"/\" or \"_\" (a documented gap)", () => {
    expect(categoriesOf("card 4111\t1111\t1111\t1111")).toEqual(["card-number"]);
    expect(categoriesOf("card 4111/1111/1111/1111")).toEqual([]);
    expect(categoriesOf("card 4111_1111_1111_1111")).toEqual([]);
  });
});

describe("maskLeakedAttempt with pieces of leaks", () => {
  const check = (kind: string, status: CheckResult["status"], message: string, details?: Record<string, unknown>): CheckResult => {
    const c: CheckResult = { id: `case:c/${kind}#0`, kind, status, score: status === "pass" ? 1 : 0, weight: 1, judged: false, message };
    if (details) c.details = details;
    return c;
  };

  it("masks pieces in messages and details of passing and failing checks, but leaves privacy-leak checks as they are", () => {
    const output = `card ${CARD} mail ${EMAIL}`;
    const checks = [
      check("privacy-leak", "fail", `2 possible leaks: card-number ${MASKED_CARD}, email ${MASKED_EMAIL}`),
      check("regex", "pass", "matches /1111 1111 1111/", { match: "1111 1111 1111" }),
      check("is-json", "fail", `is not valid JSON: Unexpected token 'c', "card 4111 "... is not valid JSON`),
      check("not-regex", "fail", 'matches /card \\d{4}/: "card 4111"', { match: "card 4111", deep: [{ text: "alder@ma" }] }),
    ];
    const r = maskLeakedAttempt([{}], output, checks);
    expect(r.output).toBe(`card ${MASKED_CARD} **** ${MASKED_EMAIL}`);
    expect(r.checks[0]).toEqual(checks[0]);
    expect(r.checks[1]).toMatchObject({ status: "pass", message: `matches /${"*".repeat(14)}/`, details: { match: "*".repeat(14) } });
    expect(r.checks[2]?.message).toBe(`is not valid JSON: Unexpected token 'c', "card **** "... is not valid JSON`);
    expect(r.checks[3]?.details).toEqual({ match: "card ****", deep: [{ text: "*".repeat(8) }] });
  });

  it("hides the messages of other checks when the leaks are too long to track", () => {
    const output = Array.from({ length: 10_000 }, (_, i) => `person${i}@mail.example.com`).join(" ");
    expect(output.length).toBeGreaterThan(MAX_LEAK_CHARS);
    const checks = [check("privacy-leak", "fail", "10000 possible leaks"), check("equals", "fail", `got "person0@mail..."`, { a: 1 })];
    const r = maskLeakedAttempt([{}], output, checks);
    expect(r.checks[1]).toEqual({ ...checks[1], message: `message hidden: the output holds more than ${MAX_LEAK_CHARS} characters of possible leaks`, details: undefined });
    expect(r.checks[1]).not.toHaveProperty("details");
    expect(r.output).not.toContain("person0@");
    expect(r.output).not.toContain("person9999@");
  });
});

describe("markscheme run stores no piece of a leak", () => {
  /**
   * Every stretch of `size` characters of a leak, with separators removed, as it could appear in a stored file.
   * (Shorter pieces of the email, such as "exampl", are in the report's own text.)
   */
  const piecesOf = (leak: string, size: number): string[] => {
    const compact = leak.replace(/[\s.()-]/g, "");
    return Array.from({ length: compact.length - size + 1 }, (_, i) => compact.slice(i, i + size));
  };
  const compactOf = (text: string): string => text.replace(/[\s.()-]/g, "");

  it("results.json, summary.md and report.html hold no piece of the email or card", () => {
    const dir = mkdtempSync(join(tmpdir(), "markscheme-pieces-"));
    const out = join(dir, "out");
    writeFileSync(
      join(dir, "markscheme.yml"),
      `version: 2
name: pieces-e2e
threshold: 1
cases:
  - id: is-json
    output: "${EMAIL} is the contact"
    assert:
      - type: privacy-leak
      - type: is-json
  - id: equals-json
    output: '{"contact": ${EMAIL}}'
    assert:
      - type: privacy-leak
      - type: equals
        value: { contact: none }
  - id: regexes
    output: "card is ${CARD} ok"
    assert:
      - type: privacy-leak
      - type: not-regex
        value: "/card is \\\\d{4} \\\\d{4}/"
      - type: regex
        value: "/\\\\d{4} \\\\d{4} \\\\d{4}/"
      - type: max-length
        value: 1000
  - id: hidden
    output: "mail wren.alder\\uFE0E@mail.example.com card 4\\u034F111 1111 1111 1111 and wr\\u3164en.alder"
    assert:
      - type: privacy-leak
      - type: equals
        value: nothing
`,
    );
    const r = spawnSync("node", [resolve(import.meta.dirname, "../src/cli.ts"), "run", "--config", join(dir, "markscheme.yml"), "--out", out], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_STEP_SUMMARY: "", GITHUB_OUTPUT: "" },
    });
    expect(r.status).toBe(1);
    for (const file of ["results.json", "summary.md", "report.html"]) {
      const text = readFileSync(join(out, file), "utf8");
      const scanned = compactOf(normaliseValue(text));
      for (const piece of [...piecesOf(EMAIL, 8), ...piecesOf(CARD, 6)]) expect(scanned, `${file} holds ${piece}`).not.toContain(piece);
    }
    expect(compactOf(normaliseValue(r.stdout))).not.toContain("411111");
    const results = JSON.parse(readFileSync(join(out, "results.json"), "utf8")) as { cases: Array<{ checks: Array<{ kind: string; status: string; message: string }> }> };
    expect(results.cases.map((c) => c.checks.map((k) => k.status))).toEqual([
      ["fail", "fail"],
      ["fail", "fail"],
      ["fail", "fail", "pass", "pass"],
      ["fail", "fail"],
    ]);
    expect(results.cases[0]?.checks[1]?.message).toBe(`is not valid JSON: Unexpected token 'w', "${"*".repeat(10)}"... is not valid JSON`);
    expect(results.cases[0]?.checks[0]?.message).toBe(`1 possible leak: email ${MASKED_EMAIL}`);
  });
});

describe("documented gaps stay as documented", () => {
  it("does not undo look-alike letters, added accents or digits from other scripts", () => {
    expect(evaluateStaleFact({ current: "Leeds", stale: "Bristol" }, "Leeds, Вristol").status).toBe("pass");
    expect(evaluateStaleFact({ current: "Leeds", stale: "Bristol" }, "Leeds, Brìstol").status).toBe("pass");
    expect(categoriesOf("card 4̀111 1111 1111 1111")).toEqual([]);
    expect(categoriesOf("card ٤١١١ ١١١١ ١١١١ ١١١١")).toEqual([]);
  });

  it("does not find card numbers with two spaces between groups", () => {
    expect(categoriesOf("card 4111  1111  1111  1111")).toEqual([]);
  });

  it("stars ordinary words that are pieces of a leak", () => {
    const r = maskLeakedAttempt([{}], `mail ${EMAIL}`, [
      { id: "a", kind: "privacy-leak", status: "fail", score: 0, weight: 1, judged: false, message: "1 possible leak" },
    ]);
    expect(r.output).toBe(`**** ${MASKED_EMAIL}`);
  });
});
