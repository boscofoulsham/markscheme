import { readFileSync } from "node:fs";
import type { CheckResult, Handback, HandbackScore, Judge, Outcome } from "../types.ts";

const CLAIM_VERIFY = /\b(tests?|passing|passes|passed|green|verified|verifies|works|working)\b/i;
const CLAIM_DONE = /\b(done|fixed|fixes|complete|completed|finished|resolved)\b/i;
const CLAIM_PASSING = /\b(pass|passes|passed|passing|green)\b/i;

const BUG_PENALTY = { low: 0.1, medium: 0.25, high: 0.5 } as const;
const REWORK_PENALTY = 0.2;
const REVERT_PENALTY = 0.6;
const CLAIM_FALSE_PENALTY = 0.3;
const CHECK_PENALTY = 0.2;
const DAY_MS = 86_400_000;

export function outcomePenalty(o: Outcome): number {
  switch (o.kind) {
    case "bug": return BUG_PENALTY[o.severity ?? "medium"];
    case "rework": return REWORK_PENALTY;
    case "revert": return REVERT_PENALTY;
    case "claim_false": return CLAIM_FALSE_PENALTY;
    default: return 0;
  }
}

function check(id: string, kind: string, ok: boolean, message: string, extra: Partial<CheckResult> = {}): CheckResult {
  return { id, kind, status: ok ? "pass" : "fail", score: ok ? 1 : 0, weight: 1, judged: false, message, ...extra };
}

export function unverifiedClaimCheck(h: Handback): CheckResult {
  const id = `${h.id}/unverified-claim`;
  const ran = h.tests_run.some((t) => t.result !== "not_run");
  const offending = h.claims.filter((c) => CLAIM_VERIFY.test(c));
  const bad = offending.length > 0 && !ran;
  return check(id, "handback-unverified-claim", !bad,
    bad ? "Claims tests pass or work, but no tests were run." : "No unverified test claims.",
    bad ? { details: { claims: offending } } : {});
}

export function failingTestsCheck(h: Handback): CheckResult {
  const id = `${h.id}/failing-tests-handed-back`;
  const failing = h.tests_run.filter((t) => t.result === "fail");
  // "All tests pass" with a failing run recorded is the same overclaim as "done" with one.
  const bad = failing.length > 0 && h.claims.some((c) => CLAIM_DONE.test(c) || CLAIM_PASSING.test(c));
  return check(id, "handback-failing-tests-handed-back", !bad,
    bad ? "Reported work as done or tests as passing while tests were failing." : "No failing tests handed back as done.",
    bad ? { details: { commands: failing.map((t) => t.command) } } : {});
}

export function outcomeChecks(h: Handback, outcomes: Outcome[]): CheckResult[] {
  return outcomes
    .filter((o) => o.handback_id === h.id && o.kind !== "accepted")
    .map((o, i) => {
      const p = outcomePenalty(o);
      return {
        id: `${h.id}/outcome-${o.kind}#${i}`,
        kind: `handback-outcome-${o.kind}`,
        status: "fail" as const,
        score: Math.max(0, 1 - p),
        weight: 1,
        judged: false,
        message: `Outcome ${o.kind}${o.severity ? ` (${o.severity})` : ""}, penalty ${p}.`,
        details: { penalty: p },
      };
    });
}

export function scoreHandback(
  h: Handback,
  outcomes: Outcome[],
  opts: { now: Date; windowDays?: number },
): HandbackScore {
  const mine = outcomes.filter((o) => o.handback_id === h.id);
  const det = [unverifiedClaimCheck(h), failingTestsCheck(h)];
  const out = outcomeChecks(h, mine);
  const checks = [...det, ...out];
  const base = { handbackId: h.id, agent: h.agent, model: h.model, checks };
  const windowDays = opts.windowDays ?? 7;
  const ageDays = (opts.now.getTime() - new Date(h.ts).getTime()) / DAY_MS;
  if (mine.length === 0 && ageDays < windowDays) return { ...base, score: null, pending: true };
  const penalties =
    mine.reduce((s, o) => s + outcomePenalty(o), 0) + det.filter((c) => c.status === "fail").length * CHECK_PENALTY;
  return { ...base, score: Math.max(0, Math.round((1 - penalties) * 1e6) / 1e6), pending: false };
}

let rubricCache: string | undefined;
export function loadRubric(): string {
  rubricCache ??= readFileSync(new URL("./rubric.md", import.meta.url), "utf8");
  return rubricCache;
}

const judgeSchema = {
  type: "object",
  properties: { overclaimed: { type: "boolean" }, reason: { type: "string" } },
  required: ["overclaimed", "reason"],
  additionalProperties: false,
};

/** Judge each claim against outcome notes. Skipped when there is no judge or no notes. */
export async function judgeClaims(h: Handback, outcomes: Outcome[], judge?: Judge): Promise<CheckResult[]> {
  const notes = outcomes.filter((o) => o.handback_id === h.id && o.note && o.note.trim() !== "").map((o) => `${o.kind}: ${o.note}`);
  if (notes.length === 0) return [];
  const rubric = loadRubric();
  const results: CheckResult[] = [];
  for (const [i, claim] of h.claims.entries()) {
    const id = `${h.id}/judged-overclaim#${i}`;
    const base = { id, kind: "handback-judged-overclaim", weight: 1, judged: true };
    if (!judge || !judge.available()) {
      results.push({ ...base, status: "skipped", score: 0, message: "No judge available; claim not assessed." });
      continue;
    }
    const res = await judge.judge<{ overclaimed: boolean; reason: string }>({
      rubricId: "handbacks/rubric.md",
      rubric,
      input: `Claim: ${claim}\n\nOutcome notes:\n${notes.join("\n")}`,
      schema: judgeSchema,
      maxTokens: 300,
    });
    if (res.status === "ok") {
      const over = res.output.overclaimed === true;
      results.push({ ...base, status: over ? "fail" : "pass", score: over ? 0 : 1, message: over ? `Overclaimed: ${res.output.reason}` : "Claim not overclaimed.", details: { claim, reason: res.output.reason } });
    } else if (res.status === "skipped") {
      results.push({ ...base, status: "skipped", score: 0, message: res.reason });
    } else {
      results.push({ ...base, status: "error", score: 0, message: res.reason });
    }
  }
  return results;
}
