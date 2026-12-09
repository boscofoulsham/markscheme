// The synth pipeline without file or terminal I/O: sample tuples, generate inputs, remove near-duplicates and
// measure coverage and diversity.

import { slugify } from "../review/export.ts";
import type { Judge } from "../types.ts";
import { removeNearDuplicates } from "./dedupe.ts";
import type { Removal } from "./dedupe.ts";
import type { DimensionsSpec } from "./dimensions.ts";
import { diversityOf } from "./diversity.ts";
import type { DiversityReport } from "./diversity.ts";
import { generateInputs } from "./generate.ts";
import type { Generation } from "./generate.ts";
import type { CandidateNote, ReviewCandidate, ReviewRemoval } from "./review-file.ts";
import { coverageOf, sampleTuples } from "./sample.ts";
import type { CoverageReport, Sample, Tuple } from "./sample.ts";

export interface SynthOptions {
  count: number;
  seed: number;
  /** Jaccard similarity of word 3-gram sets at or above which a later input is removed. */
  dedupeThreshold: number;
}

export interface GenerationSummary {
  judge: string;
  generated: number;
  failed: number;
  skipped: number;
  truncated: number;
  /** Set when no input was generated because the judge is not available. */
  skippedReason?: string;
}

export interface SynthResult {
  sample: Sample;
  /** Coverage of every sampled tuple. */
  coverage: CoverageReport;
  generation: GenerationSummary;
  removed: ReviewRemoval[];
  /** Coverage of the candidates left after near-duplicate removal. */
  keptCoverage: CoverageReport;
  /** Diversity of the kept generated inputs; null when none were generated. */
  diversity: DiversityReport | null;
  candidates: ReviewCandidate[];
  failures: Array<{ id: string; reason: string }>;
}

interface Draft {
  id: string;
  tuple: Tuple;
  vars: Record<string, string>;
  generation: Generation;
}

/** Case ids from the value names, made unique with a numeric suffix when two slugs collide. */
export function candidateIds(spec: DimensionsSpec, tuples: readonly Tuple[]): string[] {
  const used = new Set<string>();
  return tuples.map((tuple) => {
    const base = `synth-${slugify(spec.dimensions.map((d, i) => d.values[tuple[i] as number]?.name ?? "").join("-"))}`;
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    return id;
  });
}

function varsOf(spec: DimensionsSpec, tuple: Tuple): Record<string, string> {
  return Object.fromEntries(spec.dimensions.map((d, i) => [d.name, d.values[tuple[i] as number]?.name ?? ""]));
}

function summarise(judge: Judge, drafts: readonly Draft[], skippedReason: string | undefined): GenerationSummary {
  const count = (status: Generation["status"]) => drafts.filter((d) => d.generation.status === status).length;
  return {
    judge: judge.id,
    generated: count("ok"),
    failed: count("failed"),
    skipped: count("skipped"),
    truncated: drafts.filter((d) => d.generation.status === "ok" && d.generation.truncated).length,
    ...(skippedReason === undefined ? {} : { skippedReason }),
  };
}

function noteFor(generation: Generation): CandidateNote | undefined {
  if (generation.status === "ok") return generation.truncated ? "truncated" : undefined;
  return generation.status;
}

function inputOf(generation: Generation): string {
  return generation.status === "ok" ? generation.input : "";
}

/** Runs the pipeline. Throws a RangeError when `count` cannot cover every value (see sampleTuples). */
export async function synthesise(spec: DimensionsSpec, judge: Judge, options: SynthOptions): Promise<SynthResult> {
  const sizes = spec.dimensions.map((d) => d.values.length);
  const sample = sampleTuples(sizes, options.count, options.seed);
  const ids = candidateIds(spec, sample.tuples);
  const run = await generateInputs(spec, sample.tuples, judge);
  const drafts: Draft[] = sample.tuples.map((tuple, i) => ({
    id: ids[i] as string,
    tuple,
    vars: varsOf(spec, tuple),
    generation: run.results[i] as Generation,
  }));

  const generated = drafts.filter((d) => d.generation.status === "ok");
  const dedupe = removeNearDuplicates(
    generated.map((d) => ({ id: d.id, text: inputOf(d.generation) })),
    options.dedupeThreshold,
  );
  const removals = new Map<string, Removal>(dedupe.removed.map((r) => [r.id, r]));
  const kept = drafts.filter((d) => !removals.has(d.id));
  const byId = new Map(drafts.map((d) => [d.id, d]));

  const removed: ReviewRemoval[] = dedupe.removed.map((r) => {
    const draft = byId.get(r.id) as Draft;
    return { id: r.id, input: inputOf(draft.generation), vars: draft.vars, similarTo: r.similarTo, similarity: r.similarity, reason: r.reason };
  });
  const keptInputs = kept.filter((d) => d.generation.status === "ok").map((d) => inputOf(d.generation));

  return {
    sample,
    coverage: coverageOf(spec.dimensions, sample.tuples),
    generation: summarise(judge, drafts, run.skippedReason),
    removed,
    keptCoverage: coverageOf(spec.dimensions, kept.map((d) => d.tuple)),
    diversity: keptInputs.length === 0 ? null : diversityOf(keptInputs),
    candidates: kept.map((d) => {
      const note = noteFor(d.generation);
      return { id: d.id, input: inputOf(d.generation), vars: d.vars, ...(note === undefined ? {} : { note }) };
    }),
    failures: drafts.flatMap((d) => (d.generation.status === "failed" ? [{ id: d.id, reason: d.generation.reason }] : [])),
  };
}
