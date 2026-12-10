// One rule set decides both what the agent does not see and what is redacted: a name is hidden exactly when its
// value is redacted. The exceptions are settings, key agent sockets and file commands, which are hidden but hold no
// secret. Values that look like a URL with a password, a private key or a webhook URL count whatever their name.
import { describe, expect, it } from "vitest";
import { agentEnvironment, hasSecretValue, isHiddenFromAgent, isSecretName, REDACTED, redactText, secretValues } from "../src/secrets.ts";

const VALUE = "value-long-enough-to-redact";

/** Hidden from the agent and redacted. The first 17 are the names the review found leaking or disagreeing. */
const SECRET = [
  "DB_PASS", "SMTP_PASS", "REDIS_PASS", "MAIL_PASS", "FTP_PASS", "ADMIN_PASS", "DB_PW", "LDAP_BIND_PW", "SLACK_WEBHOOK_URL",
  "DISCORD_WEBHOOK", "WEBHOOK_URL", "STRIPE_SK", "GCP_SA_JSON", "GOOGLE_CLOUD_KEYFILE_JSON", "CONNECTION_STRING",
  "HONEYCOMB_WRITEKEY", "AZURE_STORAGE_CONNECTION_STRING",
  "db_pass", "stripe_sk", "Ldap_Bind_Pw", "DB_PASS_2", "RABBITMQ_DEFAULT_PASS", "TF_VAR_db_pass", "DOCKER_PASS", "SMTP_PW",
  "MAILGUN_PW", "SEGMENT_WRITE_KEY", "RUDDERSTACK_WRITE_KEY", "JWT_SIGNING_KEY", "DATA_ENCRYPTION_KEY",
  "ENCRYPTION_KEY_B64", "GOOGLE_SERVICE_ACCOUNT", "SERVICE_ACCOUNT_JSON", "FIREBASE_SERVICEACCOUNT", "SA_JSON",
  "MSSQL_CONN_STR", "DB_CONNSTR", "SQL_CONNECTIONSTRING", "TEAMS_WEBHOOK", "WEBHOOK_SECRET_PATH", "MINIO_ACCESS_KEY",
  "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AZURE_CLIENT_SECRET", "SENTRY_DSN", "DATABASE_DSN",
  "GH_PAT", "GITHUB_PAT", "PAT", "NPM_AUTH", "REGISTRY_AUTH", "HTTP_AUTH", "AUTH", "NPM_TOKEN",
  "NPM_CONFIG__AUTHTOKEN", "npm_config__authToken", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN", "GH_TOKEN",
  "ACTIONS_RUNTIME_TOKEN", "MARKSCHEME_JUDGE_API_KEY", "PGPASSWORD", "MYSQL_PWD",
  "CI_JOB_JWT", "APIKEY", "MY_APIKEY", "KEY", "KEY_1", "SSH_KEY", "PRIVATE_KEY_PEM", "SSH_PRIVATEKEY", "DB_PASSPHRASE",
  "SESSION_COOKIE", "GOOGLE_APPLICATION_CREDENTIALS", "DOCKER_CREDENTIALS", "CLIENT_SECRETS", "MY_SECRET_VALUE", "TOKEN",
  "AUTH_TOKEN", "PASSWORD", "DB_PASSWORD_1", "MYPASSWD", "DSN", "STRIPE_API_KEY", "GOOGLE_API_KEY_2", "HF_TOKEN",
  "HUGGING_FACE_HUB_TOKEN", "VAULT_TOKEN", "CODECOV_TOKEN", "TWILIO_AUTH_TOKEN", "SLACK_BOT_TOKEN", "CLOUDFLARE_API_TOKEN",
  "HEROKU_API_KEY", "DD_API_KEY", "NEW_RELIC_LICENSE_KEY", "SUPABASE_SERVICE_ROLE_KEY", "JWT_SECRET", "SECRET_KEY_BASE",
  "NEXTAUTH_SECRET", "POSTGRES_PASSWORD", "MONGO_INITDB_ROOT_PASSWORD", "GITHUBTOKEN", "MAPBOX_ACCESSTOKEN",
  "TOKENIZER_TOKEN", "API_KEY_PROD", "STRIPE_KEY_LIVE", "OPENAI_API_KEY_OLD", "KEY_B64", "SSH_KEYS",
  "DEPLOY_KEYS_2", "MASTERKEY", "APPKEY", "LICENSEKEY",
];

