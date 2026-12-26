// Picks one arm for one kind of job from bench.json, among the arms that bench lists no problems for (problems.ts).

import { mean } from "../stats/index.ts";
import { ALPHA, allPairs, caseValue, comparePairs, tokensComparable, type Metric } from "./analyse.ts";
import { isPlaceholderModel } from "./arms.ts";
import { serviceErrors } from "./problems.ts";
import type { Bench, BenchArm, BenchCase, BenchComparison } from "./schema.ts";

/** Fewer cases of a kind than this is too little to choose on. */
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
  skill: string | null;
  quality: number | null;
  ms: number | null;
  reason: string;
}

type Confidence = "clear" | "weak" | "none";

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
  /** The lower of the two below. */
  confidence: Confidence;
  /** How sure it is that the arm is best on quality. */
  confidenceQuality: Confidence;
  /** How sure it is that the arm is the fastest, or lowest in tokens, of the tied ones. null when that decided nothing. */
  confidenceCost: Confidence | null;
  /** The judge whose verdicts were used, or null when no check needed one. */
  judge: string | null;
  alternatives: Alternative[];
}

interface Candidate {
  /** Holds only the cases of the kind asked for. */
  arm: BenchArm;
  quality: number;
  ms: number | null;
  /** Attempts that ended in an error, time-outs included. */
  errors: number;
  /** Attempts that got a second start, or a second try by the judge. */
  rerun: number;
}

const show = (x: number) => x.toFixed(2);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function modelOf(arm: BenchArm): string | null {
  const reported = arm.modelsReported.filter((m) => !isPlaceholderModel(m));
  return arm.model ?? (reported.length === 1 ? reported[0]! : null);
}

function alternative(arm: BenchArm, reason: string, quality: number | null, ms: number | null): Alternative {
  return { arm: arm.id, adapter: arm.adapter, model: modelOf(arm), effort: arm.effort, skill: arm.skill?.path ?? null, quality, ms, reason };
}

/** Said of an arm that was not picked. */
function errorsOf(arm: BenchArm, cases: readonly BenchCase[]): string {
  const n = cases.reduce((sum, c) => sum + c.errors, 0);
  if (n === 0) return "";
  return `; it had ${n === 1 ? "1 error or time-out" : `${n} errors or time-outs`}${serviceErrors(arm) ? ", and all its errors look like the network or the service" : ""}`;
}

/** True when `rows` show x as clearly better than y. */
const beats = (rows: readonly BenchComparison[], x: string, y: string): boolean =>
  rows.some((r) => (r.a === x && r.b === y && r.verdict === "a better") || (r.a === y && r.b === x && r.verdict === "b better"));

type Cost = { metric: "weighted" | "ms" | "tokens"; of: Map<Candidate, number>; words: string; caveat: string; /** False when no case was answered by them all. */ comparable: boolean };

/** What "cheaper or faster" means for this set of arms, from what can honestly be compared: cases they all answered. */
function costOf(set: readonly Candidate[], prefer: "quality" | "speed" | "tokens"): Cost {
  const answeredBy = (c: Candidate) => new Set(c.arm.cases.filter((x) => x.errors < x.attempts).map((x) => x.caseId));
  const common = set.map(answeredBy).reduce((a, b) => new Set([...a].filter((id) => b.has(id))));
  const average = (c: Candidate, metric: Metric): number | null => {
    const values = c.arm.cases.filter((x) => common.has(x.caseId)).map((x) => caseValue(x, metric));
    return values.includes(null) ? null : mean(values as number[]);
  };
  const time: Cost = { metric: "ms", of: new Map(set.map((c) => [c, average(c, "ms") ?? Infinity])), words: "fastest", caveat: "", comparable: common.size > 0 };
  if (prefer === "speed" || !time.comparable) return time;
  const tokens = new Map(set.map((c) => [c, average(c, "tokens")]));
  const counted = [...tokens.values()].every((t) => t !== null);
  if (counted && set.every((c) => c.arm.tokenWeight !== null)) {
    return { metric: "weighted", of: new Map(set.map((c) => [c, tokens.get(c)! * c.arm.tokenWeight!])), words: "cheapest by your token weights", caveat: "", comparable: true };
  }
  if (prefer === "quality") return time;
  if (counted && set.every((c) => tokensComparable(c.arm, set[0]!.arm))) return { metric: "tokens", of: tokens as Map<Candidate, number>, words: "lowest in tokens", caveat: "", comparable: true };
  return { ...time, caveat: " Token counts are missing or not comparable between labs, so time was used instead." };
}

