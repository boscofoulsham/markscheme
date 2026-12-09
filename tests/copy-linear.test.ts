// The copy checks scan agent output (no-em-dash, british-english), so they must stay linear in its length.
// Each linear span finder is compared with the regular expression it replaced on many random strings, and timed
// on inputs that made the old expressions take tens of seconds or more.

import { describe, expect, it } from "vitest";
import {
  emailSpans,
  findAmericanSpellings,
  findEmDashes,
  htmlCommentSpans,
  inlineCodeSpans,
  linkDestinationSpans,
  referenceDefinitionSpans,
  splitSentences,
  unwrapLinks,
  type Span,
} from "../src/copy/checks.ts";

/** Spans of every match (or of one group, using the d flag for its exact indices) of the old regular expressions. */
function regexSpans(text: string, re: RegExp, group = 0): Span[] {
  return [...text.matchAll(re)].map((m): Span => {
    if (group === 0) return [m.index, m.index + m[0].length];
    const span = m.indices?.[group];
    if (span === undefined) throw new Error("the pattern needs the d flag");
    return span;
  });
}

const OLD = {
  comments: /<!--[\s\S]*?-->/g,
  inlineCode: /(`+)(?!`)(?:[^\n]|\n(?![ \t]*\n))*?[^`]\1(?!`)/g,
  linkDestination: /\]\(([^)\s]*(?:\s+"[^"]*")?)\)/dg,
  referenceDefinition: /^ {0,3}\[[^\]]+\]:\s*\S+.*$/gm,
  email: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g,
  link: /!?\[([^\]]*)\]\([^)]*\)/g,
};

/** Mulberry32: a small seeded generator, so the random strings are the same on every run. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomStrings(alphabet: string[], count: number, maxLength: number, seed: number): string[] {
  const next = seeded(seed);
  return Array.from({ length: count }, () => {
    const length = Math.floor(next() * maxLength);
    return Array.from({ length }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
  });
}

const RANDOM_COUNT = 4000;

describe("linear span finders match the regular expressions they replace", () => {
  it("htmlCommentSpans", () => {
    for (const s of randomStrings(["<", "!", "-", "-", ">", "a", "\n"], RANDOM_COUNT, 30, 1)) {
      expect(htmlCommentSpans(s), JSON.stringify(s)).toEqual(regexSpans(s, OLD.comments));
    }
  });

  it("inlineCodeSpans, including shorter openers inside an unclosed run and paragraph breaks", () => {
    for (const s of randomStrings(["`", "`", "`", "a", " ", "\n", "\t"], RANDOM_COUNT, 30, 2)) {
      expect(inlineCodeSpans(s), JSON.stringify(s)).toEqual(regexSpans(s, OLD.inlineCode));
    }
  });

  it("linkDestinationSpans (group 1, the destination)", () => {
    for (const s of randomStrings(["]", "(", ")", "a", " ", '"', "\n"], RANDOM_COUNT, 30, 3)) {
      expect(linkDestinationSpans(s), JSON.stringify(s)).toEqual(regexSpans(s, OLD.linkDestination, 1));
    }
  });

  it("referenceDefinitionSpans, with every kind of line end", () => {
    for (const s of randomStrings(["[", "]", ":", "a", " ", "\n", "\r", " "], RANDOM_COUNT, 30, 4)) {
      expect(referenceDefinitionSpans(s), JSON.stringify(s)).toEqual(regexSpans(s, OLD.referenceDefinition));
    }
  });

  it("emailSpans", () => {
    for (const s of randomStrings(["a", "_", ".", "+", "-", "@", " ", "é"], RANDOM_COUNT, 30, 5)) {
      expect(emailSpans(s), JSON.stringify(s)).toEqual(regexSpans(s, OLD.email));
    }
  });

  it("unwrapLinks", () => {
    for (const s of randomStrings(["!", "[", "]", "(", ")", "a", " "], RANDOM_COUNT, 30, 6)) {
      expect(unwrapLinks(s), JSON.stringify(s)).toBe(s.replace(OLD.link, "$1"));
    }
  });
});

describe("linear span finders on readable examples", () => {
  it("finds comments, code, link targets, definitions and e-mail addresses", () => {
    expect(htmlCommentSpans("a <!-- x --> b <!-- open")).toEqual([[2, 12]]);
    expect(inlineCodeSpans("run `npm test` or ``a ` b``")).toEqual([[4, 14], [18, 27]]);
    expect(inlineCodeSpans("``a` unclosed")).toEqual([[1, 4]]);
    expect(inlineCodeSpans("`a\n\nb`")).toEqual([]);
    expect(linkDestinationSpans('[x](https://a.b "title") [y](no close')).toEqual([[4, 23]]);
    expect(referenceDefinitionSpans("text\n  [id]: https://a.b more\n[no]: \n")).toEqual([[5, 29]]);
    expect(emailSpans("mail ann.lee+x@example.co.uk or a@b")).toEqual([[5, 28]]);
    expect(unwrapLinks("see ![logo](a.png) and [docs](d.md) [not a link]")).toBe("see logo and docs [not a link]");
  });
});

/** A bound far above the linear time (well under a second here) and far below the old quadratic time (tens of seconds or more). */
const BOUND_MS = 10_000;
const SIZE = 1_000_000;

