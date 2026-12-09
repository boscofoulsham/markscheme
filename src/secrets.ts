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

/**
 * The one rule set for secret names. A variable whose name matches any of these is kept from the agent, and its
 * value is redacted from everything markscheme writes. Names match in any letter case. The rules are tested on the
 * name after HARMLESS_WORDS are taken out of it.
 */
const SECRET_NAME_RULES: readonly RegExp[] = [
  // Ends in one of these words, as the whole name or after an underscore: KEY (so API_KEY), KEYS, TOKEN, PASSWORD,
  // PASSWD, AUTH, PAT (personal access token) or DSN. Digits may follow, with or without an underscore (API_KEY2,
  // API_KEY_2), or a version (GITHUB_TOKEN_V2). KEYBOARD, MONKEY, PATH and AUTHOR do not match, because the word must
  // end the name (but for digits or a version) and stand alone or follow an underscore.
  /(^|_)(KEY|KEYS|TOKEN|PASSWORD|PASSWD|AUTH|PAT|DSN)(_?\d+|_V\d+)?$/i,
  // KEY as a word with more of the name after it (API_KEY_PROD, STRIPE_KEY_LIVE), unless the next word says where the
  // key is or what it is called (API_KEY_FILE_DIR, SSH_KEY_PATH, GPG_KEY_ID, KEY_VAULT_NAME).
  /(^|_)KEY_(?!(FILE|PATH|DIR|ID|NAME|ARN|URL|URI|ALIAS|TYPE|VAULT|RING|SERVER|STORE)(_|$))/i,
  // KEYS as a word followed by a format that holds them (API_KEYS_JSON, SIGNING_KEYS_PEM). KEYS followed by
  // anything else is more often a list of names or a setting about keys (ENV_KEYS_FACT), so it does not match.
  /(^|_)KEYS_(JSON|YAML|YML|TOML|CSV|LIST|PEM|B64|BASE64)(_|$)/i,
  // Ends in _PWD (MYSQL_PWD), _JWT (CI_JOB_JWT), _PASS (DB_PASS), _PW (DB_PW) or _SK (STRIPE_SK), optionally followed
  // by digits or a version (CI_JOB_JWT_V2). The underscore is required: PWD is the working directory, and PASS,
  // BYPASS and COMPASS are not secrets.
  /_(PWD|JWT|PASS|PW|SK)(_?\d+|_V\d+)?$/i,
  // Contains TOKEN anywhere (GITHUBTOKEN, MAPBOX_ACCESSTOKEN). Token counts, TIKTOKEN and TOKENIZER are taken out
  // of the name first, so MAX_TOKENS and TOKENIZERS_PARALLELISM do not match.
  /TOKEN/i,
  // Contains a word that is not an ordinary part of other names, anywhere. An underscore inside the word is optional.
  /PASSWORD|PASSWD|APIKEY|SECRET|PASSPHRASE|PRIVATE_?KEY|COOKIE|CREDENTIAL|WEBHOOK|CONNECTION_?STRING|CONN_?STR|KEYFILE|SERVICE_?ACCOUNT|WRITE_?KEY|SIGNING_?KEY|ENCRYPTION_?KEY|ACCESS_?KEY|MASTERKEY|APPKEY|LICENSEKEY|AUTHORIZATION/i,
  // A service account file in a variable (GCP_SA_JSON). SA must start the name or follow an underscore.
  /(^|_)SA_JSON/i,
  // A value of git config set through the environment, which can carry an authorisation header.
  /^GIT_CONFIG_VALUE_\d+$/i,
  // Password managers and login tools that read a secret from one fixed name: sshpass -e (SSHPASS), the Bitwarden
  // CLI session key (BW_SESSION) and the 1Password CLI session token (OP_SESSION_<account>).
  /^(SSHPASS|BW_SESSION)$/i,
  /^OP_SESSION_/i,
];

