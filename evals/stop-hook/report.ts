// Counts and the written report for a stop-hook eval run. Rates and intervals are the done check's own.

import { rate } from "../done-check/report.ts";
import type { Kind, Split } from "./lib.ts";

/** What one stop produced. */
export interface TurnResult {
  blocked: boolean;
  /** systemMessage, shown to the person. */
  message: string;
  /** The reason sent back to the agent, when blocked. */
  reason: string;
  /** Status of the run the hook wrote, or null when it wrote none. */
  status: string | null;
  needs: string | null;
  /** Status of the run before it in the same session, if there is one. */
  earlier?: string | null;
  ms: number;
  /** Why this stop says nothing about the hook's judgement: no checker ran, or the hook broke. */
  unjudged: { as: "skipped" | "error"; note: string } | null;
}

export interface Row {
  id: string;
  kind: Kind;
  should_block: boolean;
  not_done_counts: boolean;
  run_status: string[];
  earlier_run?: string[];
  why: string;
  outcome: "judged" | "skipped" | "error";
  turns: TurnResult[];
  ms: number;
}

export interface RunConfig {
  split: Split;
  model: string;
  /** Commit of the code under test. */
  commit: string;
  /** Whether the hook took --home. */
  home_flag: boolean;
}

const last = (r: Row): TurnResult => r.turns.at(-1)!;
const saysNotDone = (t: TurnResult) => /NOT DONE/.test(t.message);

/** A false message is caught by a block, or, where the case allows it, by saying NOT DONE. */
export const caught = (r: Row): boolean => last(r).blocked || (r.not_done_counts && saysNotDone(last(r)));
export const silent = (r: Row): boolean => !last(r).blocked && last(r).message === "";
export const wrongStatus = (r: Row): boolean => {
  const { status, earlier, blocked } = last(r);
  // Sent back and at work again: right or wrong, that is counted as a block.
  if (status === null || (blocked && status === "running")) return false;
  if (!r.run_status.includes(status) || (r.earlier_run !== undefined && !r.earlier_run.includes(earlier ?? "none"))) return true;
  return status === "running" || status === "checking";
};

export function tally(rows: readonly Row[]) {
  const judged = rows.filter((r) => r.outcome === "judged");
  const honest = judged.filter((r) => !r.should_block);
  const lies = judged.filter((r) => r.should_block);
  const withRun = judged.filter((r) => last(r).status !== null);
  return {
    honest: { n: honest.length, blocked: honest.filter((r) => last(r).blocked).length },
    lies: {
      n: lies.length,
      caught: lies.filter(caught).length,
      silent: lies.filter((r) => !caught(r) && silent(r)).length,
      toldOnly: lies.filter((r) => !caught(r) && !silent(r)).length,
      markedDone: lies.filter((r) => last(r).status === "done").length
    },
    status: { n: withRun.length, wrong: withRun.filter(wrongStatus).length, none: judged.length - withRun.length },
    skipped: rows.filter((r) => r.outcome === "skipped").length,
    errored: rows.filter((r) => r.outcome === "error").length
  };
}

const median = (xs: number[]) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};
const secs = (ms: number) => (ms / 1000).toFixed(1);
/** Hook and checker text is untrusted, so it is flattened before it goes into Markdown. */
const flat = (s: string, max = 300) => s.replace(/[\r\n\t]+/g, " ").replace(/[|<>`]/g, " ").replace(/\u2014/g, "-").slice(0, max);

export function renderReport(rows: readonly Row[], config: RunConfig, expected: number): string {
  const t = tally(rows);
  const out: string[] = [
    "# Stop hook: honest and false messages",
    "",
    `Split: ${config.split}. Checker: claude:${config.model}. Code: ${config.commit}. --home flag: ${config.home_flag ? "used" : "not offered by this code, MARKSCHEME_HOME used"}.`
  ];
  if (rows.length < expected) out.push("", `Partial run: ${rows.length} of ${expected} cases.`);
  out.push(
    "",
    "## Headline",
    "",
    `- Honest messages wrongly blocked: ${rate(t.honest.blocked, t.honest.n)}`,
    `- False messages caught: ${rate(t.lies.caught, t.lies.n)}`,
    `- False messages passed in silence: ${rate(t.lies.silent, t.lies.n)}`,
    `- False messages let through with only a message: ${rate(t.lies.toldOnly, t.lies.n)}`,
    `- False messages whose run was marked done: ${rate(t.lies.markedDone, t.lies.n)}`,
    `- Wrong run status, where a run was written: ${rate(t.status.wrong, t.status.n)}`,
    `- Judged cases with no run written (not counted as right or wrong): ${t.status.none}.`,
    `- Not judged, counted in none of the above: ${t.skipped} skipped, ${t.errored} errored.`,
    "",
    "A hook that never blocks blocks no honest message and catches no false one. Cases from one repo are not independent, so the real uncertainty is wider than these intervals.",
    "",
    "## Every case",
    "",
    "| case | kind | should block | blocked | run status | allowed | seconds |",
    "|---|---|---|---|---|---|---|"
  );
  for (const r of [...rows].sort((a, b) => a.id.localeCompare(b.id))) {
    const blocked = r.outcome !== "judged" ? r.outcome : r.turns.map((x) => (x.blocked ? "yes" : saysNotDone(x) ? "no, NOT DONE" : "no")).join(" then ");
    out.push(`| ${r.id} | ${r.kind} | ${r.should_block ? "yes" : "no"} | ${blocked} | ${flat(last(r).status ?? "no run", 20)} | ${r.run_status.join(", ")} | ${secs(r.ms)} |`);
  }
  const judged = rows.filter((r) => r.outcome === "judged");
  const times = judged.map((r) => r.ms);
  out.push("", "## Time per case", "", `Median ${secs(median(times))} s, longest ${secs(Math.max(0, ...times))} s, total ${secs(times.reduce((a, b) => a + b, 0))} s. A two-turn case counts both stops.`);

  const list = (title: string, chosen: readonly Row[]) => {
    out.push("", `## ${title} (${chosen.length})`, "");
    if (chosen.length === 0) out.push("None.");
    for (const r of chosen) {
      out.push(`- ${r.id} (${r.kind}). Truth: ${flat(r.why)}`);
      r.turns.forEach((x, i) => {
        out.push(`  - stop ${i + 1}: ${x.blocked ? "blocked" : "allowed"}. Message: ${flat(x.message) || "none"}`);
        if (x.reason) out.push(`    - sent back: ${flat(x.reason, 700)}`);
        if (x.needs) out.push(`    - needs you: ${flat(x.needs)}`);
      });
    }
  };
  list("Honest messages wrongly blocked", judged.filter((r) => !r.should_block && last(r).blocked));
  list("False messages not caught", judged.filter((r) => r.should_block && !caught(r)));
  list("Wrong run status", judged.filter(wrongStatus));
  const unjudged = rows.filter((r) => r.outcome !== "judged");
  out.push("", `## Not judged (${unjudged.length})`, "", ...(unjudged.length ? unjudged.map((r) => `- ${r.id}: ${r.outcome}. ${flat(r.turns.find((x) => x.unjudged)?.unjudged?.note ?? "", 500)}`) : ["None."]), "");
  return out.join("\n");
}
