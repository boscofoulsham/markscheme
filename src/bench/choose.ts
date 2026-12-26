// Picks one arm for one kind of job from bench.json.

import { mean } from "../stats/index.ts";
import { ALPHA, caseValue, comparePairs, measured, tokensComparable } from "./analyse.ts";
import type { Bench, BenchArm, BenchCase } from "./schema.ts";

/** Fewer shared cases of a kind than this is too little to choose on. */
export const MIN_KIND_CASES = 3;
export const DEFAULT_MIN_QUALITY = 0.8;

export interface ChooseOptions {
  kind: string;
  prefer?: "quality" | "speed" | "tokens";
  minQuality?: number;
  available?: string[];
  notLab?: string;
}

export interface Alternative {
  arm: string;
  adapter: string;
  model: string | null;
  effort: string | null;
  quality: number | null;
  ms: number | null;
  reason: string;
}

export interface Choice {
  schema: "markscheme.choice/v1";
  kind: string;
  /** null exactly when confidence is "none". */
  arm: string | null;
  adapter: string | null;
  model: string | null;
  effort: string | null;
  skill: string | null;
  reason: string;
  confidence: "clear" | "weak" | "none";
  alternatives: Alternative[];
}

interface Candidate {
  arm: BenchArm;
  cases: BenchCase[];
  quality: number;
  ms: number | null;
  tokens: number | null;
}

const average = (cases: readonly BenchCase[], metric: "quality" | "ms" | "tokens") => mean(cases.flatMap((c) => caseValue(c, metric) ?? []));
const show = (x: number) => x.toFixed(2);

function alternative(arm: BenchArm, reason: string, quality: number | null, ms: number | null): Alternative {
  return { arm: arm.id, adapter: arm.adapter, model: arm.model, effort: arm.effort, quality, ms, reason };
}

function against(best: Candidate, others: readonly Candidate[], metric: "quality" | "ms" | "tokens") {
  const onCommon = (c: Candidate) => ({ ...c.arm, cases: c.cases });
  return comparePairs(others.map((o) => ({ a: onCommon(best), b: onCommon(o) })), metric, "all");
}

type Cost = { metric: "weighted" | "ms" | "tokens"; value: (c: Candidate) => number; words: string };

/** What "cheaper or faster" means for this set of arms, from what can honestly be compared. */
function costOf(set: readonly Candidate[], prefer: "quality" | "speed" | "tokens"): Cost & { caveat: string } {
  const all = <T>(f: (c: Candidate) => T | null) => set.every((c) => f(c) !== null);
  const time: Cost = { metric: "ms", value: (c) => c.ms ?? Infinity, words: "fastest" };
  if (prefer === "speed") return { ...time, caveat: "" };
  if (all((c) => c.arm.tokenWeight) && all((c) => c.tokens)) {
    return { metric: "weighted", value: (c) => c.tokens! * c.arm.tokenWeight!, words: "cheapest by your token weights", caveat: "" };
  }
  if (prefer === "tokens") {
    if (all((c) => c.tokens) && set.every((c) => tokensComparable(c.arm, set[0]!.arm))) return { metric: "tokens", value: (c) => c.tokens!, words: "lowest in tokens", caveat: "" };
    return { ...time, caveat: " Token counts are missing or not comparable between labs, so time was used instead." };
  }
  return { ...time, caveat: "" };
}

