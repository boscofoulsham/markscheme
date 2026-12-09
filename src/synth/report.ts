// Terminal and JSON reports for markscheme synth. Generated text is never printed here: the report shows ids,
// counts and value names (checked when the dimensions file is read), and adapter reasons cleaned to one line.

import type { DimensionsSpec } from "./dimensions.ts";
import type { SynthResult } from "./pipeline.ts";
import type { CoverageReport } from "./sample.ts";

export const SYNTH_REPORT_SCHEMA = "markscheme.synth-report/v1";

export interface ReportContext {
  spec: DimensionsSpec;
  count: number;
  seed: number;
  dedupeThreshold: number;
  outPath: string;
}

const plural = (n: number, word: string, many = `${word}s`): string => `${n} ${n === 1 ? word : many}`;
const fixed = (x: number | null, digits = 2): string => (x === null ? "n/a" : x.toFixed(digits));
const percent = (covered: number, total: number): string => (total === 0 ? "n/a" : `${Math.round((100 * covered) / total)}%`);

function samplingLine(result: SynthResult, ctx: ReportContext): string {
  const { sample } = result;
  if (sample.mode === "full") {
    return `Sampling: all ${plural(sample.crossProduct, "combination")} (the full cross product is within --count ${ctx.count})`;
  }
  return `Sampling: stratified sample of ${sample.tuples.length} from ${sample.crossProduct} combinations, seed ${ctx.seed}`;
}

function coverageLines(coverage: CoverageReport): string[] {
  const lines = coverage.perDimension.map(
    (d) => `  ${d.dimension} (${plural(d.values.length, "value")}): ${d.values.map((v) => `${v.value} ${v.count}`).join(", ")}`,
  );
  if (coverage.pairs.length === 0) return [...lines, "  value pairs: n/a (one dimension)"];
  lines.push(`  value pairs: ${coverage.pairsCovered} of ${coverage.pairsTotal} (${percent(coverage.pairsCovered, coverage.pairsTotal)})`);
  for (const p of coverage.pairs) lines.push(`    ${p.dimensions[0]} x ${p.dimensions[1]}: ${p.covered} of ${p.total}`);
  return lines;
}

function generationLines(result: SynthResult): string[] {
  const g = result.generation;
  if (g.skippedReason !== undefined) {
    return [`Generation skipped: ${g.skippedReason}. Every candidate has an empty input for you to write.`];
  }
  const lines = [`Generation: ${g.generated} of ${result.sample.tuples.length} inputs written by ${g.judge}`];
  if (g.truncated > 0) lines.push(`  ${plural(g.truncated, "input")} cut to the size limit`);
  if (g.skipped > 0) lines.push(`  ${g.skipped} skipped by the judge`);
  for (const f of result.failures) lines.push(`  failed: ${f.id}: ${f.reason}`);
  return lines;
}

function dedupeLines(result: SynthResult, ctx: ReportContext): string[] {
  if (result.generation.generated === 0) return [];
  const lines = [`Near-duplicates (word 3-gram Jaccard at or above ${ctx.dedupeThreshold}): ${result.removed.length} removed`];
  for (const r of result.removed) {
    const relation = r.reason === "same words" ? "same words as" : "near-duplicate of";
    lines.push(`  ${r.id}: ${relation} ${r.similarTo} (similarity ${fixed(r.similarity)})`);
  }
  return lines;
}

function diversityLines(result: SynthResult): string[] {
  const d = result.diversity;
  if (d === null) return [];
  const lines = [
    `Diversity of the ${plural(d.inputs, "kept input")}`,
    `  mean pairwise distance: ${fixed(d.meanPairwiseDistance)} (1 - Jaccard of word sets: 0 identical, 1 no shared words)`,
    `  distinct-1: ${fixed(d.distinct1)}, distinct-2: ${fixed(d.distinct2)} (distinct word n-grams / all word n-grams)`,
    `  mean length: ${fixed(d.meanWords, 1)} words`,
  ];
  const kept = result.keptCoverage;
  if (kept.pairs.length > 0) lines.push(`  value pairs after near-duplicate removal: ${kept.pairsCovered} of ${kept.pairsTotal} (${percent(kept.pairsCovered, kept.pairsTotal)})`);
  lines.push(
    kept.missing.length === 0
      ? "  every value still appears after near-duplicate removal"
      : `  warning: these values no longer appear after near-duplicate removal: ${kept.missing.join(", ")}`,
  );
  return lines;
}

/** The terminal report. Sections are separated by blank lines. */
export function renderTextReport(result: SynthResult, ctx: ReportContext): string {
  const names = ctx.spec.dimensions.map((d) => d.name).join(" x ");
  const sections: string[][] = [
    [`markscheme synth: ${plural(result.sample.tuples.length, "tuple")} from ${plural(ctx.spec.dimensions.length, "dimension")} (${names})`, samplingLine(result, ctx)],
    ["Coverage of the sampled tuples", ...coverageLines(result.coverage)],
    generationLines(result),
    dedupeLines(result, ctx),
    diversityLines(result),
    [`Wrote ${plural(result.candidates.length, "candidate")} to ${ctx.outPath}. Review them before you copy any into markscheme.yml.`],
  ];
  return `${sections.filter((s) => s.length > 0).map((s) => s.join("\n")).join("\n\n")}\n`;
}

/** Machine-readable report for --json. */
export function toJsonReport(result: SynthResult, ctx: ReportContext): Record<string, unknown> {
  return {
    schema: SYNTH_REPORT_SCHEMA,
    out: ctx.outPath,
    options: { count: ctx.count, seed: ctx.seed, dedupe: ctx.dedupeThreshold },
    dimensions: ctx.spec.dimensions.map((d) => ({ name: d.name, values: d.values.map((v) => v.name) })),
    sampling: { mode: result.sample.mode, crossProduct: result.sample.crossProduct, tuples: result.sample.tuples.length },
    coverage: result.coverage,
    generation: result.generation,
    failures: result.failures,
    dedupe: {
      threshold: ctx.dedupeThreshold,
      removed: result.removed.map((r) => ({ id: r.id, similarTo: r.similarTo, similarity: r.similarity, reason: r.reason })),
    },
    keptCoverage: result.keptCoverage,
    diversity: result.diversity,
    candidates: result.candidates.length,
  };
}
