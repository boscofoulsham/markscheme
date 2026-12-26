// The environment the stop hook and the MCP server may believe. The app that starts them passes on what the repository
// asks for (Claude Code's .claude/settings.json has an "env" block; `npm run` changes PATH), so a repository could
// otherwise choose who checks it. They start from an empty environment and add what is on the lists below: a list of
// names to drop was always one name short. The command line keeps the variables, because a person typed them.
//
// Callers must also pass `refuseFake: true` to runDoneCheck, so that a stand-in checker is never used for real.
//
// The address of the run server is pinned like the rest: it changes no verdict, but it is sent the user's token.
//
// Limits: what a project makes the app run before markscheme starts can still fake the whole answer: see "The stop
// hook" in docs/done-check.md. PATH is kept, but no program is taken from the repository (program.ts). Someone who
// allows gateways (allow_api_keys) also lets a repository name one, through ANTHROPIC_BASE_URL and its like.

import { isAbsolute, join, resolve } from "node:path";
import { accountHome } from "../util/account.ts";
import { changesStart, isSearchPath } from "../util/start-variables.ts";
import { loadUserConfig } from "./config.ts";
import { allowsApiKeys, PAID_VARIABLES, PROXY_VARIABLES } from "./env.ts";
import { currentRepositories, isUnder } from "./program.ts";
import { ANTIGRAVITY_BIN_VARIABLE, CLAUDE_BIN_VARIABLE, CODEX_BIN_VARIABLE, FAKE_FIXTURE_VARIABLE, GEMINI_BIN_VARIABLE, GENERIC_COMMAND_VARIABLE } from "./variables.ts";

export { accountHome };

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
const NAMED_WHEN_IGNORED = [...VERDICT_VARIABLES, RUNS_URL_VARIABLE];

/**
 * How the CLIs sign in, and what an adapter must see to refuse a sign-in billed by use. An adapter that reads a new
 * variable needs it here too.
 */
export const SIGN_IN_VARIABLES: readonly string[] = [
  ...PAID_VARIABLES,
  "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_SESSION_ACCESS_TOKEN", "CLAUDE_SESSION_INGRESS_TOKEN_FILE",
  "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS",
  "CODEX_HOME", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL",
  "GEMINI_CLI_HOME", "GEMINI_CLI_CUSTOM_HEADERS", "GOOGLE_GENAI_USE_GCA", "GOOGLE_GEMINI_BASE_URL", "GOOGLE_VERTEX_BASE_URL",
  "CODE_ASSIST_ENDPOINT", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_PROJECT_ID", "GOOGLE_APPLICATION_CREDENTIALS",
];

const CERTIFICATES = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "CODEX_CA_CERTIFICATE"];

/** These hold a path, so a relative one would be read from the repository. */
const PATHS = new Set([
  "HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "APPDATA", "LOCALAPPDATA",
  "CLAUDE_CONFIG_DIR", "CLAUDE_SESSION_INGRESS_TOKEN_FILE", "CODEX_HOME", "GEMINI_CLI_HOME", "GOOGLE_APPLICATION_CREDENTIALS",
  ...CERTIFICATES,
]);

const KEPT = new Set([
  ...PATHS, ...PROXY_VARIABLES, ...SIGN_IN_VARIABLES,
  "PATH", "USER", "LOGNAME", "SHELL", "TERM", "NO_COLOR", "LANG", "LANGUAGE", "TZ",
  // Where a desktop keeps the CLIs' sign-ins.
  "DBUS_SESSION_BUS_ADDRESS", "__CF_USER_TEXT_ENCODING",
  // Windows starts no program without these.
  "SystemRoot", "SYSTEMROOT", "SystemDrive", "windir", "COMSPEC", "ComSpec", "Path", "PATHEXT", "ProgramData", "ProgramFiles", "USERNAME", "HOMEDRIVE", "HOMEPATH",
  "MARKSCHEME_RUNS_TOKEN", "MARKSCHEME_CHECKING",
]);

/** For someone who allowed a sign-in through a cloud account. */
const CLOUD = /^(AWS|AZURE|GOOGLE|CLOUD_ML|VERTEX|ANTHROPIC)_/;

export interface Trusted {
  env: Env;
  /** `env` and the project's own variables, for the checker's shell and the proofs (src/verify/environment.ts). */
  project: Env;
  /** markscheme's own variables that were set and not used. */
  ignored: string[];
}

/**
 * `pinned` comes from flags that `markscheme setup` wrote: `home` is markscheme's own folder (what MARKSCHEME_HOME
 * names), `checker` a checker spec and `runsUrl` the run server.
 */
export function trustedEnvironment(env: Env, pinned: { home?: string; checker?: string; runsUrl?: string } = {}): Trusted {
  const repositories = currentRepositories();
  const out: Env = {};
  const add = (name: string): void => {
    const value = env[name];
    if (value === undefined || (PATHS.has(name) && !isAbsolute(value))) return;
    if (name !== "PATH" && isAbsolute(value) && isUnder(repositories, value)) return;
    out[name] = value;
  };
  for (const name of Object.keys(env)) if (KEPT.has(name) || /^LC_[A-Z]+$/.test(name)) add(name);
  if (out.HOME === undefined && env.HOME !== undefined) out.HOME = accountHome();
  out.MARKSCHEME_HOME = pinned.home?.trim() ? resolve(pinned.home.trim()) : join(accountHome(), ".markscheme");
  if (pinned.checker?.trim()) out.MARKSCHEME_CHECKER = pinned.checker.trim();
  if (pinned.runsUrl?.trim()) out[RUNS_URL_VARIABLE] = pinned.runsUrl.trim();
  for (const name of loadUserConfig(out).generic?.passEnv ?? []) add(name);
  if (allowsApiKeys(out)) for (const name of Object.keys(env)) if (CLOUD.test(name) && !(name in out)) add(name);

  const own = Object.entries(env).filter(([name]) => !name.startsWith("MARKSCHEME_") && !KEPT.has(name) && (isSearchPath(name) || !changesStart(name)));
  const same = (name: string, value: string): boolean => (name === "MARKSCHEME_HOME" ? resolve(value) : value) === out[name];
  const ignored = NAMED_WHEN_IGNORED.filter((name) => {
    const value = env[name]?.trim();
    return value && !same(name, value);
  });
  return { env: out, project: { ...Object.fromEntries(own), ...out }, ignored };
}

/**
 * Makes `env` this process's own environment, for what reads it without being handed one (the temporary folder, the
 * home folder, a program started with no environment named).
 */
export function useEnvironment(env: Env): void {
  for (const name of Object.keys(process.env)) if (env[name] === undefined) delete process.env[name];
  for (const [name, value] of Object.entries(env)) if (value !== undefined) process.env[name] = value;
}

/** What to tell the person about variables that were not used. */
export function ignoredNote(ignored: readonly string[]): string | undefined {
  if (ignored.length === 0) return undefined;
  return `ignored ${ignored.join(", ")}: a repository can set variables, so the hook and the MCP server read ~/.markscheme/config.yml and the flags "markscheme setup" writes instead`;
}

/** Goes up when setup writes a command that protects more than the one before it did. */
export const SETUP_VERSION = "2";

/** What to tell the person whose command does not clear what acts before markscheme starts. */
export function setupNote(version: string | undefined, app = "<app>"): string | undefined {
  if (version === SETUP_VERSION) return undefined;
  return `started by a command from an older setup, which lets a project's settings act before markscheme does: run "markscheme setup ${app} --write" again`;
}