/** Neither hidden nor redacted. */
const VISIBLE = [
  "PATH", "HOME", "SHELL", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "NODE_OPTIONS", "NODE_ENV", "NODE_PATH", "CI",
  "GITHUB_ACTIONS", "GITHUB_SHA", "GITHUB_REF", "GITHUB_REPOSITORY", "GITHUB_WORKSPACE", "GITHUB_RUN_ID", "RUNNER_OS",
  "RUNNER_TEMP", "TERM", "EDITOR", "PAGER", "USER", "LOGNAME", "HOSTNAME", "TZ", "TMPDIR", "PWD", "OLDPWD", "SHLVL",
  "KEYBOARD", "KEYBOARD_LAYOUT", "MONKEY", "TOKENIZER_PATH", "TOKENIZERS_PARALLELISM", "HF_TOKENIZER_PATH",
  "API_KEY_FILE_DIR", "PASSENGER_APP_ENV", "COMPASS_HOME", "BYPASS_CACHE", "PASS", "BYPASS", "COMPASS", "PASSES",
  "PATTERN", "AUTHOR", "GIT_AUTHOR_NAME", "OAUTH_CALLBACK_PORT", "PATH_EXTRA", "DATABASE_URL", "REDIS_URL",
  "MARKSCHEME_INPUT", "MARKSCHEME_CASE_ID", "MARKSCHEME_TRACES_DIR", "SSH_CONNECTION", "SSH_KEY_PATH", "GPG_KEY_ID",
  "DISK", "TASK", "MY_TASK", "NET_MASK", "JAVA_HOME", "GOPATH", "PYTHONPATH", "VIRTUAL_ENV", "XDG_CONFIG_HOME", "DISPLAY",
  "NO_COLOR", "LOG_LEVEL", "PORT", "HTTPS_PROXY", "NO_PROXY", "NPM_CONFIG_REGISTRY", "DOCKER_HOST", "CONNECTION_TIMEOUT",
  "CONNECT_TIMEOUT", "ACCESS_LOG", "SERVICE_NAME", "WRITE_MODE", "VISA_JSON", "PUBLIC_KEY_PATH", "JWTISH_NOTE",
  "KEY_VAULT_NAME", "KMS_KEY_ARN", "GPG_KEY_SERVER", "TLS_KEY_FILE", "KEYRING_PATH",
];

/** Hidden from the agent, but their values are settings or paths, not secrets, so they are not redacted. */
const HIDDEN_NOT_REDACTED = [
  "SSH_AUTH_SOCK", "GPG_AGENT_INFO", "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_PROFILE", "AZURE_TENANT_ID", "AZURE_CLIENT_ID",
  "ACTIONS_CACHE_URL", "ACTIONS_RESULTS_URL", "MARKSCHEME_JUDGE", "MARKSCHEME_JUDGE_MODEL", "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GITHUB_ENV", "GITHUB_PATH", "GITHUB_OUTPUT", "GITHUB_STATE", "GITHUB_STEP_SUMMARY",
];

/**
 * Hidden from the agent because the name looks like a secret, but the last word says the value is a setting or
 * public, so the whole value is not redacted (round 7). An AWS key id is still redacted by its AKIA shape.
 */
const SECRET_NAMED_SETTINGS = ["SIGNING_KEY_ID", "AWS_ACCESS_KEY_ID", "ACTIONS_ID_TOKEN_REQUEST_URL", "SECRETARY_NAME"];

const redacted = (name: string) => secretValues({ [name]: VALUE }).includes(VALUE);

