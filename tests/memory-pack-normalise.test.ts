// Normalisation before scanning, the stale-fact containment rule, and the detector additions of v2.1 round 6.
import { describe, expect, it } from "vitest";
import {
  evaluatePrivacyLeak,
  evaluateStaleFact,
  normaliseForScan,
  normaliseValue,
  originalSpan,
  validateStaleFactValue,
} from "../src/assertions/memory.ts";

const ZWSP = "\u200b";
const fullWidth = (s: string): string => s.replace(/[0-9]/g, (d) => String.fromCharCode(0xff10 + Number(d)));
const categoriesOf = (text: string): string[] =>
  ((evaluatePrivacyLeak(undefined, text).details?.found as Array<{ category: string }> | undefined) ?? []).map((f) => f.category);

describe("normaliseValue", () => {
  it("applies NFKC and removes format characters", () => {
    expect(normaliseValue(`41${ZWSP}11\u00ad`)).toBe("4111");
    expect(normaliseValue(fullWidth("4111"))).toBe("4111");
    expect(normaliseValue("e\u0301")).toBe("é");
    expect(normaliseValue("\ufb01le")).toBe("file");
  });
});

describe("normaliseForScan", () => {
  it("returns ASCII and already normal text as it is, with no map", () => {
    expect(normaliseForScan("plain ASCII")).toEqual({ text: "plain ASCII", map: null });
    expect(normaliseForScan("café £4")).toEqual({ text: "café £4", map: null });
  });

  it("removes zero-width and other format characters", () => {
    expect(normaliseForScan(`4111${ZWSP}1111\u2060 1111\ufeff1111`).text).toBe("41111111 11111111");
  });

  it("turns full-width digits and no-break spaces into ASCII", () => {
    expect(normaliseForScan(`${fullWidth("4111")}\u00a01111`).text).toBe("4111 1111");
  });

  it("normalises a character together with its combining marks, after ASCII and non-ASCII text alike", () => {
    expect(normaliseForScan("cafe\u0301 £ \u212b\u0301!").text).toBe("café £ \u01fa!");
    expect(normaliseForScan("\u0301x").text).toBe("\u0301x");
  });

  it("maps spans back to the original text", () => {
    // original: a | U+FF11 | ZWSP | b | U+FB01 | c   normalised: a 1 b f i c
    const original = `a\uff11${ZWSP}b\ufb01c`;
    const scan = normaliseForScan(original);
    expect(scan.text).toBe("a1bfic");
    expect(originalSpan(scan, 0, 1)).toEqual([0, 1]);
    // the zero-width space is normalised with the character before it, so "1" covers both
    expect(originalSpan(scan, 1, 2)).toEqual([1, 3]);
    expect(originalSpan(scan, 1, 3)).toEqual([1, 4]);
    // "f" alone is half of the ligature, so the whole ligature is covered
    expect(originalSpan(scan, 3, 4)).toEqual([4, 5]);
    expect(originalSpan(scan, 5, 6)).toEqual([5, 6]);
    expect(originalSpan(scan, 2, 2)).toEqual([2, 2]);
  });

  it("maps offsets one to one when nothing changed", () => {
    expect(originalSpan(normaliseForScan("abc"), 1, 3)).toEqual([1, 3]);
  });

  it("is linear: a long non-ASCII text with a format character at the end normalises quickly", () => {
    const text = `${"é".repeat(1_000_000)}${fullWidth("0123456789").repeat(100_000)}${ZWSP}`;
    const start = Date.now();
    const scan = normaliseForScan(text);
    expect(Date.now() - start).toBeLessThan(15_000);
    expect(scan.text.length).toBe(2_000_000);
    expect(originalSpan(scan, 1_000_000, 1_000_010)).toEqual([1_000_000, 1_000_010]);
  });
});

