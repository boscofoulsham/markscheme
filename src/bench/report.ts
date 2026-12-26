// bench.md: the same figures as bench.json, for people.

import { markdownCell } from "../util/markdown.ts";
import { measured } from "./analyse.ts";
import type { Bench, BenchArm, BenchComparison, Summary } from "./schema.ts";

const fixed = (digits: number) => (x: number) => x.toFixed(digits);
const quality = fixed(2);
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const whole = fixed(0);

function cell(s: Summary | null | undefined, format: (x: number) => string): string {
  if (!s) return "n/a";
  return s.lo === null || s.hi === null ? `${format(s.mean)} (one case, no interval)` : `${format(s.mean)} [${format(s.lo)}, ${format(s.hi)}]`;
}

const row = (cells: string[]) => `| ${cells.map((c) => markdownCell(c)).join(" | ")} |`;
const table = (head: string[], rows: string[][]) => [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");

const describe = (a: BenchArm) => [a.adapter, a.model ?? "default model", ...(a.effort ? [`effort ${a.effort}`] : []), ...(a.skill ? ["with skill"] : [])].join(", ");

export const TOKEN_CAVEAT = "Token counts are not comparable between labs: each tool counts in its own way. Compare them only within one lab.";

function comparisonRow(c: BenchComparison): string[] {
  const format = c.metric === "quality" ? quality : c.metric === "ms" ? seconds : whole;
  const diff = c.meanDiff === null ? "n/a" : `${format(c.meanDiff)}${c.lo === null || c.hi === null ? "" : ` [${format(c.lo)}, ${format(c.hi)}]`}`;
  const verdict = c.verdict === "a better" ? `${c.a} is better` : c.verdict === "b better" ? `${c.b} is better` : c.verdict;
  let power = "n/a";
  if (c.detectable !== null) power = format(c.detectable);
  else if (c.minChangedCases !== null && c.n < c.minChangedCases) power = `nothing: needs ${c.minChangedCases} or more cases`;
  return [`${c.b} minus ${c.a}`, c.metric === "ms" ? "time" : c.metric, String(c.n), diff, c.pAdjusted === null ? "n/a" : c.pAdjusted.toFixed(3), verdict, power];
}

export function renderBench(b: Bench): string {
  const scored = b.arms.filter(measured);
  const out = [
    `# Bench: ${b.suite}`,
    "",
    `${b.cases.length} case${b.cases.length === 1 ? "" : "s"}, ${b.repeat} attempt${b.repeat === 1 ? "" : "s"} each, seed ${b.seed}. Means over cases with 95% intervals that resample whole cases. An interval of zero width means every case gave the same figure, not that the figure is certain.`,
    "",
    "## Arms",
    "",
    table(
      ["arm", "what", "status", "attempts", "quality", "time", "input tokens (all)", "of which cached", "output tokens"],
      b.arms.map((a) => [
        a.id,
        describe(a),
        a.reason ? `${a.status}: ${a.reason}` : a.status,
        `${a.completed}/${a.planned}${a.errors ? ` (${a.errors} errored)` : ""}`,
        cell(a.quality, quality),
        cell(a.ms, seconds),
        cell(a.tokens?.input, whole),
        cell(a.tokens?.cachedInput, whole),
        cell(a.tokens?.output, whole),
      ]),
    ),
    "",
    TOKEN_CAVEAT,
  ];
  const unproven = [...new Set(scored.filter((a) => a.provenLive === false).map((a) => a.adapter))];
  if (unproven.length > 0) out.push("", `Adapters not yet run live in this project: ${unproven.join(", ")}.`);
  const notes = b.arms.flatMap((a) => a.notes.map((n) => `- ${a.id}: ${n.replace(/\s+/g, " ")}`));
  if (notes.length > 0) out.push("", "## Notes", "", ...notes);
  const scopes = [...new Set(b.comparisons.map((c) => c.scope))];
  for (const scope of scopes) {
    out.push(
      "",
      `## Paired differences: ${scope === "all" ? "all cases" : `kind ${scope}`}`,
      "",
      "Shared cases only. Sign-flip test, p adjusted by Holm over the pairs of arms for each measure. \"Could have shown\" is the difference these cases had about an 80% chance of detecting.",
      "",
      table(["pair", "measure", "cases", "difference", "adjusted p", "verdict", "could have shown"], b.comparisons.filter((c) => c.scope === scope).map(comparisonRow)),
    );
  }
  if (scopes.length === 0) out.push("", "Fewer than two arms have results, so there is nothing to compare.");
  return `${out.join("\n")}\n`;
}