describe("one rule set for hiding and redacting names", () => {
  it("covers at least 150 names, each in one list only", () => {
    const all = [...SECRET, ...VISIBLE, ...HIDDEN_NOT_REDACTED, ...SECRET_NAMED_SETTINGS];
    expect(all.length).toBeGreaterThanOrEqual(150);
    expect(new Set(all).size).toBe(all.length);
  });

  it.each(SECRET)("hides %s and redacts its value", (name) => {
    expect(isSecretName(name)).toBe(true);
    expect(isHiddenFromAgent(name, VALUE)).toBe(true);
    expect(agentEnvironment({ [name]: VALUE })).toEqual({});
    expect(redacted(name)).toBe(true);
    expect(redactText(`x ${VALUE} y`, secretValues({ [name]: VALUE }))).toBe(`x ${REDACTED} y`);
  });

  it.each(VISIBLE)("shows %s and does not redact its value", (name) => {
    expect(isSecretName(name)).toBe(false);
    expect(isHiddenFromAgent(name, VALUE)).toBe(false);
    expect(agentEnvironment({ [name]: VALUE })).toEqual({ [name]: VALUE });
    expect(redacted(name)).toBe(false);
  });

  it.each(HIDDEN_NOT_REDACTED)("hides %s but does not redact its value", (name) => {
    expect(isSecretName(name)).toBe(false);
    expect(isHiddenFromAgent(name, VALUE)).toBe(true);
    expect(agentEnvironment({ [name]: VALUE })).toEqual({});
    expect(redacted(name)).toBe(false);
  });

  it.each(SECRET_NAMED_SETTINGS)("hides %s but does not redact its whole value, as its name says it is a setting", (name) => {
    expect(isSecretName(name)).toBe(true);
    expect(isHiddenFromAgent(name, VALUE)).toBe(true);
    expect(agentEnvironment({ [name]: VALUE })).toEqual({});
    expect(redacted(name)).toBe(false);
  });

  it("hides a name exactly when it redacts its value, outside the listed exceptions", () => {
    for (const name of [...SECRET, ...VISIBLE]) expect(isHiddenFromAgent(name, VALUE), name).toBe(redacted(name));
  });

  it("still lets a secret name through run.env_passthrough, and still redacts its value", () => {
    expect(agentEnvironment({ DB_PASS: VALUE, STRIPE_SK: "x" }, ["DB_PASS"])).toEqual({ DB_PASS: VALUE });
    expect(secretValues({ DB_PASS: VALUE })).toEqual([VALUE]);
  });
});