function timed(run: () => unknown): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

describe("copy checks stay linear on hostile agent output", () => {
  it("handles 1 MB of word characters (the e-mail pattern took 33 s on 250 KB)", () => {
    const text = "a".repeat(SIZE);
    expect(timed(() => findEmDashes(text))).toBeLessThan(BOUND_MS);
    expect(timed(() => findAmericanSpellings(text))).toBeLessThan(BOUND_MS);
  });

  const maskInputs: Record<string, () => string> = {
    "word characters before an @ with no domain": () => "a".repeat(SIZE) + "@b",
    "underscores": () => "__".repeat(SIZE / 2),
    "unclosed HTML comments": () => "<!--".repeat(SIZE / 4),
    "backtick runs of growing length": () => {
      const parts: string[] = [];
      for (let k = 1, length = 0; length < SIZE; k++, length += k + 1) parts.push(`${"`".repeat(k)}a`);
      return parts.join("");
    },
    "link openers with no closing bracket": () => "](".repeat(SIZE / 2),
    "link titles with no closing quote": () => '](a "'.repeat(SIZE / 5),
    "reference definitions with no closing bracket": () => "[a\n".repeat(SIZE / 3),
    "reference definitions closed only at the end": () => `${"[a\n".repeat(SIZE / 3)}]`,
  };
  for (const [name, make] of Object.entries(maskInputs)) {
    it(`masks ${name} in linear time`, () => {
      const text = make();
      expect(timed(() => findEmDashes(text))).toBeLessThan(BOUND_MS);
    });
  }

  const sentenceInputs: Record<string, () => string> = {
    "abbreviations in one long sentence": () => "Dr. ".repeat(SIZE / 4),
    "links with no closing bracket": () => "[a](".repeat(SIZE / 4),
  };
  for (const [name, make] of Object.entries(sentenceInputs)) {
    it(`splits ${name} in linear time`, () => {
      const text = make();
      expect(timed(() => splitSentences(text))).toBeLessThan(BOUND_MS);
    });
  }

  it("still treats abbreviations and initials as before", () => {
    const sentences = splitSentences("Dr. Smith met J. Bloggs et al. Yesterday. A very long word: supercalifragilisticexpialidocious. Next.");
    expect(sentences.map((s) => s.text)).toEqual([
      "Dr. Smith met J. Bloggs et al. Yesterday.",
      "A very long word: supercalifragilisticexpialidocious.",
      "Next.",
    ]);
  });
});
