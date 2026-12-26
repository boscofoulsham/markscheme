// Runs one case input against a version of the target through an agent adapter, and scores an answer with the
// suite's own checks.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentResult } from "../agents/types.ts";
import { evaluateAssertion } from "../assertions.ts";
import { promptFor } from "../bench/arms.ts";
import { attemptScore } from "../runner.ts";
import type { Assertion, CheckResult, Judge } from "../types.ts";
import { ask, SkippedError, tempDir, type Agent } from "./agent.ts";
import { copyTarget, overwriteInstructions, type Target } from "./target.ts";

export interface Version {
  /** The instructions the agent gets. Empty: the input alone. */
  instructions: string;
  /** A repo or skill target is also given as a folder the agent can read. */
  folder?: Target;
  /** One file of the folder, given this text in the copy. Without it, other instructions replace the instruction files. */
  replace?: { file: string; text: string };
  exclude?: readonly string[];
}

export function promptWith(instructions: string, input: string): string {
  if (!instructions.trim()) return input;
  return promptFor({ id: "target", adapter: "fake", skill: { path: "target", name: "target", text: instructions, sha256: "" } }, input);
}

export async function runInput(version: Version, input: string, agent: Agent, timeoutMs: number): Promise<AgentResult> {
  const temp = tempDir("markscheme-case-");
  const folder = temp.path;
  try {
    if (version.folder) {
      copyTarget(version.folder, folder, version.exclude);
      if (version.replace) {
        const file = join(folder, version.replace.file);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, version.replace.text);
      } else if (version.instructions !== version.folder.instructions) overwriteInstructions(version.folder, folder, version.instructions);
    }
    let prompt = promptWith(version.instructions, input);
    if (version.folder?.kind === "skill" && version.instructions.trim()) prompt = `The skill's other files are in the current folder.\n\n${prompt}`;
    return await ask(agent, { prompt, cwd: folder, tools: version.folder ? "read" : "none", timeoutMs });
  } finally {
    temp.remove();
  }
}

export interface Scored {
  /** Null when the answer could not be fully checked, so it counts neither way. */
  passed: boolean | null;
  checks: CheckResult[];
}

export async function score(c: { id: string; input: string; assert: Assertion[] }, output: string, judge: Judge | undefined): Promise<Scored> {
  const checks: CheckResult[] = [];
  for (const [index, a] of c.assert.entries()) {
    checks.push(await evaluateAssertion(a, { caseId: c.id, index, output, input: c.input, exitCode: 0, ...(judge ? { judge } : {}) }));
  }
  // A judge that cannot run stops everything, like a runner that cannot: no case is scored on part of its checks.
  const skipped = checks.find((k) => k.judged && k.status === "skipped");
  if (skipped) throw new SkippedError(skipped.message);
  const unchecked = checks.some((k) => k.status === "skipped" || (k.judged && k.status === "error"));
  return { passed: unchecked ? null : attemptScore(checks).passed, checks };
}

export interface Attempt extends Scored {
  output: string;
  ms: number;
  tokens: number;
  /** Set when the try was lost: no answer, or an answer that could not be judged. */
  lost?: string;
  /** The first try was lost, and this is the second. */
  retried?: true;
}

async function once(version: Version, c: { id: string; input: string; assert: Assertion[] }, runner: Agent, judge: Judge | undefined, timeoutMs: number): Promise<Attempt> {
  const r = await runInput(version, c.input, runner, timeoutMs);
  if (r.status === "skipped") throw new SkippedError(r.reason);
  if (r.status === "error") return { passed: null, checks: [], output: "", ms: r.ms, tokens: 0, lost: r.reason };
  const tokens = r.usage ? r.usage.inputTokens + r.usage.outputTokens : 0;
  const scored = await score(c, r.text, judge);
  const lost = scored.passed === null ? (scored.checks.find((k) => k.status === "error")?.message ?? "no check ran") : undefined;
  return { ...scored, output: r.text, ms: r.ms, tokens, ...(lost === undefined ? {} : { lost }) };
}

/** One try and its score, run once more if it is lost. A skipped model stops everything: it is never a failure of the target. */
export async function attempt(version: Version, c: { id: string; input: string; assert: Assertion[] }, runner: Agent, judge: Judge | undefined, timeoutMs: number): Promise<Attempt> {
  const first = await once(version, c, runner, judge, timeoutMs);
  return first.lost === undefined ? first : { ...(await once(version, c, runner, judge, timeoutMs)), retried: true };
}

export const lostIn = (attempts: readonly Scored[]): number => attempts.filter((a) => a.passed === null).length;

/**
 * Share of all the tries that passed. A lost try counts as failed, unless the caller is measuring the side that a
 * failure would flatter, and passes `lostPasses`. Null when there were no tries.
 */
export function passRate(attempts: readonly Scored[], lostPasses = false): number | null {
  if (attempts.length === 0) return null;
  return attempts.filter((a) => a.passed === true || (lostPasses && a.passed === null)).length / attempts.length;
}
