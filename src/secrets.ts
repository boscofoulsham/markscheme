// Keeps secrets out of the agent's environment, and out of everything markscheme writes.
// The agent's output, traces and error messages are untrusted, so they are treated as places a secret can leak to.
//
// This is a guard against accidental leaks, not isolation. The agent runs as the same user as markscheme, so it can
// read markscheme's own environment (for example /proc/<pid>/environ on Linux) and anything else that user can read.
// For an agent you do not trust, run it where no secret exists: a CI job without the judge key or a write token
// (`markscheme run --defer-judge`), then judge in a separate job that runs no agent code (`markscheme rejudge`).

/** How much of markscheme's own environment the agent gets (suite key run.env). */
export type AgentEnvMode = "inherit" | "minimal";
export const AGENT_ENV_MODES: readonly AgentEnvMode[] = ["inherit", "minimal"];

/** Always removed from the agent's environment, unless the suite lists them in run.env_passthrough. */
const HIDDEN_NAMES: ReadonlySet<string> = new Set(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN"]);
/**
 * Sockets of a running ssh or gpg agent. They hold no secret themselves (the value is a socket path, so it is not
 * redacted), but they let a process sign or log in with the user's keys. Removed from the agent's environment, unless
 * the suite lists them in run.env_passthrough.
 */
const KEY_AGENT_NAMES: ReadonlySet<string> = new Set(["SSH_AUTH_SOCK", "GPG_AGENT_INFO"]);
/**
 * Judge settings (MARKSCHEME_JUDGE*), the GitHub Actions runtime (ACTIONS_*, which holds runtime tokens),
 * cloud provider settings (AWS_*, AZURE_*), which hold keys or say where to find them, and git config set through
 * the environment (GIT_CONFIG_*), which can carry an authorisation header.
 */
const HIDDEN_PREFIXES: readonly string[] = ["MARKSCHEME_JUDGE", "ACTIONS_", "AWS_", "AZURE_", "GIT_CONFIG_"];
/**
 * Names that end in one of these words, alone or after an underscore: API_KEY, KEY, TOKEN, PASSWORD, PASSWD, AUTH,
 * PAT (personal access token) or DSN. KEYBOARD, MONKEY and PATH do not match, because the word must end the name
 * and stand alone or follow an underscore.
 */
const SECRET_SUFFIX = /(^|_)(API_KEY|KEY|TOKEN|PASSWORD|PASSWD|AUTH|PAT|DSN)$/i;
/** A numbered key: KEY_1, GOOGLE_API_KEY_2. */
const NUMBERED_KEY = /(^|_)KEY_\d+$/i;
/** Names that end in _PWD (MYSQL_PWD) or _JWT (CI_JOB_JWT). A bare PWD is the working directory, so it is not matched. */
const PWD_OR_JWT_SUFFIX = /_(PWD|JWT)$/i;
/**
 * Names that contain one of these anywhere, because they run words together or add a suffix: PASSWORD (PGPASSWORD,
 * DB_PASSWORD_1), PASSWD, TOKEN (GITHUBTOKEN, MAPBOX_ACCESSTOKEN) or APIKEY.
 */
const SECRET_CONTAINS = /PASSWORD|PASSWD|TOKEN|APIKEY/i;
/** Names that look like TOKEN but are tokenizer settings: TOKENIZERS_PARALLELISM and TOKENIZER_PATH. */
const TOKENIZER_NAME = /^(TOKENIZERS_|TOKENIZER_PATH$)/i;
/**
 * Names that contain one of these anywhere: SECRET (MY_SECRET_VALUE), PASSPHRASE, PRIVATE_KEY (PRIVATE_KEY_PEM),
 * COOKIE (SESSION_COOKIE) or CREDENTIAL (GOOGLE_APPLICATION_CREDENTIALS). Unlike the suffixes these are not ordinary
 * parts of other names, so they can match anywhere.
 */
const SECRET_ANYWHERE = /SECRET|PASSPHRASE|PRIVATE_KEY|COOKIE|CREDENTIAL/i;
/** npm settings that hold a registry token, such as NPM_TOKEN and NPM_CONFIG__AUTHTOKEN. */
const NPM_TOKEN = /^NPM_.*TOKEN$/i;

/** Names containing one of these words have their values redacted from results, summaries and reports. */
const SECRET_NAME_PART = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|COOKIE|CREDENTIAL/i;

/**
 * A URL with a password in it: scheme://user:password@host. Group 1 is everything before the password and group
 * 2 is the password. The password stops at the "@" that starts the host (an "@" inside a password must be
 * percent-encoded in a URL).
 */
const URL_WITH_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/[^\s/?#@:]*:)([^\s/?#@]+)@/gi;

/**
 * The variables `minimal` mode passes on: what a shell and common tools need to start, find programs, write
 * temporary files and pick a language, and nothing that names a service or holds a credential. GITHUB_* is left
 * out on purpose (GITHUB_TOKEN). Windows needs SYSTEMROOT, COMSPEC and PATHEXT to start a process.
 */
const MINIMAL_NAMES: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "CI",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
]);
/** Locale settings (LC_ALL, LC_CTYPE, ...) and markscheme's own variables (MARKSCHEME_*, except the judge settings, which stay hidden). */
const MINIMAL_PREFIXES: readonly string[] = ["LC_", "MARKSCHEME_"];