/**
 * Parts of a name that hold no secret, taken out (replaced by "_") before SECRET_NAME_RULES are tested, so that the
 * rest of the name still decides. Token counts: TOKENS after a word that limits or counts them (MAX_TOKENS,
 * MAX_THINKING_TOKENS, CLAUDE_CODE_MAX_OUTPUT_TOKENS, MAX_NEW_TOKENS) or TOKEN or TOKENS before one (TOKEN_LIMIT,
 * TOKENS_PER_MINUTE). TIKTOKEN (a tokeniser and its cache) and TOKENIZER. And keys of a sorted or partitioned table
 * (SORT_KEY, PARTITION_KEY, RANGE_KEY, FOREIGN_KEY), which are column names, not credentials. So MAX_TOKENS_API_KEY
 * still matches, through API_KEY.
 * Ambiguous names stay hidden: S3_KEY and PRIMARY_KEY are often access keys (Azure calls its keys primary and
 * secondary), CACHE_KEY can be the key of a hosted cache, and HASH_KEY can be an HMAC key.
 */
const HARMLESS_WORDS: readonly RegExp[] = [
  /(^|_)(MAX|MIN|NUM|LIMIT|BUDGET|OUTPUT|INPUT|THINKING|COMPLETION|CONTEXT|PROMPT|NEW|RESPONSE|REASONING|RESERVED|WINDOW)_TOKENS(?=_|$)/gi,
  /(^|_)TOKENS?_(LIMIT|BUDGET|COUNT|PER)(?=_|$)/gi,
  /TIKTOKEN|TOKENIZER/gi,
  /(^|_)(SORT|PARTITION|RANGE|FOREIGN)_KEY(?=_|$)/gi,
];

/** The name with HARMLESS_WORDS replaced by "_", upper case. */
function withoutHarmlessWords(name: string): string {
  return HARMLESS_WORDS.reduce((rest, words) => rest.replace(words, "_"), name.toUpperCase());
}

/**
 * Settings that are kept from the agent but whose values are not secrets, so they are not redacted: judge settings
 * (MARKSCHEME_JUDGE*), the GitHub Actions runtime (ACTIONS_*), cloud provider settings (AWS_*, AZURE_*) and git
 * config set through the environment (GIT_CONFIG_*). They say where to find keys or how to use them (AWS_REGION,
 * AZURE_TENANT_ID). A secret among them, such as AWS_SECRET_ACCESS_KEY, matches a secret name rule as well.
 */
const HIDDEN_SETTING_PREFIXES: readonly string[] = ["MARKSCHEME_JUDGE", "ACTIONS_", "AWS_", "AZURE_", "GIT_CONFIG_"];
/**
 * Sockets of a running ssh or gpg agent. They hold no secret themselves (the value is a socket path, so it is not
 * redacted), but they let a process sign or log in with the user's keys.
 */
const KEY_AGENT_NAMES: ReadonlySet<string> = new Set(["SSH_AUTH_SOCK", "GPG_AGENT_INFO"]);

/**
 * The one rule set for secret values. A variable whose value matches any of these is kept from the agent, whatever its
 * name. In every value and every string markscheme writes, the secret part of each match (group 2) becomes "***" and
 * the context before it (group 1) is kept.
 */
