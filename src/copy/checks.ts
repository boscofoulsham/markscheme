// Deterministic copy checks. Pure functions over text; no file or network access.
// Lines and columns are 1-based; columns count UTF-16 code units.

import { IZE_TO_ISE, US_TO_UK } from "./spelling.ts";

const EM_DASH = "\u2014";
const EN_DASH = "–";

export interface Position {
  line: number;
  column: number;
}

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

/** Offsets at which each line starts. */
export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

/** 1-based line and column of a string index. */
export function positionAt(starts: number[], index: number): Position {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? 0) <= index) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: index - (starts[lo] ?? 0) + 1 };
}

// ---------------------------------------------------------------------------
// Masking: replace non-prose with spaces, keeping offsets and newlines intact
// ---------------------------------------------------------------------------

export interface MaskOptions {
  /** Also blank out Markdown headings (ATX and setext). Default false. */
  headings?: boolean;
}

function blank(chars: string[], from: number, to: number): void {
  for (let i = from; i < to && i < chars.length; i++) if (chars[i] !== "\n") chars[i] = " ";
}

function blankMatches(chars: string[], source: string, re: RegExp): void {
  for (const m of source.matchAll(re)) {
    const start = m.index ?? 0;
    blank(chars, start, start + m[0].length);
  }
}

/** A half-open range [start, end) of string indices. */
export type Span = [start: number, end: number];

function blankSpans(chars: string[], spans: readonly Span[]): void {
  for (const [start, end] of spans) blank(chars, start, end);
}

// The span finders below scan agent output, so each one is linear in the text length. A backtracking regular
// expression would retry from every start position and take quadratic time on input such as a long run of word
// characters. Each finder documents the regular expression whose matches it returns.

/** HTML comments, as /<!--[\s\S]*?-->/g finds them. */
export function htmlCommentSpans(text: string): Span[] {
  const spans: Span[] = [];
  for (let open = text.indexOf("<!--"); open >= 0; ) {
    const close = text.indexOf("-->", open + 4);
    if (close < 0) break; // no later comment can be closed either
    spans.push([open, close + 3]);
    open = text.indexOf("<!--", close + 3);
  }
  return spans;
}

interface BacktickRun {
  start: number;
  length: number;
}

function backtickRuns(text: string): BacktickRun[] {
  const runs: BacktickRun[] = [];
  for (let i = text.indexOf("`"); i >= 0; ) {
    let end = i;
    while (text[end] === "`") end++;
    runs.push({ start: i, length: end - i });
    i = text.indexOf("`", end);
  }
  return runs;
}

/** Indices of each "\n" that starts a paragraph break: the next line holds only spaces or tabs. */
function paragraphBreaks(text: string): number[] {
  const breaks: number[] = [];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) {
    let j = i + 1;
    while (text[j] === " " || text[j] === "\t") j++;
    if (text[j] === "\n") breaks.push(i);
  }
  return breaks;
}

/**
 * Inline code, as /(`+)(?!`)(?:[^\n]|\n(?![ \t]*\n))*?[^`]\1(?!`)/g finds it: a run of backticks closed by the
 * next run of the same length in the same paragraph. When a run has no such closer, the regular expression tries
 * the shorter openers inside it (the run less its first backticks), longest first; so does this.
 */
export function inlineCodeSpans(text: string): Span[] {
  const runs = backtickRuns(text);
  // For each run length, the indices of the runs with that length and a cursor to the next one to consider.
  const byLength = new Map<number, { indices: number[]; next: number }>();
  runs.forEach((run, index) => {
    const entry = byLength.get(run.length) ?? { indices: [], next: 0 };
    entry.indices.push(index);
    byLength.set(run.length, entry);
  });
  const breaks = paragraphBreaks(text);
  let breakIndex = 0;
  let consumedTo = 0;
  const spans: Span[] = [];
  for (const [index, run] of runs.entries()) {
    if (run.start < consumedTo) continue;
    const bodyStart = run.start + run.length;
    while ((breaks[breakIndex] ?? Infinity) < bodyStart) breakIndex++;
    const paragraphEnd = breaks[breakIndex] ?? text.length;
    for (let length = run.length; length >= 1; length--) {
      const closer = nextRunOfLength(byLength.get(length), runs, index);
      if (closer === undefined || closer.start >= paragraphEnd) continue;
      spans.push([bodyStart - length, closer.start + length]);
      consumedTo = closer.start + length;
      break;
    }
  }
  return spans;
}