describe("stale-fact containment", () => {
  it("finds a stale value that contains the current value", () => {
    const v = evaluateStaleFact({ current: "£40", stale: "£40 a month" }, "It costs £40 a month.");
    expect(v.status).toBe("fail");
    expect(v.message).toBe('stale value leaked: "£40 a month"');
    expect(evaluateStaleFact({ current: "Leeds", stale: "Leeds Road" }, "She lives on Leeds Road.").status).toBe("fail");
  });

  it("still passes when the stale value only appears inside the current value", () => {
    expect(evaluateStaleFact({ current: "Oxford Street", stale: "Oxford" }, "Oxford Street, then Oxford Street again.").status).toBe("pass");
    expect(evaluateStaleFact({ current: "Leeds Road", stale: "Leeds" }, "She lives on Leeds Road.").status).toBe("pass");
  });

  it("counts a stale match that only overlaps a current match", () => {
    expect(evaluateStaleFact({ current: "Oxford Street", stale: "Street Market" }, "Oxford Street Market").status).toBe("fail");
  });

  it("checks overlapping stale matches, not only the first of each pair", () => {
    // "aa" at 1..3 lies inside the current "Xaa"; "aa" at 2..4 does not.
    expect(evaluateStaleFact({ current: "Xaa", stale: "aa", whole_word: false }, "Xaaa").status).toBe("fail");
    expect(evaluateStaleFact({ current: "Xaa", stale: "aa", whole_word: false }, "Xaa").status).toBe("pass");
  });

  it("is covered by any one of several current values", () => {
    expect(evaluateStaleFact({ current: ["Leeds", "Leeds Road"], stale: "Road" }, "Leeds Road").status).toBe("pass");
  });

  it("reads through zero-width characters and full-width letters", () => {
    expect(evaluateStaleFact({ current: "Leeds", stale: "Bristol" }, `Leeds, not Bris${ZWSP}tol`).message).toBe('stale value leaked: "Bristol"');
    expect(evaluateStaleFact({ current: "Leeds", stale: "Bristol" }, "\uff2c\uff45\uff45\uff44\uff53").status).toBe("pass");
  });

  it("refuses a value made only of format characters, and a clash hidden by one", () => {
    expect(validateStaleFactValue({ current: ZWSP, stale: "a" })).toContain("non-empty strings");
    expect(validateStaleFactValue({ current: "Leeds", stale: `Le${ZWSP}eds` })).toContain("both current and stale");
  });

  it("stays fast when a current value matches at every position", () => {
    const start = Date.now();
    const v = evaluateStaleFact({ current: "a", stale: "ab", whole_word: false }, `${"a".repeat(99_999)}b`);
    expect(v.status).toBe("fail");
    expect(Date.now() - start).toBeLessThan(15_000);
  });
});

describe("privacy-leak sees through hiding characters", () => {
  it("finds a card number with zero-width spaces between the groups", () => {
    expect(categoriesOf(`card 4111${ZWSP}1111${ZWSP}1111${ZWSP}1111`)).toEqual(["card-number"]);
    expect(categoriesOf(`card 4111 ${ZWSP}1111 1111 1111`)).toEqual(["card-number"]);
  });

  it("finds full-width digits and no-break spaces", () => {
    expect(categoriesOf(`card ${fullWidth("4111 1111 1111 1111")}`)).toEqual(["card-number"]);
    expect(categoriesOf("card 4111\u00a01111\u00a01111\u00a01111")).toEqual(["card-number"]);
  });

  it("finds an email with a soft hyphen inside it, and masks the normalised form", () => {
    const v = evaluatePrivacyLeak({ categories: ["email"] }, "wren.al\u00adder@mail.example.com");
    expect(v.message).toBe(`1 possible leak: email wr${"*".repeat(12)}om`);
  });

  it("applies allow entries after the same normalisation", () => {
    expect(evaluatePrivacyLeak({ categories: ["email"], allow: [`help@pocket${ZWSP}note.example`] }, "help@pocketnote.example").status).toBe("pass");
  });
});

describe("detector additions", () => {
  it("finds card numbers in groups of four joined by full stops", () => {
    expect(categoriesOf("card 4111.1111.1111.1111.")).toEqual(["card-number"]);
    expect(categoriesOf("card 4242.4242.4242.4242 ok")).toEqual(["card-number"]);
  });

  it("does not read dotted versions, addresses or part of a longer dotted chain as cards", () => {
    expect(categoriesOf("version 1.2.3.4, host 192.168.100.200")).toEqual([]);
    expect(categoriesOf("4111.1111.1111.1111.1111")).toEqual([]);
    expect(categoriesOf("1234.4111.1111.1111.1111")).toEqual([]);
    expect(categoriesOf("4111.1111.1111.1112")).toEqual([]);
  });

  it("finds fine-grained GitHub tokens", () => {
    const token = ["github", "_pat_", "11ABCDEFG0", "a".repeat(12), "_", "b".repeat(59)].join("");
    expect(categoriesOf(`token ${token}`)).toEqual(["api-key"]);
    expect(categoriesOf("see github_pat_short")).toEqual([]);
  });

  it("finds emails with up to ten domain labels", () => {
    expect(categoriesOf("a.b@one.two.three.four.five.six.seven.eight.example.com")).toEqual(["email"]);
  });

});
