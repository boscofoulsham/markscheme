// Does a case tell good from bad? Each case is tried on the target as it is and on deliberately broken versions
// of it. A case that the target does no better on with its instructions than without them measures nothing about
// them, and is left out.

import type { Judge } from "../types.ts";
import { mapLimit } from "../util/concurrency.ts";
import { SkippedError, type Agent } from "./agent.ts";
import type { Case } from "./cases.ts";
import { attempt, lostIn, passRate, score, type Version } from "./run.ts";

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

export function verdictFor(d: Pick<Discrimination, "id" | "current" | "reference" | "broken">, hasTarget: boolean): Pick<Discrimination, "flag" | "note"> {
  if (d.reference !== null && d.reference < 1) return { flag: "the writer's own example of a good answer fails the checks" };
  const good = Math.max(d.reference ?? 0, d.current ?? 0);
  if (d.broken.lazy === null || (hasTarget && d.current === null)) return { flag: "could not be tried, so it is not known to tell good from bad" };
  if (good === 0) return { flag: "neither the target nor any example answer passes it, so its checks may be wrong" };
  if (d.broken.lazy >= good) return { flag: "does not tell good from bad: a lazy generic answer passes its checks as often as a good one" };
  if (!hasTarget) return {};
  const without = Math.min(d.broken.removed ?? 1, d.broken.cut ?? 1);
  if (without >= d.current!) {
    const weak = d.current! < 1 ? `; the target itself passes only ${d.current}, so this could be a real weakness` : "";
    return { flag: `the instructions make no difference here: pass rate ${d.current} with them, ${without} or more with them removed or cut${weak}` };
  }
  return d.current! < 1 ? { note: `the current target fails this case (pass rate ${d.current}): a bad case or a real weakness` } : {};
}

export async function discriminate(o: DiscriminateOptions): Promise<Discrimination[]> {
  const none: Version = { instructions: "" };
  const cut: Version | undefined = o.current && { ...o.current, instructions: cutInstructions(o.current.instructions) };
  let tries = 0;
  let lostRuns = 0;
  let lostReason = "";
  const results = await mapLimit(o.cases, o.concurrency, async (c) => {
    let lost = 0;
    let currentFailure: string | undefined;
    const rate = async (version: Version, lostPasses: boolean): Promise<number | null> => {
      const attempts = [];
      for (let i = 0; i < o.repeat; i++) attempts.push(await attempt(version, c, o.runner, o.judge, o.timeoutMs));
      tries += attempts.length;
      lost += lostIn(attempts);
      lostReason ||= attempts.find((a) => a.lost)?.lost ?? "";
      if (!lostPasses) currentFailure = attempts.find((a) => a.passed === false)?.checks.find((k) => k.status !== "pass")?.message;
      return passRate(attempts, lostPasses);
    };
    const d = {
      id: c.id,
      current: o.current ? await rate(o.current, false) : null,
      reference: c.reference === undefined ? null : passRate([await score(c, c.reference, o.judge)]),
      // With no target, an agent with no instructions is not a broken version of anything.
      broken: { removed: o.current ? await rate(none, true) : null, cut: cut ? await rate(cut, true) : null, lazy: passRate([await score(c, LAZY_ANSWER, o.judge)], true) },
    };
    lostRuns += lost;
    const verdict = verdictFor(d, o.current !== undefined);
    if (verdict.note && currentFailure) verdict.note += ` (${currentFailure.slice(0, 300)})`;
    return { ...d, lost, ...verdict };
  });
  if (tries > 0 && lostRuns === tries) throw new SkippedError(`every run of the runner was lost: ${lostReason}`);
  return results;
}
