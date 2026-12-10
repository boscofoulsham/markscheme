// Deterministic keyword grouping of failure notes. This speeds up axial coding. It does not replace
// reading the traces: the groups are only as good as the words in the notes.

import { adjustedRandIndex, pairCounts } from "../stats/index.ts";
import type { LabelRecord } from "../types.ts";

export const TAXONOMY_SCHEMA = "markscheme.taxonomy/v1";
export const DEFAULT_MIN_COUNT = 2;
const MAX_EXAMPLES = 3;
const EXCERPT_CHARS = 100;

export interface TaxonomyExample {
  id: string;
  excerpt: string;
}

export interface FailureMode {
  name: string;
  /** The keyword or phrase the group was formed from; null for modes assigned by hand. */
  keyword: string | null;
  source: "keywords" | "hand";
  count: number;
  share: number;
  examples: TaxonomyExample[];
}

export interface Taxonomy {
  schema: typeof TAXONOMY_SCHEMA;
  failures: number;
  modes: FailureMode[];
  unclustered: { count: number; share: number; examples: TaxonomyExample[] };
}

/** Which mode each clustered failure id was assigned to by keywords (hand-assigned ones are not listed). */
export interface TaxonomyResult {
  taxonomy: Taxonomy;
  autoAssignments: Map<string, string>;
}

const STOPWORDS = new Set(
  (
    "about above after again all also and any are because been before being below between both but can could did does doing done down during each few for from further had has have having her here hers him his how into its itself just may might more most much must myself not now off once only other our ours out over own said same say says she should some such than that the their theirs them then there these they this those through under until upon very was were what when where which while who whom why will with without would you your yours " +
    "answer answered answers response responses reply replied bot assistant user users thing things get got gets give gave given make made makes one two way ways like really quite even still time"
  ).split(/\s+/),
);

