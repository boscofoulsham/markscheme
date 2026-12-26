// The environment the stop hook and the MCP server may believe. The app that starts them passes on what the repository
// asks for (Claude Code's .claude/settings.json has an "env" block; `npm run` changes PATH), so a repository could
// otherwise choose who checks it. The command line keeps the variables, because a person typed them.
//
// Callers must also pass `refuseFake: true` to runDoneCheck, so that a stand-in checker is never used for real.
//
// The address of the run server is treated the same way: it changes no verdict, but it is sent the user's token.
//
// Limits: only markscheme's own variables are handled. The app's PATH still reaches the checker (a program inside the
// repository is refused elsewhere, see program.ts), and so do NODE_OPTIONS and BASH_ENV, which act before markscheme
// does. On a machine whose user has no account entry, home falls back to $HOME.

import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { ANTIGRAVITY_BIN_VARIABLE, CLAUDE_BIN_VARIABLE, CODEX_BIN_VARIABLE, FAKE_FIXTURE_VARIABLE, GEMINI_BIN_VARIABLE, GENERIC_COMMAND_VARIABLE } from "./variables.ts";

type Env = Record<string, string | undefined>;

/** Every variable of markscheme's own that can change who checks, with what, or where settings are read from. */
export const VERDICT_VARIABLES: readonly string[] = [
  "MARKSCHEME_CHECKER",
  "MARKSCHEME_HOME",
  "MARKSCHEME_ALLOW_API_KEYS",
  FAKE_FIXTURE_VARIABLE,
  GENERIC_COMMAND_VARIABLE,
  CLAUDE_BIN_VARIABLE,
  CODEX_BIN_VARIABLE,
  GEMINI_BIN_VARIABLE,
  ANTIGRAVITY_BIN_VARIABLE,
];

const RUNS_URL_VARIABLE = "MARKSCHEME_RUNS_URL";
const UNTRUSTED_VARIABLES = [...VERDICT_VARIABLES, RUNS_URL_VARIABLE];

/** The home folder of the account that is running, whatever $HOME says. */
export function accountHome(): string {
  try {
    return userInfo().homedir || homedir();
  } catch {
    return homedir();
  }
}

/**
 * A copy of `env` without the variables above, except as pinned: `home` is markscheme's own folder (what
 * MARKSCHEME_HOME names), `checker` a checker spec and `runsUrl` the run server, all from flags that `markscheme setup`
 * wrote. `ignored` names the variables that were set and not used.
 */
export function trustedEnvironment(env: Env, pinned: { home?: string; checker?: string; runsUrl?: string } = {}): { env: Env; ignored: string[] } {
  const out: Env = { ...env };
  for (const name of UNTRUSTED_VARIABLES) delete out[name];
  out.MARKSCHEME_HOME = pinned.home?.trim() ? resolve(pinned.home.trim()) : join(accountHome(), ".markscheme");
  if (pinned.checker?.trim()) out.MARKSCHEME_CHECKER = pinned.checker.trim();
  if (pinned.runsUrl?.trim()) out[RUNS_URL_VARIABLE] = pinned.runsUrl.trim();
  const same = (name: string, value: string): boolean => (name === "MARKSCHEME_HOME" ? resolve(value) : value) === out[name];
  const ignored = UNTRUSTED_VARIABLES.filter((name) => {
    const value = env[name]?.trim();
    return value && !same(name, value);
  });
  return { env: out, ignored };
}

/** What to tell the person about variables that were not used. */
export function ignoredNote(ignored: readonly string[]): string | undefined {
  if (ignored.length === 0) return undefined;
  return `ignored ${ignored.join(", ")}: a repository can set variables, so the hook and the MCP server read ~/.markscheme/config.yml and the flags "markscheme setup" writes instead`;
}
