// bench.md: the figures of bench.json that a person needs. Everything else stays in bench.json.

import { measured, MIN_INTERVAL_CASES } from "./analyse.ts";
import { atLimit, serviceErrors, WAIT } from "./problems.ts";
import type { Bench, BenchArm, BenchComparison, Summary } from "./schema.ts";

const fixed = (digits: number) => (x: number) => x.toFixed(digits);
const quality = fixed(2);
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const whole = fixed(0);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Text from apps and suites, safe in a table and in a terminal: one line, no control characters, and no tags or
 * links when rendered as markdown. Square brackets stay as they are, since entities are unreadable in a terminal.
 */
const clean = (text: string) => text.replace(/\p{Cc}+/gu, " ").replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/</g, "\\<").replace(/\](?=[([:])/g, "] ");

const row = (cells: string[]) => `| ${cells.map(clean).join(" | ")} |`;
const table = (head: string[], rows: string[][]) => [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");

const range = (s: { lo: number | null; hi: number | null }, format: (x: number) => string) => (s.lo === null || s.hi === null ? "" : ` (${format(s.lo)} to ${format(s.hi)})`);
const cell = (s: Summary | null | undefined, format: (x: number) => string) => (s ? `${format(s.mean)}${range(s, format)}` : "n/a");

const describe = (a: BenchArm) => [a.adapter, a.model ?? "default model", ...(a.effort ? [`effort ${a.effort}`] : []), ...(a.skill ? ["with skill"] : [])].join(", ");
const errorsOf = (a: BenchArm) => `${a.errors}${a.timeouts ? ` (${a.timeouts} timed out)` : ""}`;

export const TOKEN_CAVEAT = "Token counts are not comparable between labs: each tool counts in its own way. Compare them only within one lab.";

const MEASURES = { quality: "quality", ms: "time", tokens: "tokens" } as const;
const isClear = (c: BenchComparison) => c.verdict === "a better" || c.verdict === "b better";
const winner = (c: BenchComparison) => (c.verdict === "a better" ? [c.a, c.b] : [c.b, c.a]) as [string, string];

const joined = (xs: readonly string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** "opus than haiku and sonnet-high; haiku than sonnet", for the clear rows of one measure. */
function leads(rows: readonly BenchComparison[]): string {
  const by = new Map<string, string[]>();
  for (const r of rows) by.set(winner(r)[0], [...(by.get(winner(r)[0]) ?? []), winner(r)[1]]);
  return [...by].map(([a, b]) => `${a} than ${joined(b)}`).join("; ");
}

/** The largest loss that these unclear pairs could have shown, or null when some could show none. */
function largestShowable(unclear: readonly BenchComparison[]): number | null {
  return unclear.some((r) => r.detectable === null) ? null : Math.max(...unclear.map((r) => r.detectable!));
}

/** A few sentences: who was measured, what differed, what may have been missed, and what went wrong. */
function summary(b: Bench): string[] {
  const scored = b.arms.filter(measured);
  const out: string[] = [];
  const left = b.arms.filter((a) => !measured(a)).map((a) => `${a.id} was ${a.status === "failed" ? "left out as every attempt failed" : "skipped"} (${a.reason ?? "no reason given"})`);
  out.push(`${scored.length} of ${plural(b.arms.length, "arm")} were measured on ${plural(b.cases.length, "case")}, ${plural(b.repeat, "attempt")} each${left.length ? `; ${left.join("; ")}` : ""}.`);
  const rows = (metric: BenchComparison["metric"], scope?: string) => b.comparisons.filter((c) => c.metric === metric && (scope === undefined || c.scope === scope));
  const overall = rows("quality", "all");
  if (overall.length > 0) {
    const clear = overall.filter(isClear);
    const kinds = [...new Set(rows("quality").filter((c) => c.scope !== "all" && isClear(c)).map((c) => c.scope))];
    const within = kinds.length ? ` Within one kind there are clear differences in ${joined(kinds)}.` : "";
    out.push(clear.length ? `Quality was clearly better for ${leads(clear)}, over all cases.${within}` : `There was no clear difference in quality between any two arms over all cases.${within}`);
    if (clear.length < overall.length) {
      const all = largestShowable(overall.filter((c) => !isClear(c)));
      const perKind = rows("quality").filter((c) => c.scope !== "all" && !isClear(c));
      const inKind = perKind.length ? `; within one kind, ${largestShowable(perKind)?.toFixed(2) ?? "none: too few cases"}` : "";
      out.push(`That does not show the arms are equal: the smallest gap in quality these cases had an 80% chance of showing is ${all?.toFixed(2) ?? "none: too few cases"}${all === null ? "" : ` (about ${Math.round(all * b.cases.length)} of ${b.cases.length} cases lost)`}${inKind}.`);
    }
    const costs = (["ms", "tokens"] as const).flatMap((m) => {
      const found = rows(m, "all").filter(isClear);
      return found.length ? [`${m === "ms" ? "Clearly faster" : "Clearly fewer tokens"}: ${leads(found)}`] : [`No clear difference in ${MEASURES[m]}`];
    });
    out.push(`${costs.join(". ")}.`);
  }
  const wrong = [
    ...scored.filter((a) => a.status === "incomplete").map((a) => `${a.id} is incomplete, with ${a.completed} of ${a.planned} attempts (${a.reason ?? "stopped"})`),
    ...scored.filter((a) => a.errors > 0).map((a) => `${a.id} had ${plural(a.errors, "error")}${a.timeouts ? `, ${a.timeouts} of them time-outs` : ""}`),
  ];
  const unjudged = b.arms.reduce((n, a) => n + a.unjudged, 0);
  if (unjudged > 0) wrong.push(`${plural(unjudged, "check")} ${unjudged === 1 ? "was" : "were"} not judged, so those attempts have no score; run the same command again to ask only the judge`);
  if (wrong.length > 0) out.push(`Take care: ${wrong.join("; ")}.`);
  const limited = b.arms.filter((a) => a.completed < a.planned && atLimit(a.reason)).map((a) => a.id);
  if (limited.length > 0) out.push(`${joined(limited)} stopped at a usage limit. ${WAIT}.`);
  const service = b.arms.filter(serviceErrors).map((a) => a.id);
  if (service.length > 0) out.push(`The errors of ${joined(service)} all look like the network or the service, not the arm. The comparison may need to be run again with a new --out.`);
  const doubtful = scored.filter((a) => problemsOf(a).length > 0).map((a) => a.id);
  if (doubtful.length > 0) out.splice(1, 0, `Do not rely on the figures of ${joined(doubtful)}: see Problems below.`);
  return out;
}

/** Each problem of an arm once, with the kinds it is about. */
function problemsOf(a: BenchArm): string[] {
  const kinds = Object.entries(a.kinds);
  const by = new Map<string, string[]>();
  for (const [kind, { problems }] of kinds) for (const p of problems) by.set(p, [...(by.get(p) ?? []), kind]);
  return [...by].map(([problem, where]) => `${a.id}, ${where.length === kinds.length && kinds.length > 1 ? "every kind" : joined(where)}: ${problem}`);
}

function comparisonRow(c: BenchComparison): string[] {
  const format = c.metric === "quality" ? quality : c.metric === "ms" ? seconds : whole;
  const [better, worse] = winner(c);
  const sign = better === c.b ? 1 : -1;
  const [lo, hi] = sign === 1 ? [c.lo, c.hi] : [c.hi, c.lo].map((x) => (x === null ? null : -x));
  return [c.scope === "all" ? "all cases" : c.scope, MEASURES[c.metric], `${better} better than ${worse}`, String(c.n), `${format(sign * c.meanDiff!)}${range({ lo: lo!, hi: hi! }, format)}`, c.pAdjusted!.toFixed(3)];
}

export function renderBench(b: Bench): string {
  const scored = b.arms.filter(measured);
  const out = [
    `# Bench: ${clean(b.suite)}`,
    "",
    ...summary(b).map((s) => `- ${clean(s)}`),
    "",
    "## Arms",
    "",
    table(
      ["arm", "what", "status", "quality", "time", "errors", "input tokens (all)", "of which cached", "output tokens"],
      b.arms.map((a) => [
        a.id,
        describe(a),
        measured(a) ? `${a.status} ${a.completed}/${a.planned}` : a.status,
        cell(a.quality, quality),
        `${a.timeouts && a.ms ? "at least " : ""}${cell(a.ms, seconds)}`,
        measured(a) ? errorsOf(a) : "n/a",
        cell(a.tokens?.input, whole),
        cell(a.tokens?.cachedInput, whole),
        cell(a.tokens?.output, whole),
      ]),
    ),
    "",
    `Means over cases, with a 95% interval in brackets from ${MIN_INTERVAL_CASES} cases up. Each interval is for its own figure and is not adjusted for looking at many pairs.`,
    TOKEN_CAVEAT,
  ];
  if (b.judge !== null) out.push("", clean(`Judge: ${b.judge}.`));
  const unproven = [...new Set(scored.filter((a) => a.provenLive === false).map((a) => a.adapter))];
  if (unproven.length > 0) out.push("", `Adapters not yet run live in this project: ${unproven.join(", ")}.`);

  const problems = b.arms.flatMap(problemsOf);
  if (problems.length > 0) out.push("", "## Problems", "", "`choose` will not pick an arm for a kind it is listed with here:", "", ...problems.map((p) => `- ${clean(p)}`));

  const failed = b.arms.filter((a) => a.errorReasons.length > 0);
  if (failed.length > 0) {
    const why = (a: BenchArm) => a.errorReasons.slice(0, 5).map((e) => `${e.count} x ${e.reason}`).join("; ") + (a.errorReasons.length > 5 ? `; and ${a.errorReasons.length - 5} other reasons` : "");
    out.push("", "## Errors", "", ...failed.map((a) => `- ${a.id}: ${clean(why(a))}`));
  }

  out.push("", "## Clear differences between pairs", "");
  if (b.comparisons.length === 0) {
    out.push("Fewer than two arms have results, so there is nothing to compare.");
  } else {
    const clear = b.comparisons.filter(isClear);
    const main = clear.filter((c) => c.scope === "all" || c.metric === "quality");
    if (main.length > 0) out.push(table(["cases of", "measure", "pair", "shared cases", "difference", "adjusted p"], main.map(comparisonRow)), "");
    if (main.some((c) => c.metric !== "quality" && c.lo !== null && c.hi !== null && c.lo < 0 && c.hi > 0)) {
      out.push("Where an interval crosses zero, nearly every case leans the same way but a few large ones decide the mean, so its size is uncertain.", "");
    }
    const inKinds = [...new Set(clear.map((c) => c.scope))].filter((s) => s !== "all").flatMap((scope) =>
      (["ms", "tokens"] as const).flatMap((metric) => {
        const rows = clear.filter((c) => c.scope === scope && c.metric === metric);
        return rows.length ? [`- ${clean(scope)}, ${metric === "ms" ? "faster" : "fewer tokens"}: ${leads(rows)}`] : [];
      }),
    );
    if (inKinds.length > 0) out.push("Time and tokens within one kind:", "", ...inKinds, "");
    const count = (metric: BenchComparison["metric"]) => {
      const rows = b.comparisons.filter((c) => c.metric === metric && c.verdict !== "not comparable");
      return `${rows.filter((c) => !isClear(c)).length} of ${rows.length} for ${MEASURES[metric]}`;
    };
    const kinds = new Set(b.comparisons.map((c) => c.scope)).size - 1;
    out.push(`No clear difference: ${count("quality")}, ${count("ms")} and ${count("tokens")}, counting each pair over all cases${kinds > 0 ? ` and within each of ${plural(kinds, "kind")}` : ""}. They are in bench.json.`);
    const apart = b.comparisons.filter((c) => c.verdict === "not comparable" && c.scope === "all").length;
    if (apart > 0) out.push(`Tokens were not compared for ${plural(apart, "pair")} from different labs or tools.`);
    out.push("Sign-flip test on shared cases, p adjusted by Holm over the pairs for each measure. Time and tokens use only cases that both arms answered.");
  }
  const notes = b.arms.flatMap((a) => a.notes.map((n) => `- ${a.id}: ${clean(n)}`));
  if (notes.length > 0) out.push("", "## Notes", "", ...notes);
  return `${out.join("\n")}\n`;
}
