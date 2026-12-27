// Keeps secrets out of the agent's environment, and out of everything markscheme writes.
// The agent's output, traces and error messages are untrusted, so they are treated as places a secret can leak to.
//
// This is a guard against accidental leaks, not isolation. The agent runs as the same user as markscheme, so it can
// read markscheme's own environment (for example /proc/<pid>/environ on Linux) and anything else that user can read.
// For an agent you do not trust, run it where no secret exists: a CI job without the judge key or a write token
// (`markscheme run --defer-judge`), then judge in a separate job that runs no agent code (`markscheme rejudge`).

import type { AttemptResult, CaseResult, CheckResult, RunResult } from "./types.ts";

/** How much of markscheme's own environment the agent gets (suite key run.env). */
export type AgentEnvMode = "inherit" | "minimal";
export const AGENT_ENV_MODES: readonly AgentEnvMode[] = ["inherit", "minimal"];

/**
 * Names that hold a netrc file's logins, or its path: NETRC at the start or after an underscore (NETRC, as Go and
 * other tools read it, NETRC_DATA, CI_NETRC). A path is hidden but not redacted (holdsCredentialFilePath); the file's
 * text itself, with its passwords, is redacted whole.
 */
const NETRC_NAME = /(^|_)NETRC/i;

/**
 * The one rule set for secret names. A variable whose name matches any of these is kept from the agent, and its
 * whole value is redacted from everything markscheme writes, unless its last word says it holds a setting
 * (isSecretNamedSetting). Names match in any letter case. The rules are tested on the
 * name after HARMLESS_WORDS are taken out of it.
 */
const SECRET_NAME_RULES: readonly RegExp[] = [
  // Ends in one of these words, as the whole name or after an underscore: KEY (so API_KEY), KEYS, TOKEN, PASSWORD,
  // PASSWD, AUTH, AUTHKEY (Tailscale's TS_AUTHKEY and TAILSCALE_AUTHKEY), PAT (personal access token) or DSN. Digits
  // may follow, with or without an underscore (API_KEY2, API_KEY_2), or a version (GITHUB_TOKEN_V2). KEYBOARD, MONKEY,
  // PATH and AUTHOR do not match, because the word must end the name (but for digits or a version) and stand alone or
  // follow an underscore.
  /(^|_)(KEY|KEYS|TOKEN|PASSWORD|PASSWD|AUTH|AUTHKEY|PAT|DSN)(_?\d+|_V\d+)?$/i,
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
  // PRIVKEY is a short form of PRIVATE_KEY (SSH_PRIVKEY, MY_PRIVKEY).
  /PASSWORD|PASSWD|APIKEY|SECRET|PASSPHRASE|PRIVATE_?KEY|PRIVKEY|COOKIE|CREDENTIAL|WEBHOOK|CONNECTION_?STRING|CONN_?STR|KEYFILE|SERVICE_?ACCOUNT|WRITE_?KEY|SIGNING_?KEY|ENCRYPTION_?KEY|ACCESS_?KEY|MASTERKEY|APPKEY|LICENSEKEY|AUTHORIZATION/i,
  // A service account file in a variable (GCP_SA_JSON). SA must start the name or follow an underscore.
  /(^|_)SA_JSON/i,
  // Password managers and login tools that read a secret from one fixed name: sshpass -e (SSHPASS), the Bitwarden
  // CLI session key (BW_SESSION), the 1Password CLI session token (OP_SESSION_<account>), fastlane's Apple ID session
  // cookies (FASTLANE_SESSION) and the SonarQube scanner's token under its older name (SONAR_LOGIN).
  /^(SSHPASS|BW_SESSION|FASTLANE_SESSION|SONAR_LOGIN)$/i,
  /^OP_SESSION_/i,
  // A netrc file's logins (NETRC_NAME).
  NETRC_NAME,
  // CREDS as a word (CREDS, GCP_CREDS, DOCKER_CREDS_2, and Jenkins' MY_CREDS_PSW and MY_CREDS_USR from
  // credentials()). It is short for credentials and, unlike KEY, is seldom part of a name for anything else.
  /(^|_)CREDS(?=_|\d|$)/i,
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
  // A whole kubeconfig, often base64, which holds the cluster's client key or token: KUBE_CONFIG_DATA (deploy
  // workflows for EKS and other clusters), KUBE_CONFIG and any name that ends in KUBECONFIG_DATA (PROD_KUBECONFIG_DATA).
  // KUBECONFIG itself is kubectl's list of file paths, so it stays visible.
  /(^|_)KUBE_CONFIG(_DATA)?$|KUBECONFIG_DATA$/i,
  // The words that restore a crypto wallet: a BIP-39 mnemonic (MNEMONIC, WALLET_MNEMONIC), a seed phrase
  // (SEED_PHRASE, SEEDPHRASE), a recovery phrase and a wallet seed (WALLET_SEED). SEED alone stays visible, as it is
  // most often a random seed (RANDOM_SEED=42).
  /(^|_)(MNEMONIC|SEED_?PHRASE|RECOVERY_?PHRASE|WALLET_?SEED)(?=_|\d|$)/i,
  // The seed of a one-time password generator (TOTP_SEED, HOTP_SEED, OTP_SEED, MFA_SEED), which makes every code.
  // TOTP_SECRET and OTP_SECRET already match through SECRET.
  /(^|_)(T|H)?OTP_?SEED(?=_|\d|$)|(^|_)MFA_?SEED(?=_|\d|$)/i,
  // Code signing bundles, which hold a private key: a Java or Android keystore (ANDROID_KEYSTORE_BASE64,
  // RELEASE_KEYSTORE), a PKCS #12 file (SIGNING_P12, CERT_PFX_BASE64), electron-builder's CSC_LINK and WIN_CSC_LINK
  // (a .p12 or .pfx as base64, a link or a path), and a certificate given as base64 or PKCS #12
  // (BUILD_CERTIFICATE_BASE64, the name GitHub's docs use for an Apple signing .p12). A certificate alone is public,
  // but in a variable as base64 it is most often such a bundle, with its private key. PEM certificates (TLS_CERT,
  // CA_CERTIFICATE) stay public material.
  /(^|_)KEYSTORE|(^|_)(P12|PFX)(?=_|$)|(^|_)CSC_LINK$|(^|_)CERT(IFICATE)?_(BASE64|B64|P12|PFX)(?=_|$)/i,
  // JAAS as a word: a Java login configuration, which for Kafka holds the login itself (KAFKA_SASL_JAAS_CONFIG in the
  // Confluent images, CONNECT_SASL_JAAS_CONFIG, SPRING_KAFKA_PROPERTIES_SASL_JAAS_CONFIG), with username="..." and
  // password="...". When it holds the path of a JAAS file instead, the path is not redacted (holdsCredentialFilePath).
  /(^|_)JAAS(?=_|\d|$)/i,
  // HMAC, SALT and PEPPER as words: the key of an HMAC (HMAC, HMAC_SHA256) and the secret mixed into a password hash
  // (HASH_SALT, MY_SALT, PEPPER, PASSWORD_PEPPER_2). They must start the name or follow an underscore, and end it or
  // come before "_" or a digit, so SALTWATER, SALTSTACK_HOME and PEPPERONI stay visible. SALT_ROUNDS and the like are
  // settings (HARMLESS_WORDS).
  /(^|_)(HMAC|SALT|PEPPER)(?=_|\d|$)/i,
];

/**
 * Parts of a name that hold no secret, taken out (replaced by "_") before SECRET_NAME_RULES are tested, so that the
 * rest of the name still decides. Token counts: TOKENS after a word that limits or counts them (MAX_TOKENS,
 * MAX_THINKING_TOKENS, CLAUDE_CODE_MAX_OUTPUT_TOKENS, MAX_NEW_TOKENS) or TOKEN or TOKENS before one (TOKEN_LIMIT,
 * TOKENS_PER_MINUTE). TIKTOKEN (a tokeniser and its cache) and TOKENIZER. And keys of a sorted or partitioned table
 * (SORT_KEY, PARTITION_KEY, RANGE_KEY, FOREIGN_KEY), which are column names, not credentials. So MAX_TOKENS_API_KEY
 * still matches, through API_KEY. And GIT_CONFIG_KEY_<n>, which holds the name of a git config setting
 * (url.https://github.com/.insteadOf, user.email), not a key. And COOKIECUTTER, the project template tool, whose
 * COOKIECUTTER_CONFIG names its user config file (default template answers and folders, no login). So
 * COOKIECUTTER_CONFIG reaches the agent, and COOKIECUTTER_API_KEY still matches. And settings of a salt: how many
 * rounds a hash takes (BCRYPT_SALT_ROUNDS, SALT_ROUNDS) and how long a salt is (SALT_LENGTH, SALT_SIZE, SALT_BYTES),
 * which are numbers, not the salt.
 * Ambiguous names stay hidden: S3_KEY and PRIMARY_KEY are often access keys (Azure calls its keys primary and
 * secondary), CACHE_KEY can be the key of a hosted cache, and HASH_KEY can be an HMAC key.
 */