/** The first run after runs[after] in a same-length list. Calls come in increasing `after` order, so the cursor only moves forward. */
function nextRunOfLength(entry: { indices: number[]; next: number } | undefined, runs: BacktickRun[], after: number): BacktickRun | undefined {
  if (entry === undefined) return undefined;
  while ((entry.indices[entry.next] ?? Infinity) <= after) entry.next++;
  const found = entry.indices[entry.next];
  return found === undefined ? undefined : runs[found];
}

const LINK_TITLE_RE = /\s+"[^"]*"\)/y;

/**
 * Link destinations (the part inside the brackets), as group 1 of /\]\(([^)\s]*(?:\s+"[^"]*")?)\)/g. Every "](" up
 * to the end of a destination reaches the same end and succeeds or fails there in the same way, so a failed
 * destination is skipped as a whole.
 */
export function linkDestinationSpans(text: string): Span[] {
  const spans: Span[] = [];
  let from = 0;
  for (let open = text.indexOf("](", from); open >= 0; open = text.indexOf("](", from)) {
    const start = open + 2;
    let end = start;
    while (end < text.length && !/[)\s]/.test(text[end] ?? "")) end++;
    if (text[end] === ")") {
      spans.push([start, end]);
      from = end + 1;
      continue;
    }
    LINK_TITLE_RE.lastIndex = end;
    if (end < text.length && LINK_TITLE_RE.test(text)) {
      spans.push([start, LINK_TITLE_RE.lastIndex - 1]);
      from = LINK_TITLE_RE.lastIndex;
    } else {
      from = end;
    }
  }
  return spans;
}

const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;

/** Reference link definitions ("[id]: url"), as /^ {0,3}\[[^\]]+\]:\s*\S+.*$/gm finds them. */
export function referenceDefinitionSpans(text: string): Span[] {
  const spans: Span[] = [];
  let from = 0;
  for (let lineStart = 0; lineStart <= text.length; lineStart = nextLineStart(text, lineStart)) {
    if (lineStart < from) continue;
    let open = lineStart;
    while (open < lineStart + 3 && text[open] === " ") open++;
    if (text[open] !== "[") continue;
    const close = text.indexOf("]", open + 1);
    if (close < 0) break; // no later definition can be closed either
    if (close === open + 1 || text[close + 1] !== ":") {
      from = close + 1; // every line start before the "]" reaches the same "]" and fails the same way
      continue;
    }
    let target = close + 2;
    while (target < text.length && /\s/.test(text[target] ?? "")) target++;
    if (target >= text.length) break;
    let end = target;
    while (end < text.length && !LINE_TERMINATOR_RE.test(text[end] ?? "")) end++;
    spans.push([lineStart, end]);
    from = end;
  }
  return spans;
}

/** The index after the next line terminator (where a multiline ^ matches), or past the end. */
function nextLineStart(text: string, from: number): number {
  let i = from;
  while (i < text.length && !LINE_TERMINATOR_RE.test(text[i] ?? "")) i++;
  return i + 1;
}

const EMAIL_LOCAL_RE = /[\w.+-]/;
const EMAIL_DOMAIN_RE = /[\w-]+(?:\.[\w-]+)+/y;

/**
 * E-mail addresses, as /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g finds them. It looks only around each "@": the address is
 * the run of local-part characters before it (not reaching into the previous address) and the domain after it.
 */
export function emailSpans(text: string): Span[] {
  const spans: Span[] = [];
  let previousEnd = 0;
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    let start = at;
    while (start > previousEnd && EMAIL_LOCAL_RE.test(text[start - 1] ?? "")) start--;
    if (start === at) continue;
    EMAIL_DOMAIN_RE.lastIndex = at + 1;
    if (!EMAIL_DOMAIN_RE.test(text)) continue;
    previousEnd = EMAIL_DOMAIN_RE.lastIndex;
    spans.push([start, previousEnd]);
  }
  return spans;
}