const PEM = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xfn\n-----END RSA PRIVATE KEY-----\n";
const PEM_BODY = "\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xfn\n";
const SA_JSON = JSON.stringify({ type: "service_account", project_id: "demo", private_key: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----\n" });
const SLACK = "https://hooks.slack.com/services/T0001/B0002/XXXXXXXXXXXXXXXX";
const DISCORD = "https://discord.com/api/webhooks/123456789/abcdefABCDEF-token";

describe("values that hold a secret whatever their name", () => {
  it.each([
    ["a PEM private key", PEM],
    ["an OpenSSH private key", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE\n-----END OPENSSH PRIVATE KEY-----"],
    ["a JSON service account file", SA_JSON],
    ["a JSON private_key field without a PEM header", '{"private_key": "c2VjcmV0LWtleS1ieXRlcw=="}'],
    ["a Slack webhook", SLACK],
    ["a Slack workflow webhook", "https://hooks.slack.com/workflows/T1/A2/3/abcdef0123"],
    ["a Discord webhook", DISCORD],
    ["an older Discord webhook host", "https://discordapp.com/api/webhooks/1/abcdefghij"],
    ["a versioned Discord canary webhook", "https://canary.discord.com/api/v10/webhooks/1/abcdefghij"],
    ["a URL with a password", "postgres://app:Sup3r-Secret@db:5432/app"],
  ])("hides %s under a harmless name", (_label, value) => {
    expect(hasSecretValue(value)).toBe(true);
    expect(isHiddenFromAgent("NOTIFY_TARGET", value)).toBe(true);
    expect(agentEnvironment({ NOTIFY_TARGET: value, PATH: "/bin" })).toEqual({ PATH: "/bin" });
    expect(secretValues({ NOTIFY_TARGET: value }).length).toBeGreaterThan(0);
  });

  it.each([
    "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC KEY-----",
    "-----BEGIN CERTIFICATE-----\nMIIDdzCCAl+gAwIBAgIE\n-----END CERTIFICATE-----",
    '{"private_key_id": "0123456789abcdef", "client_email": "a@b.iam.gserviceaccount.com"}',
    "https://hooks.slack.com/",
    "https://slack.com/services/T0001/B0002/XXXX",
    "https://discord.com/channels/1/2",
    "https://example.com/api/webhooks/1/abc",
    "postgres://db.internal:5432/app",
  ])("shows a value with no secret in it: %s", (value) => {
    expect(hasSecretValue(value)).toBe(false);
    expect(isHiddenFromAgent("NOTIFY_TARGET", value)).toBe(false);
    expect(secretValues({ NOTIFY_TARGET: value })).toEqual([]);
  });

  it("redacts the secret part of each value and keeps the context", () => {
    // Each secret part comes with its percent-encoded and JSON-escaped copies (eleventh round, review 3.1).
    expect(secretValues({ CERT_DATA: PEM })).toEqual([PEM_BODY.replaceAll("\n", "%0A"), PEM_BODY.replaceAll("\n", "\\n"), PEM_BODY]);
    expect(secretValues({ NOTIFY: SLACK })).toEqual(["T0001%2FB0002%2FXXXXXXXXXXXXXXXX", "T0001\\/B0002\\/XXXXXXXXXXXXXXXX", "T0001/B0002/XXXXXXXXXXXXXXXX"]);
    expect(secretValues({ NOTIFY: DISCORD })).toEqual(["123456789%2FabcdefABCDEF-token", "123456789\\/abcdefABCDEF-token", "123456789/abcdefABCDEF-token"]);
    expect(redactText(`key ${PEM}`, [])).toBe(`key -----BEGIN RSA PRIVATE KEY-----${REDACTED}-----END RSA PRIVATE KEY-----\n`);
    expect(redactText(`posting to ${SLACK} now`, [])).toBe(`posting to https://hooks.slack.com/services/${REDACTED} now`);
    expect(redactText(`<a href="${DISCORD}">`, [])).toBe(`<a href="https://discord.com/api/webhooks/${REDACTED}">`);
    expect(redactText(SA_JSON, [])).toBe(JSON.stringify({ type: "service_account", project_id: "demo", private_key: REDACTED }));
  });

  it("redacts the whole value of a secret name as well as the secret part inside it", () => {
    expect(secretValues({ SLACK_WEBHOOK_URL: SLACK })).toEqual(
      expect.arrayContaining([SLACK, SLACK.replaceAll("/", "\\/"), "T0001/B0002/XXXXXXXXXXXXXXXX", "T0001%2FB0002%2FXXXXXXXXXXXXXXXX"]),
    );
    expect(redactText(`url=${SLACK}`, secretValues({ SLACK_WEBHOOK_URL: SLACK }))).toBe(`url=${REDACTED}`);
  });

  it("redacts a private key the agent wrote that no variable holds", () => {
    const out = "here it is: -----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIBkg\n-----END EC PRIVATE KEY----- done";
    expect(redactText(out, [])).toBe(`here it is: -----BEGIN EC PRIVATE KEY-----${REDACTED}-----END EC PRIVATE KEY----- done`);
  });

  it("keeps the masking linear on long hostile text", () => {
    const hostile = [
      "-----BEGIN PRIVATE KEY-----".repeat(20_000),
      `${"a".repeat(200_000)}://`,
      `"private_key": "${"\\".repeat(100_001)}`,
      `https://hooks.slack.com/services/${"x".repeat(200_000)}`,
    ];
    const started = Date.now();
    for (const text of hostile) redactText(text, []);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