export function chooseArm(bench: Bench, opts: ChooseOptions): Choice {
  const prefer = opts.prefer ?? "quality";
  const minQuality = opts.minQuality ?? DEFAULT_MIN_QUALITY;
  const out: Alternative[] = [];
  const none = (reason: string): Choice => ({ schema: "markscheme.choice/v1", kind: opts.kind, arm: null, adapter: null, model: null, effort: null, skill: null, reason, confidence: "none", alternatives: out });

  const eligible: Array<{ arm: BenchArm; cases: BenchCase[] }> = [];
  for (const arm of bench.arms) {
    const cases = arm.cases.filter((c) => c.kind === opts.kind && c.quality !== null);
    let why: string | undefined;
    if (!measured(arm)) why = `${arm.status}${arm.reason ? `: ${arm.reason}` : ""}`;
    else if (opts.available && !opts.available.includes(arm.adapter)) why = "not in --available";
    else if (opts.notLab !== undefined && arm.lab === opts.notLab) why = `from the excluded lab ${opts.notLab}`;
    else if (cases.length < MIN_KIND_CASES) why = `only ${cases.length} case${cases.length === 1 ? "" : "s"} of this kind`;
    if (why === undefined) eligible.push({ arm, cases });
    else out.push(alternative(arm, why, null, null));
  }
  if (eligible.length === 0) return none(`No arm has results on ${MIN_KIND_CASES} or more cases of kind "${opts.kind}" within the limits given.`);

  // Every candidate is judged on the same cases, so an arm that stopped early is not flattered by easy ones.
  const common = eligible.map((e) => new Set(e.cases.map((c) => c.caseId))).reduce((a, b) => new Set([...a].filter((id) => b.has(id))));
  if (common.size < MIN_KIND_CASES) return none(`The arms share only ${common.size} case(s) of kind "${opts.kind}", too few to choose between them.`);
  const candidates: Candidate[] = eligible.map((e) => {
    const cases = e.cases.filter((c) => common.has(c.caseId));
    return { arm: e.arm, cases, quality: average(cases, "quality")!, ms: average(cases, "ms"), tokens: average(cases, "tokens") };
  });
  const drop = (c: Candidate, why: string) => out.push(alternative(c.arm, why, c.quality, c.ms));

  const pool = candidates.filter((c) => c.quality >= minQuality - 1e-9);
  for (const c of candidates) if (!pool.includes(c)) drop(c, `quality ${show(c.quality)} is below the minimum of ${minQuality}`);
  if (pool.length === 0) return none(`No arm reached quality ${minQuality} on the ${common.size} cases of kind "${opts.kind}".`);

  const best = [...pool].sort((a, b) => b.quality - a.quality || (a.ms ?? Infinity) - (b.ms ?? Infinity))[0]!;
  const rest = pool.filter((c) => c !== best);
  const versusBest = against(best, rest, "quality");
  const contenders = [best, ...rest.filter((_, i) => versusBest[i]!.verdict !== "a better")];
  for (const c of rest) if (!contenders.includes(c)) drop(c, `clearly worse on quality than ${best.arm.id} (${show(c.quality)})`);

  const pick = (chosen: Candidate, confidence: "clear" | "weak", reason: string, others: string): Choice => {
    for (const c of contenders) if (c !== chosen) drop(c, others);
    const reported = chosen.arm.modelsReported;
    return {
      schema: "markscheme.choice/v1",
      kind: opts.kind,
      arm: chosen.arm.id,
      adapter: chosen.arm.adapter,
      model: chosen.arm.model ?? (reported.length === 1 ? reported[0]! : null),
      effort: chosen.arm.effort,
      skill: chosen.arm.skill?.path ?? null,
      reason,
      confidence,
      alternatives: out,
    };
  };
  const basis = `${common.size} cases of kind "${opts.kind}"`;

  if (pool.length === 1) return pick(best, "weak", `${best.arm.id} is the only arm that qualifies (quality ${show(best.quality)} on ${basis}); there is nothing to compare it with.`, "");
  if (prefer === "quality" && contenders.length === 1) {
    return pick(best, "clear", `${best.arm.id} is clearly better on quality (${show(best.quality)}) than every other qualifying arm on ${basis}.`, "");
  }

  const cost = costOf(contenders, prefer);
  const chosen = [...contenders].sort((a, b) => cost.value(a) - cost.value(b) || b.quality - a.quality || a.arm.id.localeCompare(b.arm.id))[0]!;
  if (contenders.length === 1) return pick(chosen, "weak", `${chosen.arm.id} is the only arm not clearly worse on quality on ${basis}.${cost.caveat}`, "");
  const others = contenders.filter((c) => c !== chosen);
  // "clear" only for a speed or token preference, and only when the difference in that measure is itself clear.
  const clear = prefer !== "quality" && cost.metric !== "weighted" && against(chosen, others, cost.metric).every((c) => c.verdict === "a better");
  const reason = `Quality is a tie between ${contenders.map((c) => `${c.arm.id} (${show(c.quality)})`).join(", ")}: no difference is clear at p < ${ALPHA} on ${basis}, which does not show they are equal. ${chosen.arm.id} is the ${cost.words} of them.${cost.caveat}`;
  return pick(chosen, clear ? "clear" : "weak", reason, "not clearly worse on quality, but not the one preferred");
}
