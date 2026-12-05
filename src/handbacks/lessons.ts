import type { Handback, HandbackScore, Lesson, Outcome } from "../types.ts";

export const MAX_LESSONS_PER_WEEK = 5;
export const MIN_OCCURRENCES = 2;
export const MIN_RATE = 0.25;

interface Rule {
  key: string;
  phrase: string;
  advice: string;
  hit: (s: HandbackScore, outcomes: Outcome[]) => boolean;
}

const hasKind = (kind: Outcome["kind"]) => (s: HandbackScore, outcomes: Outcome[]) =>
  outcomes.some((o) => o.handback_id === s.handbackId && o.kind === kind);

const RULES: Rule[] = [
  {
    key: "unverified",
    phrase: "reported tests passing without running them",
    advice: "ask for the test command and output before accepting",
    hit: (s) => s.checks.some((c) => c.kind === "handback-unverified-claim" && c.status === "fail"),
  },
  {
    key: "claim_false",
    phrase: "made claims later found to be false",
    advice: "check each claim against the diff or a test run before accepting",
    hit: hasKind("claim_false"),
  },
  {
    key: "revert",
    phrase: "had work reverted after handback",
    advice: "ask for a smaller change and a rollback plan before merging",
    hit: hasKind("revert"),
  },
  {
    key: "bug",
    phrase: "handed back work with bugs found afterwards",
    advice: "ask for edge cases tested and review the risky paths before merging",
    hit: hasKind("bug"),
  },
  {
    key: "rework",
    phrase: "handed back work that needed rework",
    advice: "restate the acceptance criteria at the start and confirm them at handback",
    hit: hasKind("rework"),
  },
];

/**
 * Agent and model names come from handback files. Lesson lines are read by agents at task start, so keep
 * each name to one line with no HTML comment markers: a crafted name cannot add a fake lesson or hide text.
 */
export function oneLine(s: string): string {
  return s.replace(/<!--|-->/g, "").replace(/\s+/g, " ").trim();
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Lessons for one week. `scores` and `handbacks` should already be limited to that week. */
export function deriveLessons(
  scores: HandbackScore[],
  handbacks: Handback[],
  outcomes: Outcome[],
  week: string,
  now: Date,
): Lesson[] {
  const groups = new Map<string, { agent: string; model: string; scores: HandbackScore[] }>();
  const known = new Set(handbacks.map((h) => h.id));
  for (const s of scores) {
    if (!known.has(s.handbackId)) continue;
    const key = `${s.agent}\u0000${s.model}`;
    const g = groups.get(key) ?? { agent: s.agent, model: s.model, scores: [] };
    g.scores.push(s);
    groups.set(key, g);
  }
  const candidates: Array<{ lesson: Lesson; rate: number; count: number }> = [];
  for (const g of groups.values()) {
    const total = g.scores.length;
    for (const rule of RULES) {
      const hits = g.scores.filter((s) => rule.hit(s, outcomes));
      const rate = hits.length / total;
      if (hits.length < MIN_OCCURRENCES || rate < MIN_RATE) continue;
      const text = `${oneLine(g.agent)} (${oneLine(g.model)}) ${rule.phrase} in ${hits.length} of ${total} handbacks in ${week}; ${rule.advice}.`;
      candidates.push({
        rate,
        count: hits.length,
        lesson: {
          text,
          line: `- [observed] ${text} <!-- by:markscheme at:${isoDate(now)} -->`,
          evidence: hits.map((s) => s.handbackId),
          agent: g.agent,
          model: g.model,
        },
      });
    }
  }
  candidates.sort((a, b) => b.rate - a.rate || b.count - a.count || a.lesson.text.localeCompare(b.lesson.text));
  return candidates.slice(0, MAX_LESSONS_PER_WEEK).map((c) => c.lesson);
}
