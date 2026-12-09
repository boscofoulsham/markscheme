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
  // Headers that the OpenTelemetry OTLP exporter sends with every request (OTEL_EXPORTER_OTLP_HEADERS and its
  // _TRACES_, _METRICS_ and _LOGS_ forms, from the OpenTelemetry specification). They carry the tracing service's API
  // key or Authorization header.
  /^OTEL_EXPORTER_OTLP_(TRACES_|METRICS_|LOGS_)?HEADERS$/i,
  // Registry logins as JSON: DOCKER_AUTH_CONFIG (GitLab CI and the Docker credential format) and
  // VSS_NUGET_EXTERNAL_FEED_ENDPOINTS (the Azure Artifacts credential provider).
  /^(DOCKER_AUTH_CONFIG|VSS_NUGET_EXTERNAL_FEED_ENDPOINTS)$/i,
  // Bundler's login for a gem source: BUNDLE_ and the host, with each "." written "__" (BUNDLE_GITHUB__COM,
  // BUNDLE_GEMS__EXAMPLE__COM). Bundler also writes build flags, local overrides and `bundle gem` settings this way
  // (BUNDLE_BUILD__NOKOGIRI, BUNDLE_LOCAL__RACK, BUNDLE_GEM__TEST). Those have one "__" and stay visible; a host has
  // at least one "." of its own, so BUNDLE_GEM__FURY__IO (gem.fury.io) still matches.
  /^BUNDLE_(?!(BUILD|LOCAL|GEM)__((?!__).)*$).+__./i,
  // Ends in AUTH_IDENT: Yarn's npmAuthIdent setting (YARN_NPM_AUTH_IDENT), a "user:password" login.
  /(^|_)AUTH_IDENT$/i,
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
 * Token formats that start the same way every time (a service's prefix, or "eyJ" for a JSON Web Token), so a token
 * can be told apart from an ordinary word. The privacy-leak check (src/assertions/memory.ts, category api-key) knows most of the same shapes.
 * Each needs a minimum length (and `sk-` a digit) so that words such as sk-learn, npm_config_cache and hf_hub_download
 * do not match.
 */
const TOKEN_SHAPES: readonly RegExp[] = [
  // GitHub: ghp_ (personal), gho_ (OAuth), ghu_ (user to server), ghs_ (server to server), ghr_ (refresh), and the
  // fine-grained github_pat_.
  /gh[pousr]_[A-Za-z0-9]{36,}/,
  /github_pat_\w{22,}/,
  // Anthropic (sk-ant-), OpenAI (sk-proj-, sk-svcacct-, sk-) and others that start sk-.
  /sk-(?=[\w-]*\d)[\w-]{20,}/,
  // Stripe secret and restricted keys.
  /[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/,
  // Slack: xoxb- (bot), xoxp- (user), xoxa- and xoxs- (older app and session tokens), xoxr- and xoxe- (refresh).
  /xox[abeprs]-[A-Za-z0-9-]{10,}/,
  // GitLab personal, deploy, runner and pipeline trigger tokens.
  /gl(?:pat|dt|rt|ptt)-[\w-]{20,}/,
  // AWS access key ids: AKIA (long-term) and ASIA (temporary). Exactly 20 characters.
  /(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/,
  // Hugging Face, npm and Google API keys, and PyPI upload tokens (every one starts pypi-AgE).
  /hf_[A-Za-z0-9]{30,}/,
  /npm_[A-Za-z0-9]{36,}/,
  /AIza[\w-]{35}/,
  /pypi-AgE[\w-]{20,}/,
  // A JSON Web Token: three base64url parts joined by ".", the first a JSON header ("eyJ" is base64 for '{"').
  /eyJ[\w-]{5,}\.[\w-]{10,}\.[\w-]{10,}/,
];

/**
 * Header names whose value is a credential, as an HTTP header ("x-api-key: ...") or as an item of a header list
 * ("api-key=...,x-dataset=..." in OTEL_EXPORTER_OTLP_HEADERS). Any words joined by "-" may come before the
 * last ones, so x-api-key, dd-api-key (Datadog) and x-goog-api-key (Google) match through api-key, and
 * lightstep-access-token through access-token. The others: x-auth-token (OpenStack), x-amz-security-token (AWS),
 * signoz-ingestion-key (SigNoz), ocp-apim-subscription-key (Azure API Management), x-sf-token (Splunk),
 * private-token and job-token (GitLab), x-honeycomb-team (Honeycomb), uptrace-dsn (Uptrace) and the signature of a
 * presigned AWS or Google Cloud Storage URL.
 */
const CREDENTIAL_HEADER_NAMES =
  /(?:[a-z0-9]+-)*(?:api-?key|auth-token|access-token|security-token|ingestion-key|subscription-key|sf-token)|private-token|job-token|x-honeycomb-team|uptrace-dsn|x-amz-signature|x-goog-signature/;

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
  // A query or form parameter that holds a secret: ?password=..., &token=..., access_token=..., api_key=..., and sig=
  // (the signature of an Azure shared access signature). The name must start the text or follow "?", "&", ";", ",",
  // a space or a quote. The secret stops at "&", "#", ";", a space or a quote. Names match in lower case only, as
  // query strings and form bodies write them, so the PWD=/home/... line that `env` prints is kept.
  /((?:^|[?&;,\s'"])(?:password|passwd|pwd|secret|client_secret|sig|api_?key|(?:access_|refresh_|auth_|private_|id_)?token)=)([^\s&#;'"<>]+)/g,
  // An HTTP Authorization or Proxy-Authorization header, written "name: value" (HTTP), "name=value" (a header list
  // such as OTEL_EXPORTER_OTLP_HEADERS, where a space may be written %20) or as a quoted key and value (JSON). The
  // scheme (Bearer, Basic, token, Bot, Digest, Api-Token, ApiKey, sso-key) is kept. The credential stops at a space,
  // a quote or ",", which separates the items of a header list.
  /((?<![a-z0-9])(?:proxy-)?authorization['"]?\s*[:=]\s*['"]?(?:(?:bearer|basic|token|bot|digest|api-token|apikey|sso-key)(?:\s+|%20))?)([^\s'",]+)/gi,
  // A header that carries a credential (CREDENTIAL_HEADER_NAMES), in any letter case, written as the Authorization
  // header is. The name must start the text or follow a space, ",", ";", "?", "&", "=" (as in the NAME=value lines
  // that `env` prints), a quote, "{" or "(". The value stops at a space, ",", ";", "&", "#", a quote, "<" or ">".
  new RegExp(`((?:^|[\\s,;?&='"{(])(?:${CREDENTIAL_HEADER_NAMES.source})['"]?\\s*[:=]\\s*['"]?)([^\\s,;&#'"<>]+)`, "gi"),
  // A bare Bearer or Basic credential, such as a variable set to "Bearer eyJ...". So that prose ("Bearer of bad news",
  // "Basic information") is kept, the credential must have a digit, "+", "/" or "=", and be 16 or more token
  // characters after Bearer or 12 or more base64 characters after Basic.
  /((?<![a-z0-9])bearer(?:\s+|%20))((?=[\w.~+/-]*[\d+/=])[\w.~+/-]{16,}=*)/gi,
  /((?<![a-z0-9])basic(?:\s+|%20))((?=[a-z0-9+/]*[\d+/=])[a-z0-9+/]{12,}=*)/gi,
  // A token in a known format (TOKEN_SHAPES). It must start a run of letters, digits, "_" and "-". The whole token
  // is the secret.
  new RegExp(`(?<![\\w-])()(${TOKEN_SHAPES.map((shape) => shape.source).join("|")})`, "g"),
  // A PEM private key ("-----BEGIN RSA PRIVATE KEY-----" and the like). The secret is everything up to the next "-----".
  /(-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----)((?:[^-]|-(?!----))+)/gi,
  // A JSON string field that holds a secret: private_key (a cloud service account file), password, client_secret,
  // and auth and identitytoken (a Docker config.json or DOCKER_AUTH_CONFIG).
  /("(?:private_key|password|client_secret|auth|identitytoken)"\s*:\s*")((?:[^"\\]|\\.)+)/gi,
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
 * query or form parameter, an Authorization or other credential header, a bare Bearer or Basic credential, a token in
 * a known format, a private key, a secret JSON field or a webhook URL.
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
 * of a URL, the value of a secret parameter, the credential of an Authorization or other credential header, a bare
 * Bearer or Basic credential, a token in a known format, the body of a PEM private key, a secret JSON field and the
 * path of a webhook URL. So a short secret, or one that came from somewhere other than the environment, is hidden too.
 */
export function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  for (const rule of SECRET_VALUE_RULES) out = out.replace(rule, `$1${REDACTED}`);
  return out;
}

/**
 * A copy of `value` with every string redacted, at any depth, object keys included (a key can come from the agent,
 * such as a tool name). Numbers, booleans and null are kept as they are. A key with no secret in it is kept as it is,
 * so field names never change. If a redacted key is the same as another key of the object, " (2)", " (3)" and so on
 * is added to it, so no entry is lost.
 */
export function redactDeep<T>(value: T, secrets: readonly string[]): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactText(v, secrets);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      const entries = Object.entries(v);
      const keys = redactKeys(entries.map(([key]) => key), secrets);
      return Object.fromEntries(entries.map(([, inner], i) => [keys[i] as string, walk(inner)]));
    }
    return v;
  };
  return walk(value) as T;
}

/** The keys of one object, redacted. Unchanged keys keep their names; a redacted key that clashes gets a number. */
function redactKeys(keys: readonly string[], secrets: readonly string[]): string[] {
  const redacted = keys.map((key) => redactText(key, secrets));
  const taken = new Set(redacted.filter((key, i) => key === keys[i]));
  return redacted.map((key, i) => {
    if (key === keys[i]) return key;
    let unique = key;
    for (let n = 2; taken.has(unique); n++) unique = `${key} (${n})`;
    taken.add(unique);
    return unique;
  });
}
