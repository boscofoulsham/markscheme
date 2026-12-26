// Runs one case input against a version of the target through an agent adapter, and scores an answer with the
// suite's own checks.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentResult } from "../agents/types.ts";
import { evaluateAssertion } from "../assertions.ts";
import { promptFor } from "../bench/arms.ts";
import { attemptScore } from "../runner.ts";
import type { Assertion, CheckResult, Judge } from "../types.ts";
import { ask, SkippedError, type Agent } from "./agent.ts";
import { copyTarget, overwriteInstructions, type Target } from "./target.ts";

export interface Version {
  /** The instructions the agent gets. Empty: the input alone. */
  instructions: string;
  /** A repo target is also given as a folder the agent can read. */
  repo?: Target;
  exclude?: readonly string[];
}

export function promptWith(instructions: string, input: string): string {
  if (!instructions.trim()) return input;
  return promptFor({ id: "target", adapter: "fake", skill: { path: "target", name: "target", text: instructions, sha256: "" } }, input);
}

export async function runInput(version: Version, input: string, agent: Agent, timeoutMs: number): Promise<AgentResult> {
  const folder = await mkdtemp(join(tmpdir(), "markscheme-case-"));
  try {
    if (version.repo) {
      copyTarget(version.repo, folder, version.exclude);
      if (version.instructions !== version.repo.instructions) overwriteInstructions(version.repo, folder, version.instructions);
    }
    return await ask(agent, { prompt: promptWith(version.instructions, input), cwd: folder, tools: version.repo ? "read" : "none", timeoutMs });
  } finally {
    await rm(folder, { recursive: true, force: true });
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
  error?: string;
}

/** One answer and its score. A skipped model stops everything: it is never read as a failure of the target. */
export async function attempt(version: Version, c: { id: string; input: string; assert: Assertion[] }, runner: Agent, judge: Judge | undefined, timeoutMs: number): Promise<Attempt> {
  const r = await runInput(version, c.input, runner, timeoutMs);
  if (r.status === "skipped") throw new SkippedError(r.reason);
  if (r.status === "error") return { passed: null, checks: [], output: "", ms: r.ms, tokens: 0, error: r.reason };
  const tokens = r.usage ? r.usage.inputTokens + r.usage.outputTokens : 0;
  return { ...(await score(c, r.text, judge)), output: r.text, ms: r.ms, tokens };
}

/** Share of the scored attempts that passed, or null when none could be scored. */
export function passRate(attempts: readonly Scored[]): number | null {
  const scored = attempts.filter((a) => a.passed !== null);
  return scored.length === 0 ? null : scored.filter((a) => a.passed).length / scored.length;
}