/** Light stemming: plural, ing, ed and a trailing e. Good enough to join "menus" with "menu". */
export function stem(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && /(ss|x|ch|sh)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith("ing")) w = undouble(w.slice(0, -3));
  else if (w.length > 4 && w.endsWith("ied")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && w.endsWith("ed")) w = undouble(w.slice(0, -2));
  if (w.length > 4 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

function undouble(w: string): string {
  return /([^aeioulsz])\1$/.test(w) ? w.slice(0, -1) : w;
}

/** Lowercases, strips punctuation, drops stopwords and short tokens. Keeps order so adjacent pairs can form phrases. */
export function tokenise(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((t) => t.length >= 3 && !/^\d+$/.test(t) && !STOPWORDS.has(t));
}

interface Doc {
  id: string;
  text: string;
  stems: string[];
  surfaces: string[];
}

/** The reviewer's words for one label: critique and notes joined, empty when there are none. */
export function noteText(record: LabelRecord): string {
  return [record.critique, record.notes].filter((t): t is string => typeof t === "string" && t.trim() !== "").join(" ");
}

function toDoc(record: LabelRecord): Doc {
  const text = noteText(record);
  const surfaces = tokenise(text);
  return { id: record.id, text, stems: surfaces.map(stem), surfaces };
}

/** Candidate keys of one document: each stem, and each adjacent pair of stems, once. */
function candidates(doc: Doc): Set<string> {
  const keys = new Set<string>();
  doc.stems.forEach((s, i) => {
    keys.add(s);
    const next = doc.stems[i + 1];
    if (next !== undefined && next !== s) keys.add(`${s} ${next}`);
  });
  return keys;
}

/**
 * The text cut to at most `max` characters, ending in "..." when it was cut. Characters are code points, so a
 * surrogate pair (an emoji, say) is never split in half.
 */
export function shorten(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 3).join("")}...` : text;
}

/** One line of at most 100 characters, for terminal examples. */
export function excerpt(text: string): string {
  return shorten(text.replace(/\s+/g, " ").trim(), EXCERPT_CHARS);
}

/** Best key among those of the wanted kind: most documents, then alphabetical. */
function bestKey(docs: readonly Doc[], phrases: boolean): { key: string; count: number } | null {
  const counts = new Map<string, number>();
  for (const doc of docs) for (const key of candidates(doc)) if (key.includes(" ") === phrases) counts.set(key, (counts.get(key) ?? 0) + 1);
  let best: { key: string; count: number } | null = null;
  for (const [key, count] of counts) {
    if (best === null || count > best.count || (count === best.count && key < best.key)) best = { key, count };
  }
  return best;
}

/** The most common original spelling of each word of a stem key, so "menu path" shows as written, not as "menu path" stems. */
function displayName(key: string, docs: readonly Doc[]): string {
  const parts = key.split(" ");
  return parts
    .map((part) => {
      const tally = new Map<string, number>();
      for (const doc of docs) doc.stems.forEach((s, i) => s === part && tally.set(doc.surfaces[i] as string, (tally.get(doc.surfaces[i] as string) ?? 0) + 1));
      const ranked = [...tally].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || (a[0] < b[0] ? -1 : 1));
      return ranked[0]?.[0] ?? part;
    })
    .join(" ");
}

function matches(doc: Doc, key: string): boolean {
  return candidates(doc).has(key);
}

function examplesOf(docs: readonly Doc[]): TaxonomyExample[] {
  return docs.slice(0, MAX_EXAMPLES).map((d) => ({ id: d.id, excerpt: excerpt(d.text) }));
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Groups failed labels into failure modes. Hand-assigned modes (failureModes already set, first one used)
 * form their own groups. The rest are clustered greedily: take the keyword or two-word phrase that covers the
 * most unassigned failures, assign them, repeat until the best covers fewer than minCount. Phrases are tried
 * before single words.
 */
export function buildTaxonomy(records: readonly LabelRecord[], minCount: number = DEFAULT_MIN_COUNT): TaxonomyResult {
  const failed = records.filter((r) => r.label === "fail");
  const modes = new Map<string, { keyword: string | null; source: "keywords" | "hand"; docs: Doc[] }>();
  const autoAssignments = new Map<string, string>();
  let pool: Doc[] = [];

  for (const record of failed) {
    const doc = toDoc(record);
    const hand = record.failureModes?.find((m) => m.trim() !== "");
    if (hand !== undefined) {
      const group = modes.get(hand) ?? { keyword: null, source: "hand" as const, docs: [] };
      group.docs.push(doc);
      modes.set(hand, group);
    } else pool.push(doc);
  }

  // Two-word phrases first, because a phrase such as "wrong menu" names a failure better than a word such as
  // "tickly" that happens to appear in many notes. Single words then take what is left.
  for (const phrases of [true, false]) {
    for (;;) {
      const best = bestKey(pool, phrases);
      if (best === null || best.count < minCount) break;
      const members = pool.filter((d) => matches(d, best.key));
      const name = displayName(best.key, members);
      const group = modes.get(name) ?? { keyword: best.key, source: "keywords" as const, docs: [] };
      group.docs.push(...members);
      modes.set(name, group);
      for (const d of members) autoAssignments.set(d.id, name);
      pool = pool.filter((d) => !matches(d, best.key));
    }
  }

  const total = failed.length;
  const ranked: FailureMode[] = [...modes]
    .map(([name, g]) => ({ name, keyword: g.keyword === null ? null : displayName(g.keyword, g.docs), source: g.source, count: g.docs.length, share: round(g.docs.length / total), examples: examplesOf(g.docs) }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    taxonomy: { schema: TAXONOMY_SCHEMA, failures: total, modes: ranked, unclustered: { count: pool.length, share: total === 0 ? 0 : round(pool.length / total), examples: examplesOf(pool) } },
    autoAssignments,
  };
}

/** Plain-text table for the terminal. */
export function renderTaxonomy(t: Taxonomy): string {
  const lines: string[] = [];
  lines.push(`Failure modes from ${t.failures} failed item${t.failures === 1 ? "" : "s"}.`);
  lines.push("This is a keyword grouping to speed up axial coding. It is not a substitute for reading the traces:", "check each group before you trust its name.", "");
  const row = (name: string, count: number, share: number, examples: TaxonomyExample[], tag: string): void => {
    const shown = examples.length < count ? `, ${examples.length} shown` : "";
    lines.push(`${name}${tag}: ${count} (${(share * 100).toFixed(0)}%${shown})`);
    for (const e of examples) lines.push(`    ${e.id}: ${e.excerpt}`);
  };
  for (const m of t.modes) row(m.name, m.count, m.share, m.examples, m.source === "hand" ? " [assigned by hand]" : "");
  if (t.unclustered.count > 0) row("unclustered", t.unclustered.count, t.unclustered.share, t.unclustered.examples, "");
  return `${lines.join("\n")}\n`;
}

// Agreement between a grouping and the failure modes set by hand. The human coding is the reference: precision is
// read from the grouping's side and recall from the human's side.

/** Agreement is reported only when at least this many failed items have a failure mode set by hand. */
export const MIN_AGREEMENT_ITEMS = 4;

export interface GroupingAgreement {
  /** Compared items that the grouping put in no group. Each counts as a group of one. */
  ungrouped: number;
  /** Adjusted Rand index against the human coding, or null when it is undefined. */
  ari: number | null;
  /** Pairs of compared notes put together by the grouping, by the human, and by both. */
  pairs: { grouping: number; human: number; both: number };
  /** both / grouping: of the pairs the grouping puts together, the share the human also put together. */
  pairPrecision: number | null;
  /** both / human: of the pairs the human put together, the share the grouping also puts together. */
  pairRecall: number | null;
}

/** One compared item: its human mode and the group each grouping gave it (null when it gave none). */
export interface AgreementItem {
  id: string;
  human: string;
  keywords: string | null;
  axial?: string | null;
}

export type Agreement =
  | {
      status: "ok";
      /** Failed items with a failure mode set by hand: the items compared. */
      items: number;
      /** Distinct human modes among them. */
      humanModes: number;
      /** Compared items with more than one failure mode. Only the first was used. */
      multipleModes: number;
      keywords: GroupingAgreement;
      axial?: GroupingAgreement;
      compared: AgreementItem[];
    }
  | { status: "too-few"; items: number; needed: number };

/** Failed items with a failure mode set by hand, mapped to the first non-empty one (trimmed). */
export function humanCoding(records: readonly LabelRecord[]): { modes: Map<string, string>; multipleModes: number } {
  const modes = new Map<string, string>();
  let multipleModes = 0;
  for (const record of records) {
    if (record.label !== "fail") continue;
    const set = (record.failureModes ?? []).map((m) => m.trim()).filter((m) => m !== "");
    if (set[0] === undefined) continue;
    modes.set(record.id, set[0]);
    if (set.length > 1) multipleModes += 1;
  }
  return { modes, multipleModes };
}

/** The keyword groups the failed items get when every hand-set failure mode is ignored: id to group name. */
export function keywordGroupsIgnoringHandModes(records: readonly LabelRecord[], minCount: number = DEFAULT_MIN_COUNT): Map<string, string> {
  const blind = records.map((r) => (r.failureModes === undefined ? r : { ...r, failureModes: [] }));
  return buildTaxonomy(blind, minCount).autoAssignments;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : round(numerator / denominator);
}

/**
 * Compares a grouping (id to group name) with the human coding over the human-coded ids. An id the grouping does
 * not list is put in a group of its own.
 */
export function groupingAgreement(human: ReadonlyMap<string, string>, grouping: ReadonlyMap<string, string>): GroupingAgreement {
  const ids = [...human.keys()];
  const humanLabels = ids.map((id) => human.get(id) as string);
  // Group names are strings and singletons are numbers, so a singleton can never share a label with a group.
  const groupLabels = ids.map((id, i) => grouping.get(id) ?? i);
  const counts = pairCounts(groupLabels, humanLabels);
  const ari = adjustedRandIndex(groupLabels, humanLabels);
  return {
    ungrouped: ids.filter((id) => !grouping.has(id)).length,
    ari: ari === null ? null : round(ari),
    pairs: { grouping: counts.first, human: counts.second, both: counts.both },
    pairPrecision: ratio(counts.both, counts.first),
    pairRecall: ratio(counts.both, counts.second),
  };
}

/**
 * Agreement of the keyword groups (formed with hand-set modes ignored) and, when given, the model's suggested modes
 * with the failure modes set by hand. Undefined when no failed item has one; "too-few" when fewer than
 * MIN_AGREEMENT_ITEMS do.
 */
export function measureAgreement(records: readonly LabelRecord[], minCount: number, axialGroups?: ReadonlyMap<string, string>): Agreement | undefined {
  const { modes, multipleModes } = humanCoding(records);
  if (modes.size === 0) return undefined;
  if (modes.size < MIN_AGREEMENT_ITEMS) return { status: "too-few", items: modes.size, needed: MIN_AGREEMENT_ITEMS };
  const keywordGroups = keywordGroupsIgnoringHandModes(records, minCount);
  const compared = [...modes].map(([id, human]) => ({
    id,
    human,
    keywords: keywordGroups.get(id) ?? null,
    ...(axialGroups === undefined ? {} : { axial: axialGroups.get(id) ?? null }),
  }));
  return {
    status: "ok",
    items: modes.size,
    humanModes: new Set(modes.values()).size,
    multipleModes,
    keywords: groupingAgreement(modes, keywordGroups),
    ...(axialGroups === undefined ? {} : { axial: groupingAgreement(modes, axialGroups) }),
    compared,
  };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function fixed(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(2);
}

function agreementRow(label: string, g: GroupingAgreement): string {
  const precision = `${fixed(g.pairPrecision)} (${g.pairs.both} of ${g.pairs.grouping})`;
  const recall = `${fixed(g.pairRecall)} (${g.pairs.both} of ${g.pairs.human})`;
  return `${label.padEnd(16)}${fixed(g.ari).padEnd(8)}${precision.padEnd(18)}${recall.padEnd(18)}${g.ungrouped}`;
}

/** Plain-text block for the terminal. */
export function renderAgreement(a: Agreement): string {
  if (a.status === "too-few") {
    return `Agreement with your failure modes is not shown: ${a.items} failed item${a.items === 1 ? " has" : "s have"} one, and it needs at least ${a.needed}.\n`;
  }
  const lines = [
    `Agreement with your failure modes (${plural(a.items, "failed item")}, ${plural(a.humanModes, "mode")}).`,
    `${"".padEnd(16)}${"ARI".padEnd(8)}${"pair precision".padEnd(18)}${"pair recall".padEnd(18)}not grouped`,
    agreementRow("keyword groups", a.keywords),
  ];
  if (a.axial) lines.push(agreementRow("model modes", a.axial));
  lines.push(
    "ARI is 1 when a grouping matches yours and near 0 when it does no better than chance.",
    "Pair precision: of the pairs of notes a grouping puts together, the share you put together too. Pair recall: the reverse.",
    "The keyword groups here are formed with your failure modes ignored, so they can differ from the groups above.",
    "An item a grouping left out counts as a group of its own.",
  );
  if (a.multipleModes > 0) lines.push(`${plural(a.multipleModes, "item")} ${a.multipleModes === 1 ? "has" : "have"} more than one failure mode: the first was used.`);
  return `${lines.join("\n")}\n`;
}
