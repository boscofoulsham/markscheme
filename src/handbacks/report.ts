import type { Handback, HandbackScore, Judge, Lesson, Outcome, WeeklyReport } from "../types.ts";
import { formatPercent } from "../score.ts";
import { judgeClaims, scoreHandback } from "./grade.ts";
import { deriveLessons } from "./lessons.ts";

const DAY_MS = 86_400_000;

/** ISO 8601 week id (e.g. "2026-W53") for a date, using UTC. */
export function isoWeekOf(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum); // Thursday of this week
  const year = d.getUTCFullYear();
  const yearStart = Date.UTC(year, 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / DAY_MS + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/** Monday 00:00 UTC of an ISO week id. */
export function isoWeekStart(week: string): Date {
  const m = /^(\d{4})-W(\d{2})$/.exec(week);
  if (!m) throw new Error(`Invalid ISO week: ${week}`);
  const year = Number(m[1]);
  const w = Number(m[2]);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const mondayWeek1 = jan4.getTime() - ((jan4.getUTCDay() || 7) - 1) * DAY_MS;
  const start = new Date(mondayWeek1 + (w - 1) * 7 * DAY_MS);
  if (isoWeekOf(start) !== week) throw new Error(`Invalid ISO week: ${week}`);
  return start;
}

export function previousIsoWeek(week: string): string {
  return isoWeekOf(new Date(isoWeekStart(week).getTime() - DAY_MS));
}

/** The most recent ISO week that has fully ended before `now`. */
export function lastCompleteIsoWeek(now: Date): string {
  return previousIsoWeek(isoWeekOf(now));
}

interface Group {
  agent: string;
  model: string;
  handbacks: number;
  scored: number;
  meanScore: number | null;
  bugRate: number;
  reworkRate: number;
  unverifiedClaimRate: number;
}

function aggregate(scores: HandbackScore[], outcomes: Outcome[]): Group[] {
  const map = new Map<string, HandbackScore[]>();
  for (const s of scores) {
    const k = `${s.agent}\u0000${s.model}`;
    map.set(k, [...(map.get(k) ?? []), s]);
  }
  const rows: Group[] = [];
  for (const list of map.values()) {
    const first = list[0];
    if (!first) continue;
    const n = list.length;
    const scored = list.filter((s) => s.score !== null);
    const has = (s: HandbackScore, kind: string) => outcomes.some((o) => o.handback_id === s.handbackId && o.kind === kind);
    rows.push({
      agent: first.agent,
      model: first.model,
      handbacks: n,
      scored: scored.length,
      meanScore: scored.length ? scored.reduce((a, s) => a + (s.score ?? 0), 0) / scored.length : null,
      bugRate: list.filter((s) => has(s, "bug")).length / n,
      reworkRate: list.filter((s) => has(s, "rework")).length / n,
      unverifiedClaimRate: list.filter((s) => s.checks.some((c) => c.kind === "handback-unverified-claim" && c.status === "fail")).length / n,
    });
  }
  return rows.sort((a, b) => a.agent.localeCompare(b.agent) || a.model.localeCompare(b.model));
}

function trendText(cur: number | null, prev: number | null | undefined): string {
  if (cur === null || prev === undefined || prev === null) return "n/a";
  const diff = Math.round((cur - prev) * 100);
  return diff === 0 ? "no change" : `${diff > 0 ? "+" : ""}${diff} pts`;
}

function inWeek(h: Handback, week: string): boolean {
  return isoWeekOf(new Date(h.ts)) === week;
}

export async function buildWeeklyReport(
  handbacks: Handback[],
  outcomes: Outcome[],
  opts: { week: string; now: Date; judge?: Judge },
): Promise<WeeklyReport> {
  const { week, now, judge } = opts;
  const prevWeek = previousIsoWeek(week);
  const thisWeek = handbacks.filter((h) => inWeek(h, week));
  const lastWeek = handbacks.filter((h) => inWeek(h, prevWeek));
  const scores = thisWeek.map((h) => scoreHandback(h, outcomes, { now }));
  const prevScores = lastWeek.map((h) => scoreHandback(h, outcomes, { now }));

  let judgedFails = 0;
  let judgedRan = 0;
  let judgedSkipped = 0;
  const hasNotes = outcomes.some((o) => o.note);
  if (hasNotes) {
    for (const [i, h] of thisWeek.entries()) {
      const extra = await judgeClaims(h, outcomes, judge);
      const s = scores[i];
      if (!s) continue;
      s.checks.push(...extra);
      judgedFails += extra.filter((c) => c.status === "fail").length;
      judgedRan += extra.filter((c) => c.status === "pass" || c.status === "fail").length;
      judgedSkipped += extra.filter((c) => c.status === "skipped").length;
    }
  }

  const rows = aggregate(scores, outcomes);
  const prevRows = aggregate(prevScores, outcomes);
  const lessons: Lesson[] = deriveLessons(scores, thisWeek, outcomes, week, now);
  const pending = scores.filter((s) => s.pending).length;

  const md: string[] = [`# Agent handbacks, ${week}`, "", `Generated ${now.toISOString().slice(0, 10)}.`, ""];
  if (rows.length === 0) {
    md.push("No handbacks recorded this week.", "");
  } else {
    md.push("| Agent | Model | Handbacks | Scored | Mean score | Bug rate | Rework rate | Unverified-claim rate | Trend vs " + prevWeek + " |");
    md.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
    for (const r of rows) {
      const prev = prevRows.find((p) => p.agent === r.agent && p.model === r.model);
      md.push(`| ${r.agent} | ${r.model} | ${r.handbacks} | ${r.scored} | ${formatPercent(r.meanScore)} | ${formatPercent(r.bugRate)} | ${formatPercent(r.reworkRate)} | ${formatPercent(r.unverifiedClaimRate)} | ${trendText(r.meanScore, prev?.meanScore)} |`);
    }
    md.push("");
  }
  md.push("## Lessons", "");
  if (lessons.length === 0) md.push("No lessons this week.");
  else for (const l of lessons) md.push(l.line);
  md.push("", "## Unscored (pending)", "", `${pending} handback${pending === 1 ? "" : "s"} still inside the observation window.`, "");
  if (hasNotes) {
    md.push("## Judge", "");
    if (judgedSkipped > 0 && judgedRan === 0) md.push("Judge skipped (none available); claims were not assessed against outcome notes.");
    else md.push(`${judgedFails} of ${judgedRan} judged claims were overclaimed${judgedSkipped ? `; ${judgedSkipped} skipped` : ""}.`);
    md.push("");
  }

  return {
    schema: "markscheme.weekly/v1",
    week,
    generatedAt: now.toISOString(),
    byAgentModel: rows,
    lessons,
    markdown: md.join("\n"),
  };
}