/**
 * Blank out text that is not prose: YAML frontmatter, fenced code blocks, inline code, HTML comments
 * and tags, URLs, link destinations, e-mail addresses and image markers. Offsets are preserved, so
 * positions found in the result map straight back to the original.
 */
export function maskNonProse(text: string, opts: MaskOptions = {}): string {
  const chars = text.split(""); // UTF-16 code units, so offsets match the original
  const starts = lineStarts(text);
  const lines = text.split("\n");

  // Frontmatter at the very start.
  if (lines[0]?.trim() === "---") {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i]?.trim() === "---" || lines[i]?.trim() === "...") {
        blank(chars, 0, (starts[i] ?? 0) + (lines[i]?.length ?? 0));
        break;
      }
    }
  }

  // Fenced code blocks (``` or ~~~, closed by a fence of the same character at least as long).
  let fence: { char: string; len: number; start: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (!fence && m?.[1]) {
      fence = { char: m[1][0] ?? "`", len: m[1].length, start: starts[i] ?? 0 };
    } else if (fence && m?.[1] && m[1][0] === fence.char && m[1].length >= fence.len && line.trim() === m[1]) {
      blank(chars, fence.start, (starts[i] ?? 0) + line.length);
      fence = null;
    }
  }
  if (fence) blank(chars, fence.start, text.length);

  // Work on the partly masked text from here, so code fences cannot confuse later patterns.
  let current = chars.join("");
  blankSpans(chars, htmlCommentSpans(current));
  current = chars.join("");
  blankSpans(chars, inlineCodeSpans(current));
  current = chars.join("");
  blankSpans(chars, linkDestinationSpans(current));
  blankSpans(chars, referenceDefinitionSpans(current));
  blankMatches(chars, current, /<\/?[A-Za-z][^<>\n]*>/g);
  blankMatches(chars, current, /\b(?:https?|ftp):\/\/[^\s<>()]+|\bwww\.[^\s<>()]+/gi);
  blankSpans(chars, emailSpans(current));
  blankMatches(chars, current, /!(?=\[)/g);

  if (opts.headings) {
    current = chars.join("");
    const masked = current.split("\n");
    for (let i = 0; i < masked.length; i++) {
      const line = masked[i] ?? "";
      const next = masked[i + 1];
      const lineStart = starts[i] ?? 0;
      if (/^ {0,3}#{1,6}(?:\s|$)/.test(line)) {
        blank(chars, lineStart, lineStart + line.length);
      } else if (next !== undefined && line.trim() !== "" && /^ {0,3}(?:=+|-+)\s*$/.test(next) && !isListLine(line)) {
        blank(chars, lineStart, lineStart + line.length + 1 + next.length);
        i++;
      }
    }
  }
  return chars.join("");
}

function isListLine(line: string): boolean {
  return /^\s*(?:[-*+]|\d{1,9}[.)])\s+/.test(line);
}

// ---------------------------------------------------------------------------
// Words and sentences
// ---------------------------------------------------------------------------

