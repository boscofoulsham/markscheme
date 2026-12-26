// Does a case tell good from bad? Each case is tried on the target as it is and on deliberately broken versions
// of it. A case that the target does no better on with its instructions than without them measures nothing about
// them, and is left out.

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

export function verdictFor(d: Pick<Discrimination, "id" | "current" | "reference" | "broken" | "own">, hasTarget: boolean): Pick<Discrimination, "flag" | "note"> {
  if (d.reference !== null && d.reference < 1) return { flag: "the writer's own example of a good answer fails the checks" };
  const good = Math.max(d.reference ?? 0, d.current ?? 0);
  if (d.broken.lazy === null || (hasTarget && d.current === null)) return { flag: "could not be tried, so it is not known to tell good from bad" };
  if (good === 0) return { flag: "neither the target nor any example answer passes it, so its checks may be wrong" };
  if (d.broken.lazy >= good) return { flag: "does not tell good from bad: a lazy generic answer passes its checks as often as a good one" };
  if (!hasTarget) return {};
  const on = d.own ?? { current: d.current, removed: d.broken.removed, cut: d.broken.cut };
  const without = Math.min(on.removed ?? 1, on.cut ?? 1);
  if (without >= on.current!) {
    const weak = on.current! < 1 ? `; the target itself passes only ${on.current}, so this could be a real weakness` : "";
    const scope = d.own ? " on its own checks (those most cases share are set aside)" : "";
    return { flag: `the instructions make no difference here${scope}: pass rate ${on.current} with them, ${without} or more with them removed or cut${weak}` };
  }
  return d.current! < 1 ? { note: `the current target fails this case (pass rate ${d.current}): a bad case or a real weakness` } : {};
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
    let currentFailure: string | undefined;
    const mine = own.get(c.id);
    const rates = { current: null as number | null, removed: null as number | null, cut: null as number | null };
    const rate = async (name: keyof typeof rates, version: Version, lostPasses: boolean): Promise<number | null> => {
      const attempts = [];
      for (let i = 0; i < o.repeat; i++) attempts.push(await attempt(version, c, o.runner, o.judge, o.timeoutMs));
      tries += attempts.length;
      lost += lostIn(attempts);
      lostReason ||= attempts.find((a) => a.lost)?.lost ?? "";
      if (!lostPasses) currentFailure = attempts.find((a) => a.passed === false)?.checks.find((k) => k.status !== "pass")?.message;
      if (mine) rates[name] = passRate(attempts.map((a) => onChecks(a, mine)), lostPasses);
      return passRate(attempts, lostPasses);
    };
    const d = {
      id: c.id,
      current: o.current ? await rate("current", o.current, false) : null,
      reference: c.reference === undefined ? null : passRate([await score(c, c.reference, o.judge)]),
      // With no target, an agent with no instructions is not a broken version of anything.
      broken: { removed: o.current ? await rate("removed", none, true) : null, cut: cut ? await rate("cut", cut, true) : null, lazy: passRate([await score(c, LAZY_ANSWER, o.judge)], true) },
      ...(mine && o.current ? { own: rates } : {}),
    };
    lostRuns += lost;
    const verdict = verdictFor(d, o.current !== undefined);
    if (verdict.note && currentFailure) verdict.note += ` (${currentFailure.slice(0, 300)})`;
    return { ...d, lost, ...verdict };
  });
  if (tries > 0 && lostRuns === tries) throw new SkippedError(`every run of the runner was lost: ${lostReason}`);
  return results;
}