/**
 * GitHub Actions file commands: files the runner reads after the step to set environment variables for later steps
 * (GITHUB_ENV), add to their PATH (GITHUB_PATH), set step outputs (GITHUB_OUTPUT), save state (GITHUB_STATE) and
 * write the job summary (GITHUB_STEP_SUMMARY). An agent that writes to them can change what later steps run, for
 * example by putting its own git first on the PATH or setting BASH_ENV. They are removed in both modes, and
 * run.env_passthrough cannot bring them back. markscheme itself still writes the summary and outputs.
 * This stops tools that write to them as a matter of course; it does not stop a hostile agent, because the files sit
 * in a predictable folder under RUNNER_TEMP. RUNNER_TEMP is kept: it names a scratch folder, which holds no secret.
 */
const RUNNER_FILE_COMMANDS: ReadonlySet<string> = new Set(["GITHUB_ENV", "GITHUB_PATH", "GITHUB_OUTPUT", "GITHUB_STATE", "GITHUB_STEP_SUMMARY"]);

/** Shorter values are too likely to be ordinary words or flags ("true", "1") to redact safely. */
export const MIN_SECRET_LENGTH = 8;
export const REDACTED = "***";

/** True when a value holds a URL with a password, such as postgres://user:pass@host/db. */
export function hasUrlPassword(value: string): boolean {
  return urlPasswords(value).length > 0;
}

/** The passwords of every URL with a password in `text`. */
function urlPasswords(text: string): string[] {
  return [...text.matchAll(URL_WITH_PASSWORD)].map((m) => m[2] as string);
}

/** True when a variable's name looks like a secret, whatever its value. */
function hasSecretName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    HIDDEN_NAMES.has(upper) ||
    KEY_AGENT_NAMES.has(upper) ||
    HIDDEN_PREFIXES.some((p) => upper.startsWith(p)) ||
    SECRET_SUFFIX.test(name) ||
    NUMBERED_KEY.test(name) ||
    PWD_OR_JWT_SUFFIX.test(name) ||
    (SECRET_CONTAINS.test(name) && !TOKENIZER_NAME.test(name)) ||
    SECRET_ANYWHERE.test(name) ||
    NPM_TOKEN.test(name)
  );
}

/** True for the GitHub Actions file commands (GITHUB_ENV, GITHUB_PATH, ...), which the agent never gets. */
export function isRunnerFileCommand(name: string): boolean {
  return RUNNER_FILE_COMMANDS.has(name.toUpperCase());
}

/**
 * True when a variable is removed from the agent's environment by default: its name looks like a secret or is a
 * GitHub Actions file command, or (when the value is given) its value is a URL with a password in it.
 */
export function isHiddenFromAgent(name: string, value?: string): boolean {
  return hasSecretName(name) || isRunnerFileCommand(name) || (value !== undefined && hasUrlPassword(value));
}

/** True when `minimal` mode passes the variable on (before the secret check). */
export function isMinimalVariable(name: string): boolean {
  const upper = name.toUpperCase();
  return MINIMAL_NAMES.has(upper) || MINIMAL_PREFIXES.some((p) => upper.startsWith(p));
}

/**
 * The environment the agent runs with. "inherit" (the default, as in v1) keeps `base` without secret-looking
 * variables. "minimal" keeps only the short list in MINIMAL_NAMES, LC_* and MARKSCHEME_*, again without
 * secret-looking variables. In both modes the names in `passthrough` are kept whatever they look like, except the
 * GitHub Actions file commands, which are never kept.
 */
export function agentEnvironment(base: NodeJS.ProcessEnv, passthrough: readonly string[] = [], mode: AgentEnvMode = "inherit"): NodeJS.ProcessEnv {
  const allowed = new Set(passthrough);
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || isRunnerFileCommand(name)) continue;
    const kept = allowed.has(name) || ((mode === "inherit" || isMinimalVariable(name)) && !isHiddenFromAgent(name, value));
    if (kept) env[name] = value;
  }
  return env;
}

/**
 * True when a variable's value is redacted: a hidden name or suffix (not the prefixes, so AWS_REGION or a judge
 * setting such as MARKSCHEME_JUDGE stays readable, nor the key agent sockets, whose values are paths), a name ending in _PWD or _JWT, or a name
 * containing KEY, TOKEN, SECRET, PASSWORD, PASSWD, PASSPHRASE, COOKIE or CREDENTIAL (so AWS_SECRET_ACCESS_KEY and
 * AWS_ACCESS_KEY_ID are redacted).
 */
function isRedactedName(name: string): boolean {
  return HIDDEN_NAMES.has(name.toUpperCase()) || SECRET_NAME_PART.test(name) || SECRET_SUFFIX.test(name) || PWD_OR_JWT_SUFFIX.test(name) || NPM_TOKEN.test(name);
}

/**
 * Values to redact (each at least MIN_SECRET_LENGTH characters), longest first, without duplicates: the values of
 * secret-looking variables, and the password of any URL with a password in any variable (also percent-decoded).
 */
export function secretValues(env: Record<string, string | undefined>): string[] {
  const values = new Set<string>();
  const add = (v: string) => {
    if (v.length >= MIN_SECRET_LENGTH) values.add(v);
  };
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (isRedactedName(name)) add(value);
    for (const password of urlPasswords(value)) {
      add(password);
      add(decodePercent(password));
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

function decodePercent(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Replaces every occurrence of each secret with "***", longer secrets first so one that contains another is caught
 * whole. Then replaces the password of every URL with a password (scheme://user:password@host), whoever wrote it,
 * so a short password or one that came from somewhere other than the environment is hidden too.
 */
export function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  return out.includes("://") ? out.replace(URL_WITH_PASSWORD, `$1${REDACTED}@`) : out;
}

/** A copy of `value` with every string redacted, at any depth. Numbers, booleans and null are kept as they are. */
export function redactDeep<T>(value: T, secrets: readonly string[]): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactText(v, secrets);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, inner]) => [k, walk(inner)]));
    return v;
  };
  return walk(value) as T;
}