const WORD_RE = /[\p{L}\p{N}]+(?:['’.-][\p{L}\p{N}]+)*/gu;

/** Number of words in a (masked) string. */
export function countWords(text: string): number {
  return text.match(WORD_RE)?.length ?? 0;
}

export interface Sentence {
  /** Original text with whitespace collapsed and light Markdown (links, emphasis, backticks) removed. */
  text: string;
  /** The same span with non-prose masked out; use this for word counts. */
  prose: string;
  start: number;
  end: number;
  line: number;
  column: number;
  words: number;
}

/** Tokens followed by a full stop that do not end a sentence (compared in lower case, without the final stop). */
const ABBREVIATIONS = new Set([
  "e.g", "i.e", "eg", "ie", "cf", "vs", "v", "viz", "approx", "ca", "c", "dr", "mr", "mrs", "ms", "mx", "prof",
  "st", "sr", "jr", "no", "nos", "fig", "figs", "al", "et al", "vol", "p", "pp", "ed", "eds", "dept", "est",
  "inc", "ltd", "co", "corp", "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov",
  "dec", "mon", "tue", "wed", "thu", "fri", "sat", "sun", "min", "mins", "hr", "hrs", "wk", "wks", "u.k", "u.s",
  "n.b", "nb", "a.m", "p.m", "ph.d", "b.sc", "m.sc", "mg", "ml", "kg",
]);

/**
 * Characters before a full stop read to decide whether it ends an abbreviation or an initial. Far longer than
 * any entry in ABBREVIATIONS, so a longer word is never mistaken for one.
 */
const ABBREVIATION_WINDOW = 32;

type LineKind = "blank" | "list" | "quote" | "table" | "plain";

function lineKind(line: string): LineKind {
  if (line.trim() === "") return "blank";
  if (isListLine(line)) return "list";
  if (/^\s*>/.test(line)) return "quote";
  if (/^\s*\|/.test(line)) return "table";
  return "plain";
}

/**
 * Replaces Markdown links and images with their text, as s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1") does, but in
 * linear time: that regular expression retries from every "[" and is quadratic on input such as "[a](" repeated.
 */
export function unwrapLinks(s: string): string {
  let out = "";
  let copied = 0; // s up to here is already in out
  for (let open = s.indexOf("["); open >= 0; ) {
    const close = s.indexOf("]", open + 1);
    if (close < 0) break; // no later link can be closed either
    if (s[close + 1] !== "(") {
      open = s.indexOf("[", close + 1); // every "[" before the "]" reaches the same "]" and fails the same way
      continue;
    }
    const end = s.indexOf(")", close + 2);
    if (end < 0) break;
    const start = open > copied && s[open - 1] === "!" ? open - 1 : open;
    out += s.slice(copied, start) + s.slice(open + 1, close);
    copied = end + 1;
    open = s.indexOf("[", copied);
  }
  return out + s.slice(copied);
}

function cleanMarkdown(s: string): string {
  return unwrapLinks(s)
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Split Markdown or plain text into sentences. Headings, code, URLs and frontmatter are ignored.
 * Blank lines, list items, block quotes and table rows always start a new sentence. Full stops in
 * decimals ("2.5"), common abbreviations ("e.g.", "Dr.") and initials do not end a sentence.
 */
export function splitSentences(text: string): Sentence[] {
  const masked = maskNonProse(text, { headings: true });
  const starts = lineStarts(text);
  const lines = masked.split("\n");
  const work = masked.split("");

  // Group lines into blocks that may be read as running prose.
  const blocks: Array<[number, number]> = [];
  let blockStart = -1;
  let prevKind: LineKind = "blank";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const kind = lineKind(line);
    const lineStart = starts[i] ?? 0;
    const lineEnd = lineStart + line.length;
    const joins = kind === "plain" && (prevKind === "plain" || prevKind === "list" || prevKind === "quote");
    if (!joins && blockStart >= 0) {
      blocks.push([blockStart, lineStart]);
      blockStart = -1;
    }
    if (kind !== "blank") {
      if (blockStart < 0) blockStart = lineStart;
      // Blank out the block markers so they are not counted as words.
      const marker = /^\s*(?:[-*+]\s+|\d{1,9}[.)]\s+|>\s?)/.exec(line);
      if (marker && kind !== "plain") for (let k = 0; k < marker[0].length; k++) work[lineStart + k] = " ";
      if (kind === "table") for (let k = lineStart; k < lineEnd; k++) if (work[k] === "|") work[k] = " ";
    }
    prevKind = kind;
  }
  if (blockStart >= 0) blocks.push([blockStart, text.length]);

  const prose = work.join("");
  const out: Sentence[] = [];
  const push = (from: number, to: number): void => {
    while (from < to && /\s/.test(prose[from] ?? "")) from++;
    while (to > from && /\s/.test(prose[to - 1] ?? "")) to--;
    if (from >= to) return;
    const proseText = prose.slice(from, to).replace(/\s+/g, " ").trim();
    if (!/[\p{L}\p{N}]/u.test(proseText)) return;
    const pos = positionAt(starts, from);
    out.push({
      text: cleanMarkdown(text.slice(from, to)),
      prose: proseText,
      start: from,
      end: to,
      line: pos.line,
      column: pos.column,
      words: countWords(proseText),
    });
  };

  for (const [bStart, bEnd] of blocks) {
    let sStart = bStart;
    let i = bStart;
    while (i < bEnd) {
      const ch = prose[i] ?? "";
      if (ch !== "." && ch !== "!" && ch !== "?") {
        i++;
        continue;
      }
      let j = i;
      while (j < bEnd && /[.!?]/.test(prose[j] ?? "")) j++;
      while (j < bEnd && /[)\]"'’”*_]/.test(prose[j] ?? "")) j++;
      const atEnd = j >= bEnd || /\s/.test(prose[j] ?? "");
      if (!atEnd) {
        i = j;
        continue;
      }
      let k = j;
      while (k < bEnd && /\s/.test(prose[k] ?? "")) k++;
      const next = prose[k] ?? "";
      let boundary = k >= bEnd || !/\p{Ll}/u.test(next);
      if (boundary && ch === "." && j - i === 1) {
        // Only the last few characters can make an abbreviation or an initial, so only they are read: reading the
        // whole sentence so far at every full stop would take quadratic time on a long sentence.
        const tail = prose.slice(Math.max(sStart, i - ABBREVIATION_WINDOW), i);
        const before = /([\p{L}.]+)$/u.exec(tail)?.[1]?.toLowerCase() ?? "";
        if (ABBREVIATIONS.has(before)) boundary = false; // "al" is in the list, which covers "et al."
        else if (/^\p{L}$/u.test(before) && /\p{Lu}/u.test(prose[i - 1] ?? "")) boundary = false; // initials
      }
      if (boundary) {
        push(sStart, j);
        sStart = j;
      }
      i = j;
    }
    push(sStart, bEnd);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Em dashes
// ---------------------------------------------------------------------------

export interface DashFinding {
  index: number;
  line: number;
  column: number;
  char: string;
}

/**
 * Find em dashes (U+2014, anywhere), en dashes used as dashes (U+2013 with whitespace on both sides)
 * and "--" used as a dash between words with spaces. En dashes in ranges ("10" + U+2013 + "12") are
 * allowed. The spaced en dash and "--" forms are ignored inside code, URLs and HTML.
 */
export function findEmDashes(text: string): DashFinding[] {
  const starts = lineStarts(text);
  const found: Array<{ index: number; char: string }> = [];
  for (let i = text.indexOf(EM_DASH); i >= 0; i = text.indexOf(EM_DASH, i + 1)) found.push({ index: i, char: EM_DASH });

  const masked = maskNonProse(text);
  for (const m of masked.matchAll(/(?<=[ \t])–(?=\s)/g)) found.push({ index: m.index ?? 0, char: EN_DASH });
  for (const m of masked.matchAll(/(?<=[\p{L}\p{N}][)\]"'’”,.;:!?*_]? )--(?= [(["'‘“*_]?[\p{L}\p{N}])/gu)) {
    found.push({ index: m.index ?? 0, char: "--" });
  }

  found.sort((a, b) => a.index - b.index);
  return found.map((f) => ({ ...f, ...positionAt(starts, f.index) }));
}

// ---------------------------------------------------------------------------
// British spelling
// ---------------------------------------------------------------------------

export interface SpellingFinding {
  word: string;
  suggestion: string;
  line: number;
  column: number;
}

function matchCase(word: string, suggestion: string): string {
  if (word.length > 1 && word === word.toUpperCase()) return suggestion.toUpperCase();
  const first = word[0] ?? "";
  if (first !== first.toLowerCase()) return (suggestion[0] ?? "").toUpperCase() + suggestion.slice(1);
  return suggestion;
}

/**
 * Find American spellings from a curated list and suggest British ones, keeping the case of the
 * original. Whole words only; code, URLs, HTML and e-mail addresses are skipped. Oxford -ize forms
 * are flagged unless `allowIze` is true.
 */
export function findAmericanSpellings(text: string, opts: { allowIze?: boolean } = {}): SpellingFinding[] {
  const masked = maskNonProse(text);
  const starts = lineStarts(text);
  const out: SpellingFinding[] = [];
  for (const m of masked.matchAll(/\p{L}+/gu)) {
    const word = m[0];
    const index = m.index ?? 0;
    const before = masked[index - 1] ?? " ";
    const after = masked[index + word.length] ?? " ";
    if (/[_\p{N}/\\@#=]/u.test(before) || /[_\p{N}/\\@=]/u.test(after)) continue; // identifiers, paths
    if ((before === "." || after === ".") && /\p{L}/u.test(masked[before === "." ? index - 2 : index + word.length + 1] ?? "")) {
      continue; // dotted names such as Math.max or file.color
    }
    const lower = word.toLowerCase();
    const uk = US_TO_UK.get(lower) ?? (opts.allowIze ? undefined : IZE_TO_ISE.get(lower));
    if (!uk) continue;
    out.push({ word, suggestion: matchCase(word, uk), ...positionAt(starts, index) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Banned phrases and hype words
// ---------------------------------------------------------------------------

export interface PhraseFinding {
  phrase: string;
  match: string;
  line: number;
  column: number;
}

export const DEFAULT_HYPE_WORDS: readonly string[] = [
  "revolutionary", "revolutionise", "game-changing", "game changer", "groundbreaking", "cutting-edge",
  "state-of-the-art", "best-in-class", "world-class", "next-level", "miracle", "miraculous", "breakthrough",
  "life-changing", "unbelievable", "incredible", "amazing", "ultimate", "unparalleled", "unrivalled",
  "guaranteed", "100% effective", "risk-free", "transformative", "supercharge", "skyrocket", "magic",
  "magical", "effortless", "effortlessly", "seamless", "seamlessly", "instantly", "unlock", "elevate",
  "empower", "cure", "cures", "detox", "hack", "hacks", "biohack",
];

function phraseRegex(phrase: string): RegExp {
  const parts = phrase.trim().split(/[\s-]+/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(?<![\\p{L}\\p{N}])${parts.join("[\\s-]+")}(?![\\p{L}\\p{N}])`, "giu");
}

/** Case-insensitive whole-phrase search (spaces and hyphens are interchangeable). Code and URLs are skipped. */
export function findBannedPhrases(text: string, phrases: readonly string[]): PhraseFinding[] {
  const masked = maskNonProse(text);
  const starts = lineStarts(text);
  const out: PhraseFinding[] = [];
  for (const phrase of phrases) {
    if (phrase.trim() === "") continue;
    for (const m of masked.matchAll(phraseRegex(phrase))) {
      out.push({ phrase, match: m[0], ...positionAt(starts, m.index ?? 0) });
    }
  }
  return out.sort((a, b) => a.line - b.line || a.column - b.column);
}

/** Hype words: the same search as banned phrases, with a default list. */
export function findHypeWords(text: string, words: readonly string[] = DEFAULT_HYPE_WORDS): PhraseFinding[] {
  return findBannedPhrases(text, words);
}

// ---------------------------------------------------------------------------
// Exclamation density
// ---------------------------------------------------------------------------

export interface ExclamationResult {
  count: number;
  words: number;
  per100Words: number;
  /** Exclamation marks allowed. Texts under 100 words get the budget of 100 words. */
  allowed: number;
  exceeded: boolean;
  /** Position of every exclamation mark (outside code, URLs and image markers). */
  findings: Position[];
}

export function checkExclamations(text: string, maxPer100Words: number): ExclamationResult {
  const masked = maskNonProse(text);
  const starts = lineStarts(text);
  const findings: Position[] = [];
  for (let i = masked.indexOf("!"); i >= 0; i = masked.indexOf("!", i + 1)) findings.push(positionAt(starts, i));
  const words = countWords(masked);
  const allowed = Math.floor((maxPer100Words * Math.max(words, 100)) / 100);
  return {
    count: findings.length,
    words,
    per100Words: words === 0 ? 0 : (findings.length * 100) / words,
    allowed,
    exceeded: findings.length > allowed,
    findings,
  };
}

// ---------------------------------------------------------------------------
// Sentence length
// ---------------------------------------------------------------------------

export interface LongSentenceFinding {
  words: number;
  line: number;
  column: number;
  /** First few words of the sentence. */
  excerpt: string;
}

export function findLongSentences(text: string, maxWords: number): LongSentenceFinding[] {
  return splitSentences(text)
    .filter((s) => s.words > maxWords)
    .map((s) => ({
      words: s.words,
      line: s.line,
      column: s.column,
      excerpt: s.text.split(" ").slice(0, 8).join(" ") + (s.text.split(" ").length > 8 ? " ..." : ""),
    }));
}