const HARMLESS_WORDS: readonly RegExp[] = [
  /(^|_)(MAX|MIN|NUM|LIMIT|BUDGET|OUTPUT|INPUT|THINKING|COMPLETION|CONTEXT|PROMPT|NEW|RESPONSE|REASONING|RESERVED|WINDOW)_TOKENS(?=_|$)/gi,
  /(^|_)TOKENS?_(LIMIT|BUDGET|COUNT|PER)(?=_|$)/gi,
  /TIKTOKEN|TOKENIZER/gi,
  /(^|_)(SORT|PARTITION|RANGE|FOREIGN)_KEY(?=_|$)/gi,
  /(^|_)DISTRUSTED_KEYS(?=_|$)/gi,
  /^GIT_CONFIG_KEY(?=_\d+$)/gi,
  /COOKIECUTTER/gi,
  /(^|_)SALT_(ROUNDS|LENGTH|LEN|SIZE|BYTES)(?=_|$)/gi,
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
 * GIT_CONFIG_KEY_<n> and GIT_CONFIG_VALUE_<n> are among them. Their values are most often ordinary text, such as
 * "git@github.com:" for url.<base>.insteadOf, and redacting that whole would rewrite every git remote in the output.
 * The credentials git config carries are found by the value rules: the credential of an "AUTHORIZATION: basic ..."
 * extraheader, and the password or token user name of a URL.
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
  // Tailscale auth keys, API access tokens, OAuth clients and webhook secrets: tskey-auth-, tskey-api-,
  // tskey-client-, tskey-webhook- and so on, then 16 or more letters, digits or "-".
  /tskey-[a-z]+-[A-Za-z0-9-]{16,}/,
  // DigitalOcean personal access (dop_v1_), OAuth (doo_v1_) and refresh (dor_v1_) tokens: 64 hex characters.
  /do[opr]_v1_[a-f0-9]{64}/,
  // SendGrid API keys: "SG.", a 22-character id, "." and a 43-character secret.
  /SG\.[\w-]{22}\.[\w-]{43}/,
  // Grafana service account tokens (glsa_, 32 characters, "_" and an 8-character hex check) and Grafana Cloud access
  // policy tokens (glc_ and base64).
  /glsa_[A-Za-z0-9]{32}_[A-Fa-f0-9]{8}/,
  /glc_[A-Za-z0-9+/]{32,}={0,2}/,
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
 * The characters of a credential that follows its name (a header, a parameter or Authorization): anything but a
 * space, a quote or backtick, a bracket of any kind, "<", ">", or the ",", ";", "&" and "#" that separate items of a
 * header list or query. So a credential never takes in the "`" or ")" that closes a code span or a Markdown link,
 * and template syntax such as <token>, {token} and `Bearer ${token}` is never taken for a credential.
 */
const CREDENTIAL_CHARS = "[^\\s'\"`,;&#<>()[\\]{}]+";

/**
 * Text that docs and code write where a credential goes: a shell or Windows variable ($TOKEN, %TOKEN%), a name that
 * starts YOUR_ or MY_ or ends _HERE (YOUR_API_KEY, paste-key-here), a run of x's, stars or dots, one character
 * repeated, and the words REDACTED and changeme (also change_me and change-me). Any letter case.
 */
const PLACEHOLDER = /^\$|^%\w+%$|^(?:your|my)[_-]|[_-]here$|x{4}|\*{3}|\.{3}|…|redacted|change[_-]?me|^(.)\1*$/i;

/** Characters a credential found after its name never has: a space, a bracket of any kind, "<", ">" or a backtick. */
const NOT_IN_CREDENTIAL = /[\s`(){}[\]<>]/;

/**
 * One part of a name in code: words that each start with one or more capitals (authHeader, XMLHttpRequest, userID),
 * all capitals, or all small letters. Every lower-case run after a capital has 2 or more letters, which random
 * characters seldom have.
 */
const NAME_PART = /^[a-z]*(?:[A-Z]+[a-z]{2,})*[A-Z]*$/;
/** Longer values are not taken for names in code, which also keeps NAME_PART's work small. */
const MAX_NAME_LENGTH = 100;

/** True when a value without digits is written like a name in code: NAME_PARTs joined by ".", "_" or "-" (process.env.API_KEY). */
function looksLikeName(value: string): boolean {
  return value.length <= MAX_NAME_LENGTH && value.split(/[._-]/).every((part) => NAME_PART.test(part));
}

/**
 * True when the value found after a credential's name (an Authorization or other credential header, a secret
 * parameter or a secret config key) looks like a credential rather than a placeholder, code or prose. It must have
 * MIN_SECRET_LENGTH or more characters, no space, bracket, "<", ">" or backtick, and not be a PLACEHOLDER. And it must
 * have a digit, or both small and capital letters in a pattern that is not a name in code. It must not be an ISO
 * date or time, numbers joined by dots (DOTTED_NUMBERS) or a file path (looksLikePath). So "Bearer <token>", "$TOKEN",
 * "YOUR_API_KEY", "required", "at least 12 characters", "authHeader", "2026-12-10", "1.3.6.1.5.5.7.3.1" and
 * "/home/user/project1" are kept, and "hunter2hunter2",
 * "k-0123456789" and "dXNlcjpwYXNz" (base64) are credentials.
 */
export function looksLikeCredential(value: string): boolean {
  if (value.length < MIN_SECRET_LENGTH || NOT_IN_CREDENTIAL.test(value) || PLACEHOLDER.test(value)) return false;
  if (ISO_DATE_OR_TIME.test(decodePercent(value)) || DOTTED_NUMBERS.test(value) || looksLikePath(value)) return false;
  if (/\d/.test(value)) return true;
  return /[a-z]/.test(value) && /[A-Z]/.test(value) && !looksLikeName(value);
}

/**
 * An ISO 8601 date, date and time, or time, with an optional fraction of a second and time zone: 2026-12-10,
 * 2026-12-10T09:30:00Z, 09:30:00.5+01:00. A query string writes ":" as %3A, so the value is tested percent-decoded.
 */
const ISO_DATE_OR_TIME = /^(?:\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?)?|\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?)(?:Z|[+-]\d{2}(?::?\d{2})?)?$/i;

/**
 * Numbers joined by dots: an object identifier (SERVER_AUTH = '1.3.6.1.5.5.7.3.1' in Python's ssl.py), a version or
 * an IPv4 address.
 */
const DOTTED_NUMBERS = /^\d+(?:\.\d+)+$/;

/** The start of a file path: "/", "~/", "./", "../" or a Windows drive ("C:\" or "C:/"). Group 1 is the rest. */
const PATH_START = /^(?:\/|~\/|\.\.?\/|[A-Za-z]:[\\/])(.*)$/s;
/** A part of a path in small letters, digits, ".", "_", "-", "@" and "~" (project1, .config, @types, node_modules). */
const LOWER_PATH_PART = /^[a-z0-9._@~-]*$/;

/**
 * True when a value is a file path (/home/user/project1, ~/.config/app, C:\Users\Sam\Project2): it starts as a path
 * does, and each part between "/" or "\" is in small letters and digits (LOWER_PATH_PART) or is written like a name
 * in code, perhaps with digits at the end (Users, MyDocs, Project2). A credential in standard base64 can start with
 * "/", but its parts mix small letters, capitals and digits at random, so it is not taken for a path.
 */
function looksLikePath(value: string): boolean {
  const rest = PATH_START.exec(value)?.[1];
  return rest !== undefined && rest.split(/[\\/]/).every((part) => LOWER_PATH_PART.test(part) || looksLikeName(part.replace(/\d+$/, "")));
}

/** A whole value in angle brackets (<your-key>, <password>), or the name in braces of a template ({token}, {{api_key}}). */
function isTemplate(value: string): boolean {
  const braced = /^\{+([^{}]*)\}+$/.exec(value)?.[1];
  return /^<[^<>]*>$/.test(value) || (braced !== undefined && looksLikeName(braced));
}

/**
 * True when the whole text of a quoted string or element that a secret name labels (a JSON field such as "password",
 * <password> in XML, SECRET_KEY = '...') is a secret, whatever its shape: lower-case words joined by "-"
 * (correct-horse-battery-staple), a long run of letters, or text with "#", "!" or "@" in it. Only text that cannot be a
 * credential is kept: fewer than MIN_SECRET_LENGTH characters, prose (it has a space), a PLACEHOLDER, a template
 * (isTemplate), one plain word (isPlainWord: "required"), an ISO date or time, numbers joined by dots and a file path.
 */
function isQuotedSecret(value: string): boolean {
  if (value.length < MIN_SECRET_LENGTH || /\s/.test(value) || PLACEHOLDER.test(value) || isTemplate(value)) return false;
  if (ISO_DATE_OR_TIME.test(decodePercent(value)) || DOTTED_NUMBERS.test(value) || looksLikePath(value)) return false;
  return !isPlainWord(value);
}

/** True for any secret part a rule finds: its pattern alone says it is a secret. */
function always(): boolean {
  return true;
}

/** True unless the secret part is a PLACEHOLDER, for rules whose pattern already asks for a credential's shape. */
function notPlaceholder(secret: string): boolean {
  return !PLACEHOLDER.test(secret);
}

/** A secret value rule: where a secret is (pattern) and whether what it found is one (accepts). */
interface ValueRule {
  /** Global. Group 1 is the context before the secret, which is kept; group 2 is the secret. */
  pattern: RegExp;
  /**
   * True when group 2 of a match (`secret`, after `before`, group 1, and followed by `after`, the next
   * AFTER_LENGTH characters of the text) is a secret. A match it refuses is left as it is.
   */
  accepts: (secret: string, before: string, after: string) => boolean;
}

/**
 * How much of the text after a secret the rules look at: enough for a quote, a bracket, an operator or the END line
 * of a private key.
 */
const AFTER_LENGTH = 80;

/** The end of `before` when the value starts a quoted string: "=" or ":", optional spaces or a scheme, and a quote. */
const OPENING_QUOTE = /[:=]\s*(['"])[^'"]*$/;

/**
 * What follows a value in code but not a credential: "(" or "[" straight after it (a call or an index, as in
 * hashlib.sha256(raw) or os.environ["KEY"]), or, after spaces, an operator that joins it to more code (+, *, %, ??, ?,
 * ||, or, and, if). "-", "/", "&&" and "|" are not on the list, as prose and shell commands put them after a secret
 * ("API_KEY=... && npm start").
 */
const CODE_AFTER_VALUE = /^(?:[([]|[ \t]+(?:[+*%?]|\?\?|\|\||(?:or|and|if)(?![\w$]))(?:[ \t]|$))/;

/** One part of a dotted name in code: an identifier (sha256, API_KEY_V2, getEncoder). */
const IDENTIFIER = /^[A-Za-z_]\w*$/;

/**
 * True when a value is a path of names in code joined by ".", "::" or, in TypeScript, "?." and "!." (and perhaps
 * ending in "!"): settings.API_KEY_V2, process.env.API_KEY_2!, hashlib.sha256, SecureRandom.urlsafe_base64,
 * Digest::SHA256.hexdigest. Each part is an identifier written like a name in code (looksLikeName), perhaps with
 * digits at the end. A token with a "." in it, such as a Google access token ("ya29." and random characters), mixes
 * letters and digits at random in its parts, so it is not taken for code.
 */
function looksLikeCodePath(value: string): boolean {
  if (value.length > MAX_NAME_LENGTH) return false;
  const parts = value.replace(/!$/, "").split(/[?!]?\.|::/);
  return parts.length >= 2 && parts.every((part) => IDENTIFIER.test(part) && looksLikeName(part.replace(/\d+$/, "")));
}

/**
 * True when a value found after a credential's name is code rather than a literal: a call, an index, a member path or
 * part of a longer expression (`password = hashlib.sha256(raw)`, `token = uuid.uuid4().hex`, `api_key =
 * settings.API_KEY_V2`). A value written as a whole quoted string ("..." or '...', closed straight after it) is a
 * literal, whatever it holds.
 */
function isCodeExpression(value: string, before: string, after: string): boolean {
  const quote = OPENING_QUOTE.exec(before)?.[1];
  if (quote !== undefined && after.startsWith(quote)) return false;
  return CODE_AFTER_VALUE.test(after) || looksLikeCodePath(value);
}

/**
 * True when the value found after a credential's name is a literal (not code, isCodeExpression) that looks like a
 * credential (looksLikeCredential). For the parameter, header, Authorization and config line rules.
 */
function isCredentialLiteral(secret: string, before: string, after: string): boolean {
  return looksLikeCredential(secret) && !isCodeExpression(secret, before, after);
}

/**
 * The characters of a secret parameter's value: CREDENTIAL_CHARS, but a "\" before a quote ends it, so the value of
 * password=\"...\" (a JAAS line inside a JSON string) does not take in the "\" of the closing quote.
 */
const PARAMETER_CHARS = "(?:[^\\s'\"`,;&#<>()[\\]{}\\\\]|\\\\(?!['\"]))+";
/** The quote, perhaps "\"-escaped, that opens a parameter's value: the end of `before` (password=", token=\'). */
const PARAMETER_QUOTE = /=(\\?['"])$/;

/**
 * True when a secret parameter's value is a credential literal (isCredentialLiteral) and, if a quote opens it
 * (PARAMETER_QUOTE), the same quote closes it straight after. So password="S3cr3tPassw0rd" is a credential, and the
 * code in "&access_token="+accessTokenValue, where the quote closes a string before the value, is not.
 */
function isParameterCredential(secret: string, before: string, after: string): boolean {
  const quote = PARAMETER_QUOTE.exec(before)?.[1];
  if (quote !== undefined && !after.startsWith(quote)) return false;
  return isCredentialLiteral(secret, before, after);
}

/**
 * The name in a NAME=value or NAME: value assignment that ends `before` (group 1 of the assignment rule): capital
 * letters, digits and "_", then "=" or ":", with optional spaces and an opening quote.
 */
const ASSIGNED_NAME = /([A-Z][A-Z0-9_]*)\s*[=:]\s*['"]?$/;

/**
 * True when an assignment sets a variable whose whole value is a secret (redactsWholeValue: API_KEY, DB_PASSWORD,
 * not TOKEN_URL) to a credential literal (isCredentialLiteral).
 */
function assignsCredential(secret: string, before: string, after: string): boolean {
  const name = ASSIGNED_NAME.exec(before)?.[1];
  return name !== undefined && redactsWholeValue(name, secret) && isCredentialLiteral(secret, before, after);
}

/**
 * Keys of a config file line whose value is a secret: YAML (client_secret: ...), TOML and INI (aws_secret_access_key
 * = ..., as in ~/.aws/credentials), Rails (secret_key_base: ...) and key files (passphrase: ...). A fixed list, as for
 * JSON fields, because the name rules would also take in keys of code and config that are not credentials (key,
 * cache_key).
 */
const CONFIG_SECRET_KEYS =
  "password|passwd|passphrase|pass|secret|client_?secret|secret_?key(?:_?base)?|(?:aws_)?secret_?access_?key|api_?key|(?:access|refresh|auth|id|private)_?token|token";
/** CONFIG_SECRET_KEYS as a whole key, in any letter case. */
const CONFIG_SECRET_KEY = new RegExp(`^(?:${CONFIG_SECRET_KEYS})$`, "i");

/** The name that sets a quoted string, as `before` ends with it: the name, perhaps in quotes, "=" or ":" and the opening quote. */
const QUOTED_NAME = /([A-Za-z_]\w*)['"]?\s*[=:]\s*['"]$/;

/**
 * Last words of settings that list things, as Django names them: AUTH_PASSWORD_VALIDATORS, PASSWORD_HASHERS and
 * SECRET_KEY_FALLBACKS. A quoted string such a name sets is often a class name or a note, so it must look like a
 * credential (looksLikeCredential) to be a secret. An old key in SECRET_KEY_FALLBACKS has digits, so it still is one.
 */
const LIST_SETTING_WORDS = /_(VALIDATORS|HASHERS|FALLBACKS|BACKENDS|CLASSES)$/;

/**
 * A key in any letter case whose last word is password, passwd or passphrase (db_password, dbPassword,
 * userpassword), or pwd as the whole key or after "_" (admin_pwd).
 */
const PASSWORD_KEY = /(?:password|passwd|passphrase|(?:^|_)pwd)$/i;

/**
 * True when a whole quoted string that a name sets (SECRET_KEY = '...', password: "...", {'token': '...'}) is a
 * secret. A name in capitals whose whole value is a secret (redactsWholeValue: SECRET_KEY, DB_PASSWORD, not TOKEN_URL)
 * makes it one whatever its shape (isQuotedSecret), unless the name ends in a LIST_SETTING_WORDS word. A key in any
 * other case must be in CONFIG_SECRET_KEYS (password, secret_key) or end in a password word (PASSWORD_KEY:
 * db_password, dbPassword). Then, as for a list setting, the string must look like a credential (looksLikeCredential),
 * so a doc example such as password="alice-secret" in a Kafka JAAS line is kept. Either way the secret is the whole
 * string, so a "#" in it does not end it.
 */
function isQuotedSecretLiteral(secret: string, before: string): boolean {
  const name = QUOTED_NAME.exec(before)?.[1];
  if (name === undefined) return false;
  if (CAPITALS_NAME.test(name)) {
    if (!redactsWholeValue(name, secret)) return false;
    return LIST_SETTING_WORDS.test(name) ? looksLikeCredential(secret) : isQuotedSecret(secret);
  }
  return (CONFIG_SECRET_KEY.test(name) || PASSWORD_KEY.test(name)) && looksLikeCredential(secret);
}

/** A value rule for a whole string in `quote` that a name sets (isQuotedSecretLiteral). The string ends at the same quote, on the same line. */
function quotedLiteralRule(quote: "'" | '"'): ValueRule {
  return {
    pattern: new RegExp(`((?:^|[\\s;,({'"\`])[A-Za-z_]\\w*['"]?\\s*[=:]\\s*${quote})((?:[^${quote}\\r\\n\\\\]|\\\\.)+)(?=${quote})`, "g"),
    accepts: (secret, before) => isQuotedSecretLiteral(secret, before),
  };
}

/**
 * Keys of a JSON field that can name something other than a secret: a bare token (a page cursor such as
 * "next_page_cursor"), secret ("is-the-sauce") or auth (the name of a login flow such as "oauth2-pkce"). The string
 * of any other secret field is a secret whatever its shape.
 */
const AMBIGUOUS_JSON_KEY = /^(?:token|secret|auth)$/i;
/** The key of the JSON field that `before` ends with: the key in quotes, ":" and the opening quote. */
const JSON_KEY = /"(\w+)"\s*:\s*"$/;

/**
 * True when a value is two or more words joined by "/", "+", ".", "_", "~" or "-" (writtenAsWords), each with a
 * letter in it: next_page_cursor, is-the-sauce, oauth2-pkce, abc-def-ghi-jkl. A random credential seldom splits into
 * such words, and "k-0123456789" does not, as "0123456789" has no letter.
 */
function isJoinedWords(value: string): boolean {
  const pieces = value.split(/[/+._~-]/);
  return pieces.length >= 2 && writtenAsWords(value) && pieces.every((piece) => /[A-Za-z]/.test(piece));
}

/**
 * True when the text that an ambiguous name labels (a JSON token, secret or auth field, or an XML <token> or <apiKey>)
 * is a secret: it would be one under any name (isQuotedSecret), and it is not words joined by "-", "_" or the like
 * (isJoinedWords). So "abc#def!ghi" and a run of 26 small letters count, and "next_page_cursor" does not.
 */
function isLabelledSecret(value: string): boolean {
  return isQuotedSecret(value) && !isJoinedWords(value);
}

/**
 * True when the string of a JSON secret field is a secret: for an AMBIGUOUS_JSON_KEY when isLabelledSecret says so,
 * and for any other key whatever its shape (isQuotedSecret).
 */
function isJsonSecret(secret: string, before: string): boolean {
  const key = JSON_KEY.exec(before)?.[1] ?? "";
  return AMBIGUOUS_JSON_KEY.test(key) ? isLabelledSecret(secret) : isQuotedSecret(secret);
}

/**
 * Elements whose text is a secret, in any letter case and with or without "_" (as the JSON field rule names them):
 * <password> and <passphrase> in Maven's settings.xml, and <secret>, <token>, <apiKey> and the like in other XML
 * config files.
 */
const XML_SECRET_ELEMENTS = "password|passwd|passphrase|secret|client_?secret|secret_?(?:access_?)?key|(?:access_?|refresh_?|auth_?|id_?)?token|api_?key";
/**
 * Elements whose whole text is a secret whatever its shape. The text of the other XML_SECRET_ELEMENTS must pass
 * isLabelledSecret, since <token> and <apiKey> also hold ordinary text, such as the words of a CoreNLP document.
 */
const XML_PASSWORD_ELEMENT = /^(?:password|passwd|passphrase)$/i;
/** The name of the opening tag that ends `before`, with an optional namespace prefix (<password>, <m:password id="x">). */
const OPENING_TAG = /<([\w:-]+)[^<>]*>\s*$/;
/** The name of the closing tag that starts `after`, perhaps after spaces and line breaks (</password>). */
const CLOSING_TAG = /^\s*<\/([\w:-]+)\s*>/;

/**
 * True when the text of a secret element is closed by the same element (</password>) and is a secret: whatever its
 * shape for a password element (XML_PASSWORD_ELEMENT, isQuotedSecret), and when isLabelledSecret says so for any
 * other. The rule's pattern leaves the spaces and line breaks around the text out of it.
 */
function isXmlSecret(secret: string, before: string, after: string): boolean {
  const name = OPENING_TAG.exec(before)?.[1];
  if (name === undefined || name !== CLOSING_TAG.exec(after)?.[1]) return false;
  return XML_PASSWORD_ELEMENT.test(name.replace(/^.*:/, "")) ? isQuotedSecret(secret) : isLabelledSecret(secret);
}

/**
 * One word of prose or a name: capitals, then small letters, then digits, each part optional (Input, TCP, and,
 * IPv4, amd64, Dockerfile2). Random base64 or token characters seldom have this order.
 */
const WORD_PIECE = /^[A-Z]*[a-z]*\d*$/;

/**
 * True when every piece of a value between "/", "+", ".", "_", "~" and "-" is a WORD_PIECE, as in Input/Output,
 * TCP/IP, and/or, read/write, i386/amd64 and arithmetic+algebra. An empty piece ("a//b") is not a word.
 */
function writtenAsWords(value: string): boolean {
  return value
    .replace(/=+$/, "")
    .split(/[/+._~-]/)
    .every((piece) => piece !== "" && WORD_PIECE.test(piece));
}

/**
 * True when a bare Bearer credential is not a PLACEHOLDER and not words joined by "/" or "+" ("Bearer
 * token/credential pairs"). The rule's pattern already asks for 16 or more characters with a digit, "+", "/" or "=".
 */
function isBearerCredential(secret: string): boolean {
  return notPlaceholder(secret) && !(/[/+]/.test(secret) && writtenAsWords(secret));
}

/** Standard base64 with optional "=" padding. */
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/**
 * True when text has no control character and no replacement character (what invalid UTF-8 decodes to), as a
 * "user:password" login has none.
 */
function isPrintable(text: string): boolean {
  return [...text].every((ch) => ch >= " " && ch !== "\u007f" && ch !== "\ufffd");
}

/** True when a value has the length of base64 with its "=" padding: a multiple of 4. */
function hasBase64Length(value: string): boolean {
  return value.length % 4 === 0;
}

/** True when a value is base64 of a "user:password" login (RFC 7617): it decodes to text with a ":" and no control character. */
function decodesToLogin(value: string): boolean {
  const unpadded = value.replace(/=+$/, "");
  if (!BASE64.test(value) || unpadded.length % 4 === 1 || (value.endsWith("=") && value.length % 4 !== 0)) return false;
  const decoded = Buffer.from(value, "base64").toString("utf8");
  return decoded.includes(":") && isPrintable(decoded);
}

/**
 * True when a bare Basic credential is real rather than prose ("Basic Input/Output System"): it is not a PLACEHOLDER
 * and not written as words (writtenAsWords: Input/Output, TCP/IP, and/or, Dockerfile2), and it decodes to a
 * "user:password" login, or it has the length of base64 (hasBase64Length) and a digit, "+", "/" or "=".
 */
function isBasicCredential(secret: string): boolean {
  if (PLACEHOLDER.test(secret) || writtenAsWords(secret)) return false;
  return decodesToLogin(secret) || (hasBase64Length(secret) && /[\d+/=]/.test(secret));
}

/** A line break in a private key: a real one, or "\n" written out, as in a JSON string or a .env file. */
const KEY_LINE_BREAK = /\r?\n|(?:\\r)?\\n/;
/** KEY_LINE_BREAK as a group, for the private key rules. */
const KEY_BREAK = `(?:${KEY_LINE_BREAK.source})`;
/** The end of a whole line: a line break, a "\" that may start one written out, or the end of the text. */
const LINE_ENDS = "(?![^\\r\\n\\\\])";
/** One line of a key body: base64 characters only. */
const KEY_BODY_LINE = /^[A-Za-z0-9+/=]+$/;
/** A header line of a PEM or OpenPGP block: Proc-Type: 4,ENCRYPTED, DEK-Info: ..., Version: GnuPG v2, Comment: ... */
const ARMOUR_HEADER = /^[A-Za-z][A-Za-z0-9-]*:(?:[ \t].*)?$/;

/**
 * True when the text between a private key's BEGIN and END lines is a key body: lines of base64 (KEY_BODY_LINE),
 * header lines (ARMOUR_HEADER) and blank lines, with MIN_SECRET_LENGTH or more base64 characters. "..." or "<your
 * key>" in docs is not a body.
 */
function isKeyBody(body: string): boolean {
  let base64Length = 0;
  for (const line of body.split(KEY_LINE_BREAK).map((l) => l.trim())) {
    if (KEY_BODY_LINE.test(line)) base64Length += line.length;
    else if (line !== "" && !ARMOUR_HEADER.test(line)) return false;
  }
  return base64Length >= MIN_SECRET_LENGTH;
}

/** The kind of key a BEGIN or END line names: RSA PRIVATE KEY, PRIVATE KEY, PGP PRIVATE KEY BLOCK. */
const KEY_KIND = "[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?";
/** A BEGIN line at the start of the text, and an END line, with the kind of key in group 1. */
const BEGIN_KIND = new RegExp(`^-----BEGIN (${KEY_KIND})-----`, "i");
const END_KIND = new RegExp(`^-----END (${KEY_KIND})-----`, "i");

/**
 * True when the text between a private key's BEGIN line (`before`) and the END line that `after` starts with is a
 * key body (isKeyBody), and the END line names the same kind of key.
 */
function isPrivateKeyBlock(body: string, before: string, after: string): boolean {
  const begin = BEGIN_KIND.exec(before)?.[1];
  const end = END_KIND.exec(after)?.[1];
  return begin !== undefined && begin.toUpperCase() === end?.toUpperCase() && isKeyBody(body);
}

/** The start of an END line, after an optional line break. */
const END_LINE_NEXT = new RegExp(`^${KEY_BREAK}?-----END `);

/**
 * True when base64 lines that follow a private key's BEGIN line have no END line after them (a key cut short, as
 * `head -5 id_rsa` prints it). A whole block is left to isPrivateKeyBlock, which also checks its END line.
 */
function isKeyWithoutEnd(_body: string, _before: string, after: string): boolean {
  return !END_LINE_NEXT.test(after);
}

/**
 * The parts of a connection string whose value is a secret, in any letter case: Password and Pwd (ADO.NET, ODBC),
 * AccountKey (Azure Storage) and SharedAccessKey (Azure Service Bus and Event Hubs).
 */
const CONNECTION_SECRET_KEYS = "password|pwd|account_?key|shared_?access_?key";

/**
 * True when a connection string part (Password=...) is one: a ";" comes before its name or straight after its value,
 * so `PWD=/home/user` in `env` output is not taken for one. The value must be a credential literal.
 */
function isConnectionStringSecret(secret: string, before: string, after: string): boolean {
  return (before.startsWith(";") || after.startsWith(";")) && isCredentialLiteral(secret, before, after);
}

/** The key of a KEY=value command line option, as `before` ends with it (--from-literal=password=). */
const OPTION_KEY = /([\w.-]+)=$/;
/** A variable name in capitals, as --build-arg and --set give them (NPM_TOKEN). */
const CAPITALS_NAME = /^[A-Z][A-Z0-9_]*$/;
/**
 * Last words of a lower-case or camelCase option key that holds a secret: password, rootPassword, db-password,
 * api.token, client_secret. A bare "secret" is not on the list, because a chart's existingSecret or secret names a
 * Kubernetes Secret rather than holding one.
 */
const OPTION_SECRET_WORDS = /(^|_)(password|passwd|pwd|passphrase|token|api_?key|secret_?key|access_?key|private_?key|client_?secret)$/i;

/**
 * True when a KEY=value command line option sets a secret to a credential literal. A key in capitals must be a name
 * whose whole value is a secret (redactsWholeValue: NPM_TOKEN, not TOKEN_URL). Any other key must end in one of
 * OPTION_SECRET_WORDS, after its last "." and with "-" and camelCase read as "_" (auth.rootPassword, db-password, not
 * username or auth.existingSecret).
 */
function setsSecretOption(secret: string, before: string, after: string): boolean {
  const key = OPTION_KEY.exec(before)?.[1];
  if (key === undefined || !isCredentialLiteral(secret, before, after)) return false;
  if (CAPITALS_NAME.test(key)) return redactsWholeValue(key, secret);
  return OPTION_SECRET_WORDS.test(lastKeyWord(key));
}

/** The last word of a dotted key, after its last ".", with "-" and camelCase read as "_" (keyStorePassword: key_Store_Password). */
function lastKeyWord(key: string): string {
  return (key.split(".").pop() as string).replace(/([a-z0-9])([A-Z])/g, "$1_$2").replaceAll("-", "_");
}

/** The name of a Java system property (-D) or Gradle project property (-P), as `before` ends with it, with an optional opening quote. */
const PROPERTY_NAME = /-[DP]([\w.-]+)=(?:\\?['"])?$/;
/**
 * Last words of a property name that holds a secret: OPTION_SECRET_WORDS, and a bare "secret" too
 * (-Doauth.client.secret=...), as a property is set to a value, not to the name of a Kubernetes Secret.
 */
const PROPERTY_SECRET_WORDS = /(^|_)(password|passwd|pwd|passphrase|secret|token|api_?key|secret_?key|access_?key|private_?key|client_?secret)$/i;

/**
 * True when a -D or -P option sets a property whose last word holds a secret (PROPERTY_SECRET_WORDS, read as
 * lastKeyWord does: -Djavax.net.ssl.keyStorePassword, -Dgpg.passphrase, -Dsonar.token, -PsigningPassword) to a
 * credential literal (isParameterCredential). So -Dpassword.min.length=12 and -Dgpg.passphrase=${env.GPG_PASSPHRASE}
 * are kept.
 */
function setsSecretProperty(secret: string, before: string, after: string): boolean {
  const name = PROPERTY_NAME.exec(before)?.[1];
  return name !== undefined && PROPERTY_SECRET_WORDS.test(lastKeyWord(name)) && isParameterCredential(secret, before, after);
}

/**
 * Command line arguments between a command's name and a password option: 20 words or fewer, each after spaces or
 * tabs, none of which runs past a ";", "|" or line break into the next command. The limit keeps the work for each
 * command name small, so the rules that use it stay linear.
 */
const COMMAND_ARGS = "(?:[ \\t]+[^\\s;|]+){0,20}?";
/** The MySQL and MariaDB clients and tools, all of which read a password from -p<password> and --password=<password>. */
const MYSQL_COMMANDS = "mysql|mysqladmin|mysqldump|mysqlimport|mysqlshow|mysqlcheck|mysqlpump|mysqlbinlog|mariadb|mariadb-admin|mariadb-dump";
/**
 * The options sshpass takes before the command it runs: -v, and -P (the prompt) or -d (a file descriptor) with their
 * value. Only these are passed over, so the -p of the command it runs (ssh -p 2222, scp -p) is never read as the
 * password.
 */
const SSHPASS_OPTIONS = "(?:[ \\t]+(?:-v|-[Pd][ \\t]*[^\\s-]\\S*)){0,4}";
/**
 * The netrc fields that may come between "machine <host>" or "login <name>" and "password": up to three login,
 * account or port fields, each with its value, on the same line or the next lines. The limit keeps the work for each
 * "machine" or "login" small, so the netrc rule stays linear.
 */
const NETRC_FIELDS = "(?:\\s+(?:login|account|port)[ \\t]+\\S+){0,3}";

/** A URL with a password (scheme://user:password@host): the context before the password, and the password. */
const URL_WITH_PASSWORD = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s/?#@:]*:)([^\s/?#@]+)(?=@)/gi;

/**
 * The one rule set for secret values. A variable whose value has a secret any of these find is kept from the agent,
 * whatever its name. In every value and every string markscheme writes, each secret found (group 2) becomes "***" and
 * the context before it (group 1) is kept.
 */
const SECRET_VALUE_RULES: readonly ValueRule[] = [
  // The rules for a whole quoted string or element come first, so that no other rule redacts part of the string and
  // leaves the rest of it (the "#9v'" of SECRET_KEY = 'django-insecure-...#9v').
  // A JSON string field that holds a private key (private_key or privateKey, as in a cloud service account file).
  { pattern: /("private_?key"\s*:\s*")((?:[^"\\]|\\.)+)/gi, accepts: always },
  // A JSON string field that holds another secret, in any letter case and with or without "_": password, passphrase,
  // secret, client_secret, secret_key, secret_access_key (secretKey and secretAccessKey, as in an S3 or MinIO client's
  // settings), token, access_token, refresh_token and id_token (an OAuth token response), SessionToken (AWS), api_key and apikey, and auth
  // and identitytoken (a Docker config.json or DOCKER_AUTH_CONFIG). The whole string is the secret (isJsonSecret).
  // It counts whatever its shape (isQuotedSecret), so {"password": "correct-horse-battery-staple"} is redacted, and
  // {"password": "at least 12 characters"} and {"api_key": "<your key>"} are kept. For a bare token, secret or auth
  // (AMBIGUOUS_JSON_KEY) it must not be joined words (isLabelledSecret), so {"token": "next_page_cursor"} is kept.
  {
    pattern:
      /("(?:password|passphrase|secret|client_?secret|secret_?(?:access_?)?key|(?:access_?|refresh_?|id_?|session_?)?token|api_?key|auth|identitytoken)"\s*:\s*")((?:[^"\\]|\\.)+)/gi,
    accepts: isJsonSecret,
  },
  // A whole quoted string that a secret name sets, closed by the same quote on the same line (isQuotedSecretLiteral):
  // SECRET_KEY = 'django-insecure-...' in Django settings, export DB_PASSWORD="...", password: '...' and
  // {'token': '...'}. The name must start the text or follow a space, ";", ",", "(", "{", a quote or a backtick.
  quotedLiteralRule("'"),
  quotedLiteralRule('"'),
  // The text of an XML element that holds a secret (XML_SECRET_ELEMENTS), up to the closing tag of the same element:
  // <password>...</password> in Maven's settings.xml (isXmlSecret). The spaces and line breaks around the text are
  // kept, and the rest of it is the secret. The text of a password element counts whatever its shape, so
  // <password>${env.MVN_PASSWORD}</password> is kept and <password>hunter2hunter2</password> is not.
  {
    pattern: new RegExp(`(<(?:[\\w-]+:)?(?:${XML_SECRET_ELEMENTS})(?:\\s[^<>]*)?>\\s*)([^<\\s](?:[^<]*[^<\\s])?)(?=\\s*</)`, "gi"),
    accepts: isXmlSecret,
  },
  // A URL with a password: scheme://user:password@host. The password stops at the "@" that starts the host (an "@"
  // inside a password must be percent-encoded). The lookbehind makes the match start where the scheme starts.
  { pattern: URL_WITH_PASSWORD, accepts: always },
  // A URL with a token as its user name and no password: https://ghp_xxx@github.com/o/r.git, a common git remote in
  // CI. The user name must be 20 or more letters, digits or "_.~%-", with at least one digit, so an ordinary login
  // (git@host, deploy-user@host) is kept.
  { pattern: /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)((?=[\w.~%-]*\d)[\w.~%-]{20,})(?=@)/gi, accepts: always },
  // A query or form parameter that holds a secret: ?password=..., &token=..., access_token=..., api_key=..., and sig=
  // (the signature of an Azure shared access signature). The name must start the text or follow "?", "&", ";", ",",
  // a space, a quote or "(". Names match in lower case only, as query strings and form bodies write them, so the
  // PWD=/home/... line that `env` prints is kept. The value may be in quotes, "\"-escaped as in a JSON string, as a
  // Kafka JAAS line (sasl.jaas.config) and a keyword argument in code write it: password="...", connect(password='...').
  // It must then be the whole quoted string, and it must be a credential literal (isParameterCredential), so
  // ?token=YOUR_TOKEN, make(token=make_token3(user)) and "&token=" + token are kept.
  {
    pattern: new RegExp(
      `((?:^|[?&;,\\s'"(])(?:password|passwd|passphrase|pwd|secret|client_secret|sig|api_?key|(?:access_|refresh_|auth_|private_|id_)?token)=(?:\\\\?['"])?)(${PARAMETER_CHARS})`,
      "g",
    ),
    accepts: isParameterCredential,
  },
  // An HTTP Authorization or Proxy-Authorization header, written "name: value" (HTTP), "name=value" (a header list
  // such as OTEL_EXPORTER_OTLP_HEADERS, where a space may be written %20) or as a quoted key and value (JSON). The
  // scheme (Bearer, Basic, token, Bot, Digest, Api-Token, ApiKey, sso-key) is kept. The credential must be a
  // credential literal (isCredentialLiteral), so "Authorization: Bearer $TOKEN", "Authorization: required" and
  // `authorization = make_header2(token)` are kept.
  {
    pattern: new RegExp(
      `((?<![a-z0-9])(?:proxy-)?authorization['"]?\\s*[:=]\\s*['"]?(?:(?:bearer|basic|token|bot|digest|api-token|apikey|sso-key)(?:\\s+|%20))?)(${CREDENTIAL_CHARS})`,
      "gi",
    ),
    accepts: isCredentialLiteral,
  },
  // A header that carries a credential (CREDENTIAL_HEADER_NAMES), in any letter case, written as the Authorization
  // header is. The name must start the text or follow a space, ",", ";", "?", "&", "=" (as in the NAME=value lines
  // that `env` prints), a quote, "{" or "(". The value must be a credential literal (isCredentialLiteral).
  {
    pattern: new RegExp(`((?:^|[\\s,;?&='"{(])(?:${CREDENTIAL_HEADER_NAMES.source})['"]?\\s*[:=]\\s*['"]?)(${CREDENTIAL_CHARS})`, "gi"),
    accepts: isCredentialLiteral,
  },
  // A bare Bearer credential, such as a variable set to "Bearer eyJ...": 16 or more token characters with a digit,
  // "+", "/" or "=", so "Bearer of bad news" is kept. Words joined by "/" or "+" and a PLACEHOLDER are kept
  // (isBearerCredential).
  { pattern: /((?<![a-z0-9])bearer(?:\s+|%20))((?=[\w.~+/-]*[\d+/=])[\w.~+/-]{16,}=*)/gi, accepts: isBearerCredential },
  // A bare Basic credential: 12 or more base64 characters, not written as words, that decode to "user:password" or
  // have the length of base64 and a digit, "+", "/" or "=" (isBasicCredential). So "Basic information" and "Basic
  // Input/Output System" are kept.
  { pattern: /((?<![a-z0-9])basic(?:\s+|%20))([a-z0-9+/]{12,}={0,2})/gi, accepts: isBasicCredential },
  // A connection string part that holds a secret (CONNECTION_SECRET_KEYS), next to a ";":
  // "Server=db;User ID=sa;Password=...;", "...;AccountKey=...;EndpointSuffix=...". Only the value is redacted.
  {
    pattern: new RegExp(`((?:^|;[ \\t]*|[\\s'"])(?:${CONNECTION_SECRET_KEYS})[ \\t]*=[ \\t]*)(${CREDENTIAL_CHARS})`, "gi"),
    accepts: isConnectionStringSecret,
  },
  // A KEY=value command line option that sets a secret (setsSecretOption): kubectl's --from-literal=password=...,
  // Helm's --set auth.password=... and --set-string, and docker build --build-arg NPM_TOKEN=.... Only the value is
  // redacted.
  {
    pattern: new RegExp(`((?:^|\\s)--(?:from-literal|set-string|set|build-arg)[= ]['"]?[\\w.-]+=)(${CREDENTIAL_CHARS})`, "g"),
    accepts: setsSecretOption,
  },
  // A password given on the command line of a tool that takes one, after the tool's name (COMMAND_ARGS): curl's -u,
  // -U, --user and --proxy-user user:password (only the password is redacted), the MySQL and MariaDB tools' -p<password>
  // and --password=<password> (MYSQL_COMMANDS; "-p password" with a space asks for the password, and -P is the port),
  // docker, podman, buildah and skopeo login's -p and --password, redis-cli's -a and --pass, and sshpass -p. The password must be a credential
  // literal (isCredentialLiteral), so `curl -u "$USER:$PASS"` and `mysql -p` are kept. The -p of other tools (mkdir -p,
  // cp -p, docker run -p 8080:80, ssh -p 2222) is never read, since each rule starts at its own command's name.
  {
    pattern: new RegExp(
      `((?<![\\w.-])curl${COMMAND_ARGS}[ \\t]+(?:-[uU][ \\t]*|--(?:proxy-)?user(?:[ \\t]+|=))['"]?[^\\s:'"]+:)(${CREDENTIAL_CHARS})`,
      "g",
    ),
    accepts: isCredentialLiteral,
  },
  {
    pattern: new RegExp(`((?<![\\w.-])(?:${MYSQL_COMMANDS})${COMMAND_ARGS}[ \\t]+(?:-p|--password=)['"]?)(${CREDENTIAL_CHARS})`, "g"),
    accepts: isCredentialLiteral,
  },
  {
    pattern: new RegExp(
      `((?<![\\w.-])(?:docker|podman|buildah|skopeo)[ \\t]+login${COMMAND_ARGS}[ \\t]+(?:-p[ \\t]*|--password(?:[ \\t]+|=))['"]?)(${CREDENTIAL_CHARS})`,
      "g",
    ),
    accepts: isCredentialLiteral,
  },
  {
    pattern: new RegExp(`((?<![\\w.-])(?:redis|valkey)-cli${COMMAND_ARGS}[ \\t]+(?:-a[ \\t]*|--pass(?:[ \\t]+|=))['"]?)(${CREDENTIAL_CHARS})`, "g"),
    accepts: isCredentialLiteral,
  },
  // echo <password> | docker login --password-stdin.
  {
    pattern: new RegExp(`((?<![\\w.-])(?:echo|printf)(?:[ \\t]+-\\w{1,3}){0,3}(?:[ \\t]+['"]?%s(?:\\\\n)?['"]?)?[ \\t]+['"]?)(${CREDENTIAL_CHARS})(?=['"]?[ \\t]{0,20}\\|[^\\n|;]{0,300}--password-stdin)`, "g"),
    accepts: isCredentialLiteral,
  },
  {
    pattern: new RegExp(`((?<![\\w.-])sshpass${SSHPASS_OPTIONS}[ \\t]+-p[ \\t]*['"]?)(${CREDENTIAL_CHARS})`, "g"),
    accepts: isCredentialLiteral,
  },
  // A secret given to any command as --password, --passwd, --passphrase, --token or --api-key (or --apikey), after a
  // space or "=" (az login --password ..., vault login --token=..., gpg --passphrase ...). The value must not start with "-" (the next option) and must
  // be a credential literal (isCredentialLiteral), so `--password "$PASS"` and `--token <token>` are kept.
  // --password-stdin and --token-file are other options, so they never match.
  {
    pattern: new RegExp(`((?:^|[\\s'"])--(?:password|passwd|passphrase|token|api-?key)(?:[ \\t]+|=)['"]?)((?!-)${CREDENTIAL_CHARS})`, "g"),
    accepts: isCredentialLiteral,
  },
  // A Java system property or Gradle project property that holds a secret, as JAVA_TOOL_OPTIONS, MAVEN_OPTS and
  // command lines set it: -Djavax.net.ssl.keyStorePassword=..., -Dgpg.passphrase=..., -Dsonar.token=...,
  // -PsigningPassword=.... The option must start the text or follow a space, a quote or "=" (JAVA_TOOL_OPTIONS=-D...
  // in `env` output), and the property must be one that holds a secret (setsSecretProperty). Only the value is
  // redacted, and it may be in quotes.
  {
    pattern: new RegExp(`((?:^|[\\s'"=])-[DP][\\w.-]+=(?:\\\\?['"])?)(${PARAMETER_CHARS})`, "g"),
    accepts: setsSecretProperty,
  },
  // An npm login in an .npmrc line: _authToken, _auth (base64 of "user:password") or _password (base64), at the start
  // of the line or after the registry's ":" (//registry.npmjs.org/:_authToken=...). The value must be a credential
  // literal (isCredentialLiteral), so _authToken=${NPM_TOKEN} is kept.
  {
    pattern: new RegExp(`((?:^|[\\s:'"])_(?:authToken|auth|password)[ \\t]*=[ \\t]*['"]?)(${CREDENTIAL_CHARS})`, "g"),
    accepts: isCredentialLiteral,
  },
  // A password in SQL, in single quotes, in any letter case: PASSWORD '...' (CREATE or ALTER USER ... WITH PASSWORD
  // '...' in PostgreSQL) and IDENTIFIED BY '...' (MySQL, Oracle). Only the text between the quotes is redacted, and it
  // must look like a credential (looksLikeCredential).
  { pattern: /((?<![\w$-])(?:password|identified[ \t]+by)[ \t]+')([^'\s]+)(?=')/gi, accepts: looksLikeCredential },
  // A netrc password: "password" after "machine <host>" or "login <name>", on the same line or the lines before it in
  // the same block, with up to three login, account or port fields between (NETRC_FIELDS). Netrc words are in small
  // letters. The value must be a credential literal (isCredentialLiteral), so prose such as "the login page password
  // reset" is kept.
  {
    pattern: new RegExp(`((?:^|\\s)(?:machine|login)[ \\t]+\\S+${NETRC_FIELDS}\\s+password[ \\t]+)(${CREDENTIAL_CHARS})`, "g"),
    accepts: isCredentialLiteral,
  },
  // A token in a known format (TOKEN_SHAPES). It must start a run of letters, digits, "_" and "-". The whole token
  // is the secret, unless it is a PLACEHOLDER such as a GitHub prefix followed by x's.
  { pattern: new RegExp(`(?<![\\w-])()(${TOKEN_SHAPES.map((shape) => shape.source).join("|")})`, "g"), accepts: notPlaceholder },
  // A PEM private key ("-----BEGIN RSA PRIVATE KEY-----" and the like) or an OpenPGP private key block ("-----BEGIN
  // PGP PRIVATE KEY BLOCK-----"): a BEGIN line, a body of base64 lines with optional headers, and the END line of the
  // same kind (isPrivateKeyBlock). The secret is the body. A BEGIN line that code or docs mention, with no body or no
  // END line after it, is kept, and so is the text after it.
  {
    pattern: new RegExp(`(-----BEGIN ${KEY_KIND}-----)((?:[^-]|-(?!----))+)(?=-----END ${KEY_KIND}-----)`, "gi"),
    accepts: isPrivateKeyBlock,
  },
  // A private key cut short, as `head -5 id_rsa` prints it: a BEGIN line, optional header lines, a line break and an
  // optional blank line, then whole lines of base64, the first of 40 or more characters, with no END line after them
  // (isKeyWithoutEnd). The secret is the base64 lines.
  {
    pattern: new RegExp(
      `(-----BEGIN ${KEY_KIND}-----(?:${KEY_BREAK}[A-Za-z][A-Za-z0-9-]*:[^\\r\\n\\\\]*)*${KEY_BREAK}(?:${KEY_BREAK})?)` +
        `([A-Za-z0-9+/=]{40,}${LINE_ENDS}(?:${KEY_BREAK}[A-Za-z0-9+/=]+${LINE_ENDS})*)`,
      "gi",
    ),
    accepts: isKeyWithoutEnd,
  },
  // A variable set in a shell, a .env file, a Docker Compose file or `env` output: NAME=value or NAME: value, with
  // NAME in capital letters (export API_KEY=..., PGPASSWORD=... psql, POSTGRES_PASSWORD: ...). The name must start
  // the text or follow a space, ";", a quote, a backtick or "(", and its whole value must be a secret
  // (redactsWholeValue), so TOKEN_URL=https://... is kept. The value must be a credential literal
  // (isCredentialLiteral), so API_KEY=$API_KEY, DB_PASSWORD=postgres and API_KEY = settings.API_KEY_V2 are kept.
  {
    pattern: new RegExp(`((?:^|[\\s;'"\`(])[A-Z][A-Z0-9_]*\\s*[=:]\\s*['"]?)(${CREDENTIAL_CHARS})`, "g"),
    accepts: assignsCredential,
  },
  // A config file line whose key holds a secret (CONFIG_SECRET_KEYS, or a key that ends in a password word as
  // PASSWORD_KEY says: db_password, dbPassword, admin_pwd), in any letter case: the key starts the line, after spaces
  // and an optional "- ", then ":" or "=". The value must be a credential literal (isCredentialLiteral), so
  // `password = hashlib.sha256(raw.encode())` and `token = uuid.uuid4().hex` are kept.
  {
    pattern: new RegExp(
      `(^[ \\t]*(?:-[ \\t]+)?(?:${CONFIG_SECRET_KEYS}|\\w*?(?:password|passwd|passphrase)|(?:\\w*_)?pwd)[ \\t]*[:=][ \\t]*['"]?)(${CREDENTIAL_CHARS})`,
      "gim",
    ),
    accepts: isCredentialLiteral,
  },
  // NAME=value with no spaces round the "=", as a shell or a person writes it. Code seldom does, so words such as "and"
  // after it do not make it code: "DB_PASSWORD=hunter2horse and the token is in the vault".
  {
    pattern: new RegExp(`((?:^|[\\s;,'"\`(])[A-Z][A-Z0-9_]*=['"]?)(${CREDENTIAL_CHARS})`, "g"),
    accepts: (secret, before, after) => redactsWholeValue(before.replace(/^[^A-Z]+|=['"]?$/g, ""), secret) && looksLikeCredential(secret) && !looksLikeCodePath(secret) && !/^[([]/.test(after),
  },
  // "The password is hunter2horse." in prose.
  {
    pattern: /(\b(?:password|passwd|passphrase|pwd)\s*(?:\bis\b|\bwas\b)\s*['"`]?)([^\s'"`,;&#<>()[\]{}]*[^\s'"`,;&#<>()[\]{}.!?:])/gi,
    accepts: isCredentialLiteral,
  },
  // A Slack or Discord webhook URL, whose path is the secret.
  {
    pattern: /(https?:\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)\/|(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/))([^\s"'<>]+)/gi,
    accepts: always,
  },
];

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

/** A match of a value rule that the rule accepts: where it starts and ends, the context it keeps and the secret. */
interface SecretMatch {
  start: number;
  end: number;
  before: string;
  secret: string;
}

/** The matches of one value rule in `text` that the rule accepts, in order. */
function* secretMatches(text: string, rule: ValueRule): Generator<SecretMatch> {
  for (const match of text.matchAll(rule.pattern)) {
    const before = match[1] as string;
    const secret = match[2] as string;
    const end = match.index + match[0].length;
    if (rule.accepts(secret, before, text.slice(end, end + AFTER_LENGTH))) yield { start: match.index, end, before, secret };
  }
}

/** The secrets one value rule finds in `text`: group 2 of each match that the rule accepts. */
function* secretsFound(text: string, rule: ValueRule): Generator<string> {
  for (const match of secretMatches(text, rule)) yield match.secret;
}

/** `text` with the secret of each match the rule accepts replaced by REDACTED, and the context before it kept. */
function redactMatches(text: string, rule: ValueRule): string {
  let out = "";
  let last = 0;
  for (const { start, end, before } of secretMatches(text, rule)) {
    out += text.slice(last, start) + before + REDACTED;
    last = end;
  }
  return out + text.slice(last);
}

/**
 * True when a value holds a secret whatever its name: a URL with a password or a token as its user name, a secret
 * query or form parameter, an Authorization or other credential header, a bare Bearer or Basic credential, a secret
 * connection string part or command line option, a password given to curl, a MySQL tool, a registry login or
 * sshpass, a --password, --passphrase, --token or --api-key option, an .npmrc login, a SQL or netrc password, a token in a known
 * format, a private key, a secret JSON field or XML element, a quoted string that a secret name sets, a secret
 * assignment or config line, or a webhook URL.
 * Placeholders and code are not secrets (see looksLikeCredential).
 */
export function hasSecretValue(value: string): boolean {
  return SECRET_VALUE_RULES.some((rule) => secretsFound(value, rule).next().done === false);
}

/** The secret parts the value rules find in `text`, raw and percent-decoded. */
function secretParts(text: string): string[] {
  const parts = SECRET_VALUE_RULES.flatMap((rule) => [...secretsFound(text, rule)]);
  return parts.flatMap((part) => [part, decodePercent(part)]);
}

/**
 * True when a variable's name matches the secret name rules: it is hidden from the agent, and its whole value is
 * redacted unless the name says the value is a setting or public (isSecretNamedSetting).
 */
export function isSecretName(name: string): boolean {
  const rest = withoutHarmlessWords(name);
  return SECRET_NAME_RULES.some((rule) => rule.test(rest));
}

/**
 * Last words that say a variable holds a setting about a secret, not the secret: where it is (TOKEN_URL,
 * COOKIE_DOMAIN, PRIVATE_KEY_PATH, DB_SECRET_ARN), what it is called (CSRF_COOKIE_NAME, SIGNING_KEY_ID), who it
 * belongs to (SERVICE_ACCOUNT_EMAIL) or how it behaves (PASSWORD_MIN_LENGTH, MAX_COOKIE_AGE, TOKEN_TYPE,
 * KEY_FORMAT, KEYSTORE_ALIAS). DIRECTORY is DIR written out: systemd gives a service the folder of its credentials
 * in CREDENTIALS_DIRECTORY, a path that holds no secret itself.
 */
const SETTING_WORDS =
  /_(URL|URI|ENDPOINT|HOST|DOMAIN|PATH|FILE|DIR|DIRECTORY|ID|ARN|NAME|ALIAS|EMAIL|LENGTH|LEN|SIZE|TTL|AGE|EXPIRY|TIMEOUT|COUNT|MIN|MAX|ENABLED|MODE|TYPE|FORMAT|ALGORITHM|HEADER|PREFIX|REGION|VERSION)$/;
/**
 * Setting words that can hold the secret itself, after a word that says so: a Vault AppRole secret id
 * (VAULT_SECRET_ID), a secret URL or path (TOKEN_SECRET_URL, WEBHOOK_SECRET_PATH), a webhook URL, whose path is the
 * credential (SLACK_WEBHOOK_URL), and a whole Cookie or Authorization header (COOKIE_HEADER). These are redacted
 * whole, like any other secret name.
 */
const SECRET_SETTING_WORDS = /(^|_)((SECRET|WEBHOOK)_(URL|URI|ENDPOINT|PATH|ID)|(COOKIE|AUTHORIZATION)_HEADER)$/;
/**
 * Public halves of key pairs and other public material: a public key (PUBLIC_KEY, JWT_PUBLIC_KEY), a publishable
 * key that is meant for web pages (STRIPE_PUBLISHABLE_KEY), a certificate, a certificate authority and a key
 * fingerprint (SIGNING_KEY_CERT, TOKEN_CA, SSH_KEY_FINGERPRINT).
 */
const PUBLIC_MATERIAL = /(^|_)(PUBLIC_?KEY|PUBLISHABLE_?KEY|CERT|CERTIFICATE|CA|FINGERPRINT)$/;

/**
 * True when a name matches the secret name rules, but its last word says that its value is a setting (SETTING_WORDS,
 * except SECRET_SETTING_WORDS) or public material (PUBLIC_MATERIAL). Such a variable is hidden from the agent, as
 * hiding a setting costs little, but its whole value is not redacted, so a URL, domain or number in it is not
 * rewritten wherever it appears. A secret the value rules find in it (the password of a URL) is still redacted.
 */
export function isSecretNamedSetting(name: string): boolean {
  if (!isSecretName(name)) return false;
  const upper = name.toUpperCase();
  return (SETTING_WORDS.test(upper) && !SECRET_SETTING_WORDS.test(upper)) || PUBLIC_MATERIAL.test(upper);
}

/**
 * Variables that hold the path of a credential file, or on some CI systems the file itself: the Google Cloud client
 * libraries' GOOGLE_APPLICATION_CREDENTIALS, Terraform's GOOGLE_CREDENTIALS, GOOGLE_CLOUD_KEYFILE_JSON and
 * GCLOUD_KEYFILE_JSON, the gcloud CLI's CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE, and electron-builder's CSC_LINK and
 * WIN_CSC_LINK (a .p12 or .pfx file). They stay hidden from the agent, since the file they point at holds a key.
 */
const CREDENTIAL_FILE_NAMES: ReadonlySet<string> = new Set([
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CREDENTIALS",
  "GOOGLE_CLOUD_KEYFILE_JSON",
  "GCLOUD_KEYFILE_JSON",
  "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
  "CSC_LINK",
  "WIN_CSC_LINK",
]);
/**
 * Secret names that end in CONFIG or CONF: a config that holds a login, given as its text or as the path of its file
 * (KAFKA_SASL_JAAS_CONFIG, DOCKER_AUTH_CONFIG, KUBE_CONFIG).
 */
const CONFIG_NAME = /_CONF(IG)?$/i;

/**
 * True when a CREDENTIAL_FILE_NAMES, NETRC_NAME or CONFIG_NAME variable holds a file path rather than the credential:
 * one line with no "{", that ends in .json or is a path (looksLikePath). Such a value is a setting, so it is not
 * redacted wherever it appears. JSON, base64, netrc text, a JAAS login and anything else in it is redacted whole.
 */
function holdsCredentialFilePath(name: string, value: string): boolean {
  const path = value.trim();
  const holdsFile = CREDENTIAL_FILE_NAMES.has(name.toUpperCase()) || NETRC_NAME.test(name) || CONFIG_NAME.test(name);
  return holdsFile && !/[\n{]/.test(path) && (/\.json$/i.test(path) || looksLikePath(path));
}

/** Names that hold the fingerprints of public OpenPGP keys in many Dockerfiles: GPG_KEY (python), GPG_KEYS (php). */
const KEY_FINGERPRINT_NAMES = /(^|_)GPG_KEYS?$/i;
/** One or more 40-character hex fingerprints, separated by spaces or commas. */
const FINGERPRINTS = /^[0-9A-Fa-f]{40}(?:[\s,]+[0-9A-Fa-f]{40})*$/;

/**
 * True when GPG_KEY or GPG_KEYS holds only key fingerprints, which are public: the official python images set
 * GPG_KEY to the fingerprint of the key that signs the release. Such a value is a setting, so it is not redacted.
 */
function holdsKeyFingerprints(name: string, value: string): boolean {
  return KEY_FINGERPRINT_NAMES.test(name) && FINGERPRINTS.test(value.trim());
}

/** The most letters a plain word has (isPlainWord). Few words are longer; a longer run of letters is more likely a passphrase. */
const MAX_WORD_LENGTH = 20;
/** Letters only, with nothing around them. */
const LETTERS_ONLY = /^[A-Za-z]+$/;

/**
 * True when a value is one plain word: MAX_WORD_LENGTH letters or fewer, and no digit or mix of small and capital
 * letters that looksLikeCredential would take for a credential. So development, production, localhost, postgres,
 * mysecretpassword, Analytics and PRODUCTION are plain words, and Dev2026, hunter2hunter2 and xKq.. are not. A secret
 * variable set to one is a test or default value, or a setting in the wrong place (SESSION_SECRET=development in test
 * CI), and redacting it would rewrite that word in ordinary text everywhere ("in development mode"). Generated
 * secrets have digits or mixed case, so they are still redacted.
 */
function isPlainWord(value: string): boolean {
  return value.length <= MAX_WORD_LENGTH && LETTERS_ONLY.test(value) && !looksLikeCredential(value);
}

/**
 * True when a variable's whole value is a secret: its name matches the secret name rules and is not a setting, and
 * (when the value is given) it is not the path in a credential file variable (holdsCredentialFilePath), a list of
 * public key fingerprints (holdsKeyFingerprints) or one plain word (isPlainWord, after the spaces around it are
 * taken off). Such a variable is still hidden from the agent.
 */
function redactsWholeValue(name: string, value?: string): boolean {
  if (!isSecretName(name) || isSecretNamedSetting(name)) return false;
  if (value === undefined) return true;
  return !(holdsCredentialFilePath(name, value) || holdsKeyFingerprints(name, value) || isPlainWord(value.trim()));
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
 * The copies of a secret that libraries write without being asked to: as text inside a JSON string (quotes, "\" and
 * control characters escaped), that JSON text with "/" written "\/" (PHP's json_encode and some older JavaScript),
 * the secret with "/" written "\/", and the secret percent-encoded (encodeURIComponent) for a URL or form, also with
 * "+" for a space. A form that is the same as the secret adds nothing, as secretValues keeps each value once.
 */
function encodedForms(secret: string): string[] {
  const inJson = JSON.stringify(secret).slice(1, -1);
  const inUrl = encodeURIComponent(secret);
  return [inJson, inJson.replaceAll("/", "\\/"), secret.replaceAll("/", "\\/"), inUrl, inUrl.replaceAll("%20", "+")];
}

/**
 * Values to redact (each at least MIN_SECRET_LENGTH characters), longest first, without duplicates: the whole value
 * of every variable with a secret name, and that value without the spaces and line breaks around it, as an agent
 * that reads a secret with a trailing newline prints it trimmed. Not when the name is a setting
 * (isSecretNamedSetting), the value is the path in a credential file variable (holdsCredentialFilePath), a list of
 * key fingerprints (holdsKeyFingerprints) or one plain word (isPlainWord: "postgres" in "Use the postgres image").
 * And the secret part of every value rule match in any variable (also percent-decoded). These are the variables
 * isHiddenFromAgent hides by name or value, less the hidden settings, key agent sockets and file commands, and less
 * the whole values of secret-named settings, none of which are secrets. Each comes with the encoded copies that
 * libraries write by accident (encodedForms: JSON-escaped, "/" as "\/", percent-encoded), where they differ.
 */
export function secretValues(env: Record<string, string | undefined>): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const found = redactsWholeValue(name, value) ? [value, value.trim(), ...secretParts(value)] : secretParts(value);
    for (const v of found.flatMap((secret) => [secret, ...encodedForms(secret)])) if (v.length >= MIN_SECRET_LENGTH) values.add(v);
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
 * whole. Then replaces each secret the value rules find, whoever wrote it: the password or token user name of a URL,
 * the value of a secret parameter, the credential of an Authorization or other credential header, a bare Bearer or
 * Basic credential, the value of a secret connection string part or command line option, a password on a command
 * line, an .npmrc login, a SQL or netrc password, a token in a known format, the body of a private key, a secret JSON
 * field or XML element, a quoted string that a secret name sets, the value of a secret assignment or config line,
 * and the path of a webhook URL. So a short secret, or one that came from somewhere other than the environment, is
 * hidden too. A placeholder or code where a credential would go ("Bearer <token>", "token=$TOKEN") is
 * kept.
 */
export function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  for (const rule of SECRET_VALUE_RULES) out = redactMatches(out, rule);
  return out;
}

/** What a sentence says about a password, as opposed to what the password is. */
const SAID_OF_A_PASSWORD =
  /^(?:a|an|the|not|no|now|never|always|too|very|only|also|still|in|on|at|from|for|to|of|with|by|as|and|or|if|it|that|this|what|where|when|how|optional|empty|blank|null|wrong|right|correct|incorrect|invalid|valid|weak|strong|short|long|safe|unsafe|field|input|reset|set|sent|kept|shown|hidden|lost|visible|plain|string|text|must|should|will|can|may|\w+(?:ed|ing|able|ible))$/i;
const TYPED_ASSIGNMENT = /(?<![\w$])([A-Za-z_]\w*)(=\s*['"]?)([^\s'"`;,&]+)/g;
/**
 * "password is X", "password is: X", "Password: X", "**Password:** X", and the same of an API key. Group 1 is what
 * comes before the value and is kept, 2 the name, 3 the separator, then a quoted value (4 the quote, 5 the text) or a
 * bare word (6). Markdown marks are taken only where one is written, so that no run of spaces can be split two ways.
 */
const TYPED_PASSWORD =
  /(\b(password|passwd|passphrase|pwd|api[ -]?key)(?:[ \t]*[*_]{1,3})?\s*(\bis\b(?:[ \t]*:)?|\bwas\b(?:[ \t]*:)?|:)(?:[ \t]*[*_]{1,2}(?![\p{L}\p{N}*_]))?\s*)(?:(['"`])([^'"`\n]+)\4|([^\s'"`,;]+))/giu;
/** A passphrase written after a colon is several words: all of them, to the end of the sentence or line. */
const TYPED_PASSPHRASE = /(\bpassphrase(?:[ \t]*[*_]{1,3})?[ \t]*:(?:[ \t]*[*_]{1,2}(?![\p{L}\p{N}*_]))?[ \t]*)([\p{L}\p{N}][^.!?;,\n]{0,200})/giu;
/** A first word that shows what follows "passphrase:" to be said of it, not the passphrase itself. */
const PROSE_AFTER_PASSPHRASE = /^(?:a|an|the|not|no|none|required|optional|empty|blank|string|text|see|ask|enter|type|leave|choose|pick|use|set|same|as|must|should|will|can|may|your|my|our|this|that|it|to|in|on|what|whatever|\w+(?:ed|ing))$/i;
/** A secret field of JSON that is itself inside a string, its quotes escaped: {\"password\":\"x\"}. */
const ESCAPED_JSON_FIELD = /(\\{1,3}"(password|passwd|passphrase|pwd|secret|client_?secret|secret_?key|(?:access_?|refresh_?|id_?|session_?)?token|api_?key)\\{1,3}"[ \t]*:[ \t]*\\{1,3}")([^"\\\n]{1,512})(?=\\{1,3}")/gi;

/**
 * redactText for what a person typed, where hiding a word too many does no harm: also the value of any secret-named
 * NAME=, and the word after "password is" or "password:", whatever they look like.
 *
 * Limit: a secret in plain words with nothing to name it ("log in with swordfish") is not found.
 */
export function redactTyped(text: string, secrets: readonly string[]): string {
  return redactText(text, secrets)
    .replace(TYPED_ASSIGNMENT, (all, name: string, equals: string, value: string) => (isSecretName(name) && !isSecretNamedSetting(name) && !value.startsWith("$") ? `${name}${equals}${REDACTED}` : all))
    .replace(ESCAPED_JSON_FIELD, (all, before: string, key: string, value: string) =>
      (AMBIGUOUS_JSON_KEY.test(key) ? isLabelledSecret(value) : isQuotedSecret(value)) ? `${before}${REDACTED}` : all,
    )
    .replace(TYPED_PASSPHRASE, (all, before: string, phrase: string) => {
      const words = phrase.trimEnd().split(/\s+/);
      return words.length < 2 || PROSE_AFTER_PASSPHRASE.test(words[0]!) ? all : `${before}${REDACTED}${phrase.slice(phrase.trimEnd().length)}`;
    })
    .replace(TYPED_PASSWORD, (all, before: string, name: string, _is: string, quote: string | undefined, quoted: string | undefined, word: string | undefined) => {
      // An API key is a run of letters and digits; a password may be any word.
      const secret = (value: string) => /[\p{L}\p{N}]/u.test(value) && (!/^api/i.test(name) || (value.length >= 8 && /\d/.test(value)));
      if (quote) return secret(quoted!) ? `${before}${quote}${REDACTED}${quote}` : all;
      // Stops, brackets and Markdown marks after the word are not part of it.
      let end = word!.length;
      while (end > 0 && ".!?:)*".includes(word![end - 1]!)) end--;
      const bare = word!.slice(0, end);
      return !secret(bare) || SAID_OF_A_PASSWORD.test(bare) ? all : `${before}${REDACTED}${word!.slice(end)}`;
    });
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

/**
 * A run as markscheme writes it (results.json, summaries, reports): every string redacted with redactDeep, except the
 * names that come from the suite file and the runner, not the agent. These are the suite name, case ids, check ids
 * and kinds, and the trace paths the suite gives (its `traces:` paths) or the runner makes (the per-attempt trace
 * folder, named after the case id). Redacting them would gain nothing and would break them: with DB_PASSWORD set to
 * "analytics42", a suite named "analytics42-helper" would be stored as "***-helper", which no longer matches its
 * suite file, so rejudge would refuse the run. Outputs, inputs, messages, details and every other string are redacted.
 * So are the names of the files the agent wrote in its per-attempt trace folder (redactTracePath), since the agent
 * chose them. If that changes a name, rejudge cannot find the file, and the attempt's trajectory checks become errors.
 */
export function redactRun(run: RunResult, secrets: readonly string[]): RunResult {
  const redacted = redactDeep(run, secrets);
  return { ...redacted, suite: run.suite, cases: redacted.cases.map((c, i) => withCaseNames(c, run.cases[i] as CaseResult, secrets)) };
}

/**
 * The per-attempt trace folder the runner makes for the agent (prepareTraceDir in src/runner.ts), as a stored path
 * has it: "traces", the case folder (a slug of the case id, "-" and 12 hex characters, traceDirName), then the attempt
 * number, joined by "/" or "\". Everything after it in a stored path was named by the agent.
 */
const AGENT_TRACE_FOLDER = /(?:^|[\\/])traces[\\/][^\\/]*-[0-9a-f]{12}[\\/]\d+[\\/]/;

/**
 * A stored trace path with the part the agent named redacted: what follows the first per-attempt trace folder in
 * it (AGENT_TRACE_FOLDER). The folders before it come from the suite or the runner and are kept. A path that is not
 * in such a folder came from the suite's `traces:` and is kept whole.
 */
export function redactTracePath(stored: string, secrets: readonly string[]): string {
  const folder = AGENT_TRACE_FOLDER.exec(stored);
  if (folder === null) return stored;
  const end = folder.index + folder[0].length;
  return stored.slice(0, end) + redactText(stored.slice(end), secrets);
}

/**
 * A redacted case with the case id, check ids and check kinds of the case it was redacted from, and its trace paths
 * with only the part the agent named redacted (redactTracePath).
 */
function withCaseNames(redacted: CaseResult, raw: CaseResult, secrets: readonly string[]): CaseResult {
  const tracePaths = (paths: readonly string[]) => paths.map((path) => redactTracePath(path, secrets));
  const out: CaseResult = {
    ...redacted,
    caseId: raw.caseId,
    checks: redacted.checks.map((check, j) => {
      const original = raw.checks[j] as CheckResult;
      return { ...check, id: original.id, kind: original.kind };
    }),
  };
  if (raw.traceFiles !== undefined) out.traceFiles = tracePaths(raw.traceFiles);
  if (redacted.attempts !== undefined && raw.attempts !== undefined) {
    const attempts = raw.attempts;
    out.attempts = redacted.attempts.map((a, k) => {
      const traceFiles = (attempts[k] as AttemptResult).traceFiles;
      return traceFiles === undefined ? a : { ...a, traceFiles: tracePaths(traceFiles) };
    });
  }
  return out;
}