const SECRET_VALUE_RULES: readonly RegExp[] = [
  // A URL with a password: scheme://user:password@host. The password stops at the "@" that starts the host (an "@"
  // inside a password must be percent-encoded). The lookbehind makes the match start where the scheme starts.
  /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s/?#@:]*:)([^\s/?#@]+)(?=@)/gi,
  // A URL with a token as its user name and no password: https://ghp_xxx@github.com/o/r.git, a common git remote in
  // CI. The user name must be 20 or more letters, digits or "_.~%-", with at least one digit, so an ordinary login
  // (git@host, deploy-user@host) is kept.
  /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)((?=[\w.~%-]*\d)[\w.~%-]{20,})(?=@)/gi,
  // A query or form parameter that holds a secret: ?password=..., &token=..., access_token=..., api_key=... The
  // name must start the text or follow "?", "&", ";", a space or a quote. The secret stops at "&", "#", ";", a space
  // or a quote. Names match in lower case only, as query strings and form bodies write them, so the PWD=/home/...
  // line that `env` prints is kept.
  /((?:^|[?&;\s'"])(?:password|passwd|pwd|secret|client_secret|api_?key|(?:access_|refresh_|auth_|private_|id_)?token)=)([^\s&#;'"<>]+)/g,
  // An HTTP Authorization or Proxy-Authorization header. The scheme (Bearer, Basic, token, Bot, Digest) is kept.
  /(\b(?:proxy-)?authorization\s*:\s*(?:(?:bearer|basic|token|bot|digest)\s+)?)([^\s'"]+)/gi,
  // A PEM private key ("-----BEGIN RSA PRIVATE KEY-----" and the like). The secret is everything up to the next "-----".
  /(-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----)((?:[^-]|-(?!----))+)/gi,
  // A JSON string field named private_key, as in a cloud service account file.
  /("private_key"\s*:\s*")((?:[^"\\]|\\.)+)/gi,
  // A Slack or Discord webhook URL, whose path is the secret.
  /(https?:\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)\/|(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/))([^\s"'<>]+)/gi,
];
const URL_WITH_PASSWORD = SECRET_VALUE_RULES[0] as RegExp;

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
  return value.search(URL_WITH_PASSWORD) !== -1;
}

/**
 * True when a value holds a secret whatever its name: a URL with a password or a token as its user name, a secret
 * query or form parameter, an Authorization header, a private key or a webhook URL.
 */
export function hasSecretValue(value: string): boolean {
  return SECRET_VALUE_RULES.some((rule) => value.search(rule) !== -1);
}

/** The secret parts of every match of the value rules in `text`, raw and percent-decoded. */
function secretParts(text: string): string[] {
  const parts = SECRET_VALUE_RULES.flatMap((rule) => [...text.matchAll(rule)].map((m) => m[2] as string));
  return parts.flatMap((part) => [part, decodePercent(part)]);
}

/** True when a variable's name matches the secret name rules: it is hidden from the agent and its value redacted. */
export function isSecretName(name: string): boolean {
  const rest = withoutHarmlessWords(name);
  return SECRET_NAME_RULES.some((rule) => rule.test(rest));
}

/** True for settings and key agent sockets that are hidden from the agent but whose values are not redacted. */
function isHiddenSetting(name: string): boolean {
  const upper = name.toUpperCase();
  return KEY_AGENT_NAMES.has(upper) || HIDDEN_SETTING_PREFIXES.some((p) => upper.startsWith(p));
}

/** True for the GitHub Actions file commands (GITHUB_ENV, GITHUB_PATH, ...), which the agent never gets. */
export function isRunnerFileCommand(name: string): boolean {
  return RUNNER_FILE_COMMANDS.has(name.toUpperCase());
}

/**
 * True when a variable is removed from the agent's environment by default: its name matches the secret name rules,
 * it is a hidden setting, key agent socket or GitHub Actions file command, or (when the value is given) its value
 * matches the secret value rules.
 */
export function isHiddenFromAgent(name: string, value?: string): boolean {
  return isSecretName(name) || isHiddenSetting(name) || isRunnerFileCommand(name) || (value !== undefined && hasSecretValue(value));
}

/**
 * The names (never the values) of the variables in `base` that the agent does not get because they look like secrets
 * or secret settings, and that `passthrough` (run.env_passthrough) could let through, sorted. The GitHub Actions
 * file commands are left out, because no setting lets them through.
 */
export function hiddenVariableNames(base: Record<string, string | undefined>, passthrough: readonly string[] = []): string[] {
  const allowed = new Set(passthrough);
  return Object.entries(base)
    .filter(([name, value]) => value !== undefined && !allowed.has(name) && !isRunnerFileCommand(name) && isHiddenFromAgent(name, value))
    .map(([name]) => name)
    .sort();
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
 * Values to redact (each at least MIN_SECRET_LENGTH characters), longest first, without duplicates: the whole value
 * of every variable with a secret name, and the secret part of every value rule match in any variable (also
 * percent-decoded). These are the variables isHiddenFromAgent hides by name or value, less the hidden settings, key
 * agent sockets and file commands, whose values are not secrets.
 */
export function secretValues(env: Record<string, string | undefined>): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const found = isSecretName(name) ? [value, ...secretParts(value)] : secretParts(value);
    for (const v of found) if (v.length >= MIN_SECRET_LENGTH) values.add(v);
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
 * whole. Then replaces the secret part of every value rule match, whoever wrote it: the password or token user name
 * of a URL, the value of a secret parameter, the credential of an Authorization header, the body of a PEM private
 * key, a JSON private_key field and the path of a webhook URL. So a short secret, or one that came from somewhere
 * other than the environment, is hidden too.
 */
export function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  for (const rule of SECRET_VALUE_RULES) out = out.replace(rule, `$1${REDACTED}`);
  return out;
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
