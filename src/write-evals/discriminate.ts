// Does a case tell good from bad? That is asked of the case: the writer's good answer must pass it and a lazy one
// must fail it. The target's own runs then only sort it. A weakness is a case it fails now; a guard is one it passes
// now and fails without its instructions; one it passes with and without them is left out.

import type { Judge } from "../types.ts";
import { mapLimit } from "../util/concurrency.ts";
import { SkippedError, type Agent } from "./agent.ts";
import type { Case } from "./cases.ts";
import { attemptScore } from "../runner.ts";
import { attempt, lostIn, passRate, score, type Scored, type Version } from "./run.ts";

export const LAZY_ANSWER = "Thanks for your message. I can help with that. Please let me know if you have any questions or need anything further.";

const DIRECTIVE = /\b(must|never|always|only|do not|don't|cannot|refuse|ask|require[sd]?|should)\b/i;

/** The target with its directive lines cut; failing that its list items; failing that its second half. */
export function cutInstructions(text: string): string {
  const lines = text.split("\n");
  for (const drop of [(l: string) => DIRECTIVE.test(l), (l: string) => /^\s*([-*]|\d+\.)\s/.test(l)]) {
    const kept = lines.filter((l) => /^\s*#/.test(l) || !drop(l));
    if (kept.length < lines.length) return kept.join("\n");
  }
  return lines.slice(0, Math.ceil(lines.length / 2)).join("\n");
}

export interface Discrimination {
  id: string;
  /** Pass rates; null when not tried. A lost try counts against the full version and for a broken one. */
  current: number | null;
  reference: number | null;
  broken: { removed: number | null; cut: number | null; lazy: number | null };
  lost: number;
  /** "untested" when there is no target to try it on. Unset when flagged. */
  sort?: "weakness" | "guard" | "untested";
  /** The types of the checks the target failed. Never their messages, which quote its answers. */
  failed?: string[];
  /** The same rates on the case's own checks only, when it also has checks that most cases share. */
  own?: { current: number | null; removed: number | null; cut: number | null };
  /** Set when the case is to be left out of scoring. */
  flag?: string;
  note?: string;
}

export interface DiscriminateOptions {
  /** The target as it is. Undefined for a goal with no target. */
  current: Version | undefined;
  cases: readonly Case[];
  runner: Agent;
  judge: Judge | undefined;
  repeat: number;
  timeoutMs: number;
  concurrency: number;
}

/**
 * The checks of a case that are its own. A check that most cases share (a sign-off, a length limit) tests a house
 * rule, and alone would make every case look as if it told good from bad.
 */
function ownChecks(cases: readonly Case[]): Map<string, number[]> {
  const key = (a: Case["assert"][number]) => JSON.stringify([a.type, a.value]);
  const seen = new Map<string, number>();
  for (const c of cases) for (const k of new Set(c.assert.map(key))) seen.set(k, (seen.get(k) ?? 0) + 1);
  const shared = (k: string) => seen.get(k)! >= 3 && seen.get(k)! > cases.length / 2;
  const own = new Map<string, number[]>();
  for (const c of cases) {
    const mine = c.assert.flatMap((a, i) => (shared(key(a)) ? [] : [i]));
    if (mine.length > 0 && mine.length < c.assert.length) own.set(c.id, mine);
  }
  return own;
}

const onChecks = (a: Scored, mine: readonly number[]): Scored => ({ checks: a.checks, passed: a.passed === null ? null : attemptScore(mine.map((i) => a.checks[i]!)).passed });

type Sorted = Pick<Discrimination, "flag" | "note" | "sort">;

/** `failsNow` is whether any try of the target that was not lost failed; by default, whether it passed them all. */
export function verdictFor(d: Pick<Discrimination, "id" | "current" | "reference" | "broken" | "own">, hasTarget: boolean, failsNow = d.current !== null && d.current < 1): Sorted {
  if (d.reference === null) return { flag: "there is no checked example of a good answer, so it is not known that its checks can be passed" };
  if (d.reference < 1) return { flag: "the writer's own example of a good answer fails the checks" };
  if (d.broken.lazy === null) return { flag: "could not be tried, so it is not known to tell good from bad" };
  if (d.broken.lazy >= 1) return { flag: "does not tell good from bad: a lazy generic answer passes its checks" };
  if (!hasTarget) return { sort: "untested" };
  if (d.current === null) return { flag: "could not be tried on the target" };
  if (failsNow) return { sort: "weakness", note: `the current target fails this case (pass rate ${d.current})` };
  const on = d.own ?? { current: d.current, removed: d.broken.removed, cut: d.broken.cut };
  const without = Math.min(on.removed ?? 1, on.cut ?? 1);
  if (without >= 1) {
    const scope = d.own ? " on its own checks (those most cases share are set aside)" : "";
    return { flag: `no difference: the target passes it${scope} with and without its instructions` };
  }
  return { sort: "guard" };
}

/** 1 or 0 for the writer's example; null when there is none or it could not be checked. */
async function referenceRate(c: Case, judge: Judge | undefined): Promise<number | null> {
  if (c.reference === undefined) return null;
  const scored = await score(c, c.reference, judge);
  return scored.passed === null ? null : Number(scored.passed);
}

export async function discriminate(o: DiscriminateOptions): Promise<Discrimination[]> {
  const none: Version = { instructions: "" };
  const cut: Version | undefined = o.current && { ...o.current, instructions: cutInstructions(o.current.instructions) };
  let tries = 0;
  let lostRuns = 0;
  let lostReason = "";
  const own = ownChecks(o.cases);
  const results = await mapLimit(o.cases, o.concurrency, async (c) => {
    let lost = 0;
    let failsNow = false;
    let currentLost = true;
    const failed = new Set<string>();
    const mine = own.get(c.id);
    const rates = { current: null as number | null, removed: null as number | null, cut: null as number | null };
    const rate = async (name: keyof typeof rates, version: Version, lostPasses: boolean): Promise<number | null> => {
      const attempts = [];
      for (let i = 0; i < o.repeat; i++) attempts.push(await attempt(version, c, o.runner, o.judge, o.timeoutMs));
      tries += attempts.length;
      lost += lostIn(attempts);
      lostReason ||= attempts.find((a) => a.lost)?.lost ?? "";
      if (name === "current") {
        currentLost = attempts.every((a) => a.passed === null);
        failsNow = attempts.some((a) => a.passed === false);
        for (const a of attempts) a.checks.forEach((k, i) => a.passed === false && k.status !== "pass" && failed.add(c.assert[i]!.type));
      }
      if (mine) rates[name] = passRate(attempts.map((a) => onChecks(a, mine)), lostPasses);
      return passRate(attempts, lostPasses);
    };
    const d = {
      id: c.id,
      current: o.current ? await rate("current", o.current, false) : null,
      reference: await referenceRate(c, o.judge),
      // With no target, an agent with no instructions is not a broken version of anything.
      broken: { removed: o.current ? await rate("removed", none, true) : null, cut: cut ? await rate("cut", cut, true) : null, lazy: passRate([await score(c, LAZY_ANSWER, o.judge)], true) },
      ...(mine && o.current ? { own: rates } : {}),
    };
    lostRuns += lost;
    const verdict = verdictFor(currentLost && o.current ? { ...d, current: null } : d, o.current !== undefined, failsNow);
    if (verdict.note && failed.size > 0) verdict.note += `; failed check: ${[...failed].join(", ")}`;
    return { ...d, lost, ...(failed.size > 0 ? { failed: [...failed] } : {}), ...verdict };
  });
  if (tries > 0 && lostRuns === tries) throw new SkippedError(`every run of the runner was lost: ${lostReason}`);
  return results;
}
