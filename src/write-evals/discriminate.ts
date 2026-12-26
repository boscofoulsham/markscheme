// Does a case tell good from bad? Each case is tried on the target as it is and on deliberately broken versions
// of it. A case that no broken version does worse on than a good answer measures nothing, and is left out.

import type { Judge } from "../types.ts";
import { mapLimit } from "../util/concurrency.ts";
import type { Agent } from "./agent.ts";
import type { Case } from "./cases.ts";
import { attempt, passRate, score, type Version } from "./run.ts";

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
  /** Pass rates; null when nothing could be scored. */
  current: number | null;
  reference: number | null;
  broken: { removed: number | null; cut: number | null; lazy: number | null };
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

export function verdictFor(d: Omit<Discrimination, "flag" | "note">, hasTarget: boolean): Pick<Discrimination, "flag" | "note"> {
  if (d.reference !== null && d.reference < 1) return { flag: "the writer's own example of a good answer fails the checks" };
  const broken = Object.values(d.broken).filter((v): v is number => v !== null);
  if (broken.length === 0 || (hasTarget && d.current === null)) return { flag: "could not be tried, so it is not known to tell good from bad" };
  if (d.reference === null && d.current === null) return { flag: "there is no good answer to compare a broken one with" };
  const good = Math.max(d.reference ?? 0, d.current ?? 0);
  if (!broken.some((b) => b < good)) return { flag: `does not tell good from bad: good answers pass at ${good}, every broken version at ${Math.min(...broken)} or more` };
  if (hasTarget && d.current !== null && d.current < 1) return { note: `the current target fails this case (pass rate ${d.current}): a bad case or a real weakness` };
  return {};
}

export async function discriminate(o: DiscriminateOptions): Promise<Discrimination[]> {
  const none: Version = { instructions: "" };
  const cut: Version | undefined = o.current && { ...o.current, instructions: cutInstructions(o.current.instructions) };
  return mapLimit(o.cases, o.concurrency, async (c) => {
    let currentFailure: string | undefined;
    const rate = async (version: Version | undefined): Promise<number | null> => {
      if (!version) return null;
      const attempts = [];
      for (let i = 0; i < o.repeat; i++) attempts.push(await attempt(version, c, o.runner, o.judge, o.timeoutMs));
      if (version === o.current) currentFailure = attempts.find((a) => a.passed === false)?.checks.find((k) => k.status !== "pass")?.message;
      return passRate(attempts);
    };
    const d = {
      id: c.id,
      current: await rate(o.current),
      reference: c.reference === undefined ? null : passRate([await score(c, c.reference, o.judge)]),
      // With no target, an agent with no instructions is not a broken version of anything.
      broken: { removed: o.current ? await rate(none) : null, cut: await rate(cut), lazy: passRate([await score(c, LAZY_ANSWER, o.judge)]) },
    };
    const verdict = verdictFor(d, o.current !== undefined);
    if (verdict.note && currentFailure) verdict.note += ` (${currentFailure.slice(0, 300)})`;
    return { ...d, ...verdict };
  });
}