export function chooseArm(bench: Bench, opts: ChooseOptions): Choice {
  const prefer = opts.prefer ?? "quality";
  const minQuality = opts.minQuality ?? DEFAULT_MIN_QUALITY;
  const out: Alternative[] = [];
  const none = (reason: string): Choice => ({ schema: "markscheme.choice/v1", kind: opts.kind, arm: null, adapter: null, model: null, effort: null, skill: null, reason, confidence: "none", confidenceQuality: "none", confidenceCost: null, judge: bench.judge, alternatives: out });

  const known: Array<{ id: string; kind: string }> = [...bench.cases, ...bench.arms.flatMap((a) => a.cases.map((c) => ({ id: c.caseId, kind: c.kind })))];
  const total = new Set(known.filter((c) => c.kind === opts.kind).map((c) => c.id)).size;
  if (total === 0) return none(`This bench has no cases of kind "${opts.kind}". It has: ${[...new Set(known.map((c) => c.kind))].sort().join(", ") || "no kinds"}.`);
  if (total < MIN_KIND_CASES) return none(`This bench has only ${plural(total, "case")} of kind "${opts.kind}", too few to choose on.`);

  const candidates: Candidate[] = [];
  for (const arm of bench.arms) {
    const cases = arm.cases.filter((c: BenchCase) => c.kind === opts.kind);
    const problems = arm.kinds[opts.kind]?.problems ?? ["bench.json has nothing on this arm for this kind"];
    let why: string | undefined;
    if (problems.length > 0) why = `has ${plural(problems.length, "problem")}: ${problems.join("; ")}`;
    else if (opts.available && !opts.available.includes(arm.adapter)) why = "not in --available";
    else if (opts.notLab !== undefined && arm.lab === null) why = "its lab is not known, so it could be the excluded one; set generic.lab in config.yml";
    else if (opts.notLab !== undefined && arm.lab === opts.notLab) why = `from the excluded lab ${opts.notLab}`;
    if (why !== undefined) out.push(alternative(arm, why + errorsOf(arm, cases), null, null));
    else {
      candidates.push({ arm: { ...arm, cases }, quality: mean(cases.map((c) => c.quality ?? 0)) ?? 0, ms: mean(cases.flatMap((c) => c.ms ?? [])), errors: cases.reduce((n, c) => n + c.errors, 0), rerun: arm.kinds[opts.kind]!.rerun });
    }
  }
  if (candidates.length === 0) return none(`No arm is free of problems on kind "${opts.kind}" and within the limits given.`);
  const drop = (c: Candidate, why: string) => out.push(alternative(c.arm, why + errorsOf(c.arm, c.arm.cases), c.quality, c.ms));

  const pool = candidates.filter((c) => c.quality >= minQuality - 1e-9);
  for (const c of candidates) if (!pool.includes(c)) drop(c, `quality ${show(c.quality)} is below the minimum of ${minQuality}`);
  if (pool.length === 0) return none(`No arm reached quality ${minQuality} on the ${total} cases of kind "${opts.kind}".`);

  const reported = (scope: string) => bench.comparisons.filter((r) => r.metric === "quality" && r.scope === scope);
  const pairs = allPairs(pool.map((c) => c.arm));
  const here = [...comparePairs(pairs, "quality", "all"), ...reported(opts.kind)];
  // An arm's doubtful cases of another kind must not decide this one.
  const sound = new Set(bench.arms.filter((a) => Object.values(a.kinds).every((k) => k.problems.length === 0)).map((a) => a.id));
  const overall = reported("all").filter((r) => sound.has(r.a) && sound.has(r.b));
  const basis = `${total} cases of kind "${opts.kind}"`;
  const overallMean = (id: string) => mean(bench.arms.find((a) => a.id === id)!.cases.map((c) => c.quality ?? 0)) ?? 0;
  /** Why an arm is out, naming the cases that show it. Over all cases only an arm that did as well on this kind can win. */
  const outdone = (y: Candidate): { by: Candidate; why: string; overall: boolean } | undefined => {
    const inKind = pool.find((x) => beats(here, x.arm.id, y.arm.id));
    if (inKind) return { by: inKind, overall: false, why: `clearly worse on quality than ${inKind.arm.id} on ${basis} (${show(y.quality)} against ${show(inKind.quality)})` };
    const x = pool.find((c) => c.quality >= y.quality - 1e-9 && beats(overall, c.arm.id, y.arm.id));
    const all = new Set(known.map((c) => c.id)).size;
    return x && { by: x, overall: true, why: `clearly worse on quality than ${x.arm.id} over all ${all} cases (${show(overallMean(y.arm.id))} against ${show(overallMean(x.arm.id))})` };
  };
  const lost = new Map(pool.flatMap((c) => { const o = outdone(c); return o ? [[c, o] as const] : []; }));
  const contenders = pool.filter((c) => !lost.has(c));
  for (const [c, { why }] of lost) drop(c, why);
  if (contenders.length === 0) return none(`Every arm is clearly worse on quality than another, over this kind or over all cases, so there is no safe pick for kind "${opts.kind}".`);

  const secondStarts = pool.filter((c) => c.rerun > 0);
  const pick = (chosen: Candidate, lead: "clear" | "weak", costs: "clear" | "weak" | null, reason: string): Choice => {
    const quality = secondStarts.length > 0 ? "weak" : lead;
    for (const c of contenders) if (c !== chosen) drop(c, "not clearly worse on quality, but not the one preferred");
    const { arm } = chosen;
    return { schema: "markscheme.choice/v1", kind: opts.kind, arm: arm.id, adapter: arm.adapter, model: modelOf(arm), effort: arm.effort, skill: arm.skill?.path ?? null, reason, confidence: costs === "weak" ? "weak" : quality, confidenceQuality: quality, confidenceCost: costs, judge: bench.judge, alternatives: out };
  };
  const erred = contenders.filter((c) => c.errors > 0).map((c) => ` ${c.arm.id} had ${c.errors === 1 ? "1 error or time-out" : `${c.errors} errors or time-outs`}.`).join("") +
    secondStarts.map((c) => ` ${c.arm.id} had ${plural(c.rerun, "attempt")} that needed a second start or a second try by the judge, so this is at most weak.`).join("");
  const setAside = [...lost].filter(([, o]) => o.overall).map(([c, { why }]) => ` ${c.arm.id} was left out: ${why}.`).join("");

  if (contenders.length === 1) {
    const [only] = contenders as [Candidate];
    const below = candidates.filter((c) => !pool.includes(c)).map((c) => `${c.arm.id} (${show(c.quality)})`);
    if (pool.length === 1 && below.length > 0) return pick(only, "weak", null, `${only.arm.id} is the only arm at or above quality ${minQuality} (${show(only.quality)} on ${basis}). Below it: ${below.join(", ")}.${erred}`);
    if (pool.length === 1) return pick(only, "weak", null, `${only.arm.id} is the only arm that qualifies (quality ${show(only.quality)} on ${basis}); there is nothing to compare it with.${erred}`);
    if (pool.every((c) => c === only || beats(here, only.arm.id, c.arm.id))) {
      return pick(only, "clear", null, `${only.arm.id} is clearly better on quality (${show(only.quality)}) than every other qualifying arm on ${basis}.${erred}`);
    }
    return pick(only, "weak", null, `${only.arm.id} (quality ${show(only.quality)} on ${basis}) is the only arm left, but it is not clearly better than each of the others on this kind alone.${setAside}${erred}`);
  }

  const cost = costOf(contenders, prefer);
  const byCost = (a: Candidate, b: Candidate) => cost.of.get(a)! - cost.of.get(b)! || 0;
  const byQuality = (a: Candidate, b: Candidate) => (Math.abs(a.quality - b.quality) < 1e-9 ? 0 : b.quality - a.quality);
  const order = prefer === "quality" ? [byQuality, byCost] : [byCost, byQuality];
  const chosen = [...contenders].sort((a, b) => order[0]!(a, b) || order[1]!(a, b) || a.errors - b.errors || a.arm.id.localeCompare(b.arm.id))[0]!;
  const tie = `Quality is a tie between ${contenders.map((c) => `${c.arm.id} (${show(c.quality)})`).join(", ")}: no difference is clear at p < ${ALPHA} on ${basis}, which does not show they are equal.`;
  // A lead in time or tokens is clear only when it is itself tested as clear, and not bought with more errors.
  const { metric } = cost;
  const leads = (others: readonly Candidate[]): "clear" | "weak" => {
    const rows = metric === "weighted" ? [] : comparePairs(allPairs([chosen, ...others].map((c) => c.arm)), metric, "all");
    return others.every((c) => beats(rows, chosen.arm.id, c.arm.id) && chosen.errors <= c.errors) ? "clear" : "weak";
  };
  if (!cost.comparable) {
    return pick(chosen, "weak", null, `${tie} No case was answered by all of them, so their time and tokens cannot be compared; ${chosen.arm.id} was taken for its score, then for fewer errors, then by name.${setAside}${erred}`);
  }
  if (prefer === "quality") {
    const top = contenders.filter((c) => byQuality(c, chosen) === 0);
    const why = top.length === 1 ? `${chosen.arm.id} has the highest score, but the lead is not clear, so this is a weak pick.` : `${chosen.arm.id} is the ${cost.words} of the ${top.length} arms that share the highest score, so this is a weak pick.`;
    return pick(chosen, "weak", top.length === 1 ? null : leads(top.filter((c) => c !== chosen)), `${tie} ${why}${setAside}${erred}`);
  }
  return pick(chosen, "weak", leads(contenders.filter((c) => c !== chosen)), `${tie} ${chosen.arm.id} is the ${cost.words} of them on the cases they all answered.${cost.caveat}${setAside}${erred}`);
}
