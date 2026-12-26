// Scores the loop governor on invented loop histories, and replays this repository's own secrets-redaction rounds.
//
//   node evals/loop-governor/run.ts [--split dev|held-out|all] [--replay] [--stall <rounds>]
//
// Dev may be used for tuning; held-out may not. Both sets and the governor were written by the same builder, so
// held-out guards against tuning, not against the builder's own idea of what a stuck loop looks like.
// No diagnoses are recorded here: the figure is the round at which the governor first stepped in.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { decide } from "../../src/loop/decide.ts";
import type { LoopAction, LoopLimits, LoopRound } from "../../src/loop/types.ts";
import { wilson } from "../../src/stats/index.ts";

export interface LoopCase {
  id: string;
  group: "stuck" | "healthy";
  about: string;
  /** The round a person following the two-in-a-row rule would have stopped patching. */
  expectBy?: number;
  rounds: LoopRound[];
}

export function loadCases(split: "dev" | "held-out"): LoopCase[] {
  return JSON.parse(readFileSync(new URL(`./${split}.json`, import.meta.url), "utf8")) as LoopCase[];
}

export function stepIn(rounds: readonly LoopRound[], limits: LoopLimits = {}): { round: number; action: LoopAction; reason: string } | undefined {
  for (let n = 1; n <= rounds.length; n++) {
    const d = decide(rounds.slice(0, n), [], limits);
    if (d.action !== "continue") return { round: n, action: d.action, reason: d.reasons[0] ?? "" };
  }
  return undefined;
}

interface Share {
  k: number;
  n: number;
  lo: number;
  hi: number;
}

const share = (k: number, n: number): Share => {
  const { lo, hi } = wilson(k, n);
  return { k, n, lo, hi };
};

export function score(cases: LoopCase[], limits: LoopLimits = {}) {
  const rows = cases.map((c) => {
    const step = stepIn(c.rounds, limits);
    return { id: c.id, group: c.group, about: c.about, rounds: c.rounds.length, expectBy: c.expectBy, step: step?.round, action: step?.action };
  });
  const stuck = rows.filter((r) => r.group === "stuck");
  const healthy = rows.filter((r) => r.group === "healthy");
  return {
    rows,
    missed: share(stuck.filter((r) => r.step === undefined).length, stuck.length),
    late: share(stuck.filter((r) => r.step !== undefined && r.step > (r.expectBy ?? Infinity)).length, stuck.length),
    falseAlarms: share(healthy.filter((r) => r.step !== undefined).length, healthy.length),
  };
}

const pct = (x: number): string => `${Math.round(x * 100)}%`;
const line = (name: string, s: Share): string => `${name}: ${s.k} of ${s.n} (95% interval ${pct(s.lo)} to ${pct(s.hi)})`;

/** Commits whose subject says they are a round of fixes to secret redaction (or a security review), not merges or docs. */
export function secretsSubjects(repo: string): string[] {
  const log = execFileSync("git", ["-C", repo, "log", "--reverse", "--no-merges", "--format=%s"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return log
    .split("\n")
    .filter((s) => /^(?:fix round \d+ )?secrets\b|^security (?:fixes|review)/i.test(s))
    .map((s) => s.slice(0, 500));
}

/** One commit is one round. Its subject, after the "... round N:" heading, is split into the items it names. */
export function replayRounds(subjects: readonly string[], kind?: string): LoopRound[] {
  return subjects.map((subject, i) => {
    const body = subject.replace(/^[^:]{0,60}:\s*/, "");
    const items = body.split(/[,;]\s+/).filter((s) => s.trim());
    return { at: `replay-${i + 1}`, failures: items.map((text) => (kind ? { text, kind } : { text })) };
  });
}

function replay(limits: LoopLimits): void {
  const subjects = secretsSubjects(fileURLToPath(new URL("../..", import.meta.url)));
  console.log(`\nReplay from commit subjects (not a live result): ${subjects.length} commits about secret redaction.`);
  subjects.forEach((s, i) => console.log(`  ${i + 1}. ${s}`));
  const describe = (rounds: LoopRound[], l: LoopLimits): string => {
    const step = stepIn(rounds, l);
    if (!step) return "never steps in";
    const evidence = decide(rounds.slice(0, step.round), [], l).message.split("\n").filter((x) => x.startsWith("  ")).join("\n");
    return `steps in at round ${step.round} of ${rounds.length} (${step.action}): ${step.reason}\n${evidence}`;
  };
  console.log(`Kinds guessed from the subject items: ${describe(replayRounds(subjects), limits)}`);
  console.log(`Kinds guessed, repeat rule only (stall rule off): ${describe(replayRounds(subjects), { ...limits, stallRounds: 0 })}`);
  console.log(`Every round labelled "secrets redaction" by hand (round 2 follows by construction): ${describe(replayRounds(subjects, "secrets redaction"), limits)}`);
}

function main(): void {
  const { values } = parseArgs({ options: { split: { type: "string", default: "all" }, replay: { type: "boolean" }, stall: { type: "string" } } });
  const limits: LoopLimits = values.stall === undefined ? {} : { stallRounds: Number(values.stall) };
  for (const split of ["dev", "held-out"] as const) {
    if (values.split !== "all" && values.split !== split) continue;
    const report = score(loadCases(split), limits);
    console.log(`\n${split}`);
    for (const r of report.rows) {
      const outcome = r.step === undefined ? "no step in" : `step in at round ${r.step} of ${r.rounds} (${r.action})`;
      console.log(`  ${r.group.padEnd(7)} ${r.id}: ${outcome}${r.expectBy ? `, wanted by ${r.expectBy}` : ""}`);
    }
    console.log(line("missed loops", report.missed));
    console.log(line("stepped in late", report.late));
    console.log(line("false alarms", report.falseAlarms));
  }
  if (values.replay) replay(limits);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
