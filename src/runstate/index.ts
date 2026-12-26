// Run state (contract A): where verdicts are posted, and `markscheme runs` to read the local ones.

import { parseArgs } from "node:util";
import { loadUserConfig } from "../agents/config.ts";
import { UsageError } from "../errors.ts";
import type { CommandHandler } from "../types.ts";
import { LocalRunStore } from "./local.ts";
import { CommonplaceRunStore } from "./remote.ts";
import type { RunEvent, RunStore } from "./types.ts";

export { markschemeHome } from "./home.ts";
export { NoSuchRunError } from "./local.ts";
export { finalStatus, markChecking, postVerdict, type Posted, type PostOptions } from "./post.ts";

/** The run server: MARKSCHEME_RUNS_URL, then runs_url in config.yml. The hook and the MCP server drop a variable no one pinned. */
export function runsUrl(env: Record<string, string | undefined>): string | undefined {
  return env.MARKSCHEME_RUNS_URL?.trim() || loadUserConfig(env).runsUrl || undefined;
}

/**
 * The commonplace store when there is a run server, else the local one. Never throws for a bad setting: the
 * store's calls fail instead, so that a typo cannot stop a check.
 */
export function openRunStore(env: Record<string, string | undefined>, options: { timeoutMs?: number } = {}): RunStore {
  const url = runsUrl(env);
  return url ? new CommonplaceRunStore(url, env, options) : new LocalRunStore(env);
}

/** Longer than any check at its default limits (the hook has 14 minutes, verify has 10). */
export const INTERRUPTED_AFTER_MS = 30 * 60_000;

const HELP = `Usage: markscheme runs [--json]

Lists the runs kept on this machine (under ~/.markscheme/runs, or MARKSCHEME_HOME) with their check results.
A run still "checking" after ${INTERRUPTED_AFTER_MS / 60_000} minutes is shown as interrupted: its check was stopped before it could say so.
Runs posted to MARKSCHEME_RUNS_URL, or runs_url in config.yml, are on that server, not here.
`;

/** Claims and evidence are agent text: no control characters may reach the terminal. */
const oneLine = (text: string, max = 200) => {
  const flat = String(text)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
};

export const cmdRuns: CommandHandler = async (args, io) => {
  let values: { json?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({ args, options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } }, allowPositionals: false }));
  } catch (error) {
    throw new UsageError(`runs: ${(error as Error).message}`);
  }
  if (values.help) {
    io.stdout(HELP);
    return 0;
  }
  const store = new LocalRunStore(io.env);
  const runs = [];
  for (const run of await store.list()) {
    const checks: RunEvent[] = (await store.events(run.id)).filter((e) => e.kind === "check");
    const interrupted = run.status === "checking" && Date.now() - Date.parse(run.updated_at) > INTERRUPTED_AFTER_MS;
    runs.push({ ...run, ...(interrupted ? { interrupted } : {}), checks });
  }
  if (values.json) {
    io.stdout(`${JSON.stringify({ runs }, null, 2)}\n`);
    return 0;
  }
  if (runs.length === 0) {
    io.stdout("No runs on this machine yet.\n");
    return 0;
  }
  for (const run of runs) {
    io.stdout(`${oneLine(run.id)}  ${run.interrupted ? "interrupted" : oneLine(run.status)}  ${oneLine(run.updated_at)}  ${oneLine(run.agent, 40)}: ${oneLine(run.title, 100)}\n`);
    if (run.needs) io.stdout(`  needs you: ${oneLine(run.needs.question)}\n`);
    for (const check of run.checks) {
      const data = (check.data ?? {}) as Record<string, string>;
      io.stdout(`  ${oneLine(data.verdict ?? "?").padEnd(9)} ${oneLine(data.claim ?? check.text)} (${oneLine(data.checker ?? "?", 40)})\n`);
      if (data.verdict !== "verified" && data.evidence) io.stdout(`            ${oneLine(data.evidence)}\n`);
    }
  }
  return 0;
};
