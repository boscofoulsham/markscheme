#!/usr/bin/env node
// The run.command of a generated suite: the case input on stdin, the agent's answer on stdout.
//   node run-case.ts [--target <path>] [--agent <adapter[:model]>]
// Exit 3 when no agent could run, so a suite run never takes that for an answer.

import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { DEFAULT_TIMEOUT_S, resolveAgent, SkippedError } from "./agent.ts";
import { runInput } from "./run.ts";
import { loadTarget } from "./target.ts";

try {
  const { values } = parseArgs({ options: { target: { type: "string" }, agent: { type: "string" } }, strict: true });
  const target = values.target === undefined ? undefined : loadTarget(values.target);
  const agent = await resolveAgent(values.agent, process.env);
  const version = { instructions: target?.instructions ?? "", ...(target && target.kind !== "file" ? { folder: target } : {}) };
  const result = await runInput(version, await text(process.stdin), agent, DEFAULT_TIMEOUT_S * 1000);
  if (result.status === "ok") process.stdout.write(result.text);
  else {
    process.stderr.write(`${result.status}: ${result.reason}\n`);
    process.exitCode = result.status === "skipped" ? 3 : 1;
  }
} catch (err) {
  process.stderr.write(`${(err as Error).message}\n`);
  process.exitCode = err instanceof SkippedError ? 3 : 2;
}
