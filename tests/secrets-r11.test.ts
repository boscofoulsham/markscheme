// Eleventh round, review 3.1, 3.2 and 3.3.
// 3.1: an environment secret copied by a library in an encoded form (JSON with "\/", a percent-encoded query or form
// value) was not redacted.
// 3.2: .npmrc logins, Rails secret_key_base, JSON secretKey fields, passphrases, --password and --token options, SQL
// passwords and netrc passwords were not found by the value rules, and NETRC_DATA, FASTLANE_SESSION, CREDS and
// SONAR_LOGIN were not hidden.
// 3.3: a "not valid JSON" trace problem quoted the start of the line (Node's own error text), so a suite's `traces:`
// path that pointed at a .env file put its first characters into results.json.
import { describe, expect, it } from "vitest";
import { agentEnvironment, hasSecretValue, isHiddenFromAgent, isSecretName, REDACTED, redactText, secretValues } from "../src/secrets.ts";
import { parseTraceText } from "../src/traces/index.ts";

/** The parts of a made-up secret with "/" between them, in the shape of an AWS secret access key. */
const SLASHED_PARTS = ["wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYMADEUPKEY"];
const SLASHED_SECRET = SLASHED_PARTS.join("/");
/** The secret as PHP's json_encode writes it, and percent-encoded. */
const SLASH_ESCAPED = SLASHED_PARTS.join("\\/");
const SLASH_ENCODED = SLASHED_PARTS.join("%2F");
/** A made-up password with "+", a space and "&", which percent-encoding all change. */
const FORM_PASSWORD = "S3cr3t+Pa ss&word";

describe("3.1: encoded copies of an environment secret", () => {
  const env = { AWS_SECRET_ACCESS_KEY: SLASHED_SECRET, DB_PASSWORD: FORM_PASSWORD };

  it("collects the JSON-escaped, slash-escaped and percent-encoded copies beside the raw value", () => {
    const values = secretValues(env);
    expect(values).toEqual(
      expect.arrayContaining([
        SLASHED_SECRET,
        SLASH_ESCAPED,
        SLASH_ENCODED,
        FORM_PASSWORD,
        "S3cr3t%2BPa%20ss%26word",
        "S3cr3t%2BPa+ss%26word",
      ]),
    );
    expect(values).toHaveLength(6);
  });

  it("redacts the review's repro outputs (PHP json_encode and a form body)", () => {
    const values = secretValues(env);
    expect(redactText(`php: {"key":"${SLASH_ESCAPED}"}`, values)).toBe(`php: {"key":"${REDACTED}"}`);
    expect(redactText(`url: https://x/upload?key=${SLASH_ENCODED}&x=1`, values)).toBe(`url: https://x/upload?key=${REDACTED}&x=1`);
    expect(redactText("form: pw=S3cr3t%2BPa%20ss%26word", values)).toBe(`form: pw=${REDACTED}`);
    expect(redactText("form: pw=S3cr3t%2BPa+ss%26word&next=1", values)).toBe(`form: pw=${REDACTED}&next=1`);
    expect(redactText(`json: ${JSON.stringify({ k: SLASHED_SECRET })}`, values)).toBe(`json: {"k":"${REDACTED}"}`);
  });

  it("collects the JSON-escaped copy of a secret with a quote, a backslash or a line break", () => {
    const secret = 'Ab1"cd\\ef\nGh2';
    const values = secretValues({ API_KEY: secret });
    expect(values).toContain('Ab1\\"cd\\\\ef\\nGh2');
    expect(redactText(`{"k":${JSON.stringify(secret)}}`, values)).toBe(`{"k":"${REDACTED}"}`);
  });

  it("adds nothing for a secret that no encoding changes", () => {
    expect(secretValues({ API_KEY: "Zq9vLm2pXr7t" })).toEqual(["Zq9vLm2pXr7t"]);
    expect(secretValues({ API_KEY: "Zq9v-Lm2p_Xr7t.~" })).toEqual(["Zq9v-Lm2p_Xr7t.~"]);
  });

  it("adds the encoded copies of a secret part that a value rule finds, whatever the variable's name", () => {
    const value = "postgres://app:Pa55+word9@db.internal/app";
    expect(secretValues({ DB_TARGET: value })).toEqual(["Pa55%2Bword9", "Pa55+word9"]);
  });

  it("adds no encoded copy shorter than 8 characters", () => {
    expect(secretValues({ API_KEY: "a/b1" })).toEqual([]);
    for (const v of secretValues({ API_KEY: "Ab/12345" })) expect(v.length).toBeGreaterThanOrEqual(8);
  });

  it("keeps ordinary text that holds none of the copies", () => {
    const text = "Upload to s3://bucket/K7MDENG and post the form with pw=hunter%20two.";
    expect(redactText(text, secretValues(env))).toBe(text);
  });
});

/** Builds a made-up secret from two parts, so no secret scanner reads a whole one in this file. */
function fake(prefix: string, rest: string): string {
  return prefix + rest;
}

const NPM_LOGIN = fake("Abc123", "Def456Ghi789");

describe("3.2: secret file formats and command lines", () => {
  it.each([
    [`//registry.npmjs.org/:_authToken=${NPM_LOGIN}`, `//registry.npmjs.org/:_authToken=${REDACTED}`],
    [`_authToken=${NPM_LOGIN}`, `_authToken=${REDACTED}`],
    [`//npm.pkg.github.com/:_authToken = "${NPM_LOGIN}"`, `//npm.pkg.github.com/:_authToken = "${REDACTED}"`],
    ["//registry.example.com/:_auth=dXNlcjpwYXNzd29yZDE=", `//registry.example.com/:_auth=${REDACTED}`],
    ["//registry.example.com/:_password=cGFzc3dvcmQx", `//registry.example.com/:_password=${REDACTED}`],
    ["  secret_key_base: 7c3f9a1b2d4e5f60718293a4b5c6d7e8f9", `  secret_key_base: ${REDACTED}`],
    ["secret_key_base = 7c3f9a1b2d4e5f60718293a4b5c6d7e8f9", `secret_key_base = ${REDACTED}`],
    [`"secretKey": "${NPM_LOGIN}"`, `"secretKey": "${REDACTED}"`],
    [`{"secret_key": "${NPM_LOGIN}"}`, `{"secret_key": "${REDACTED}"}`],
    [`{"secretAccessKey":"${NPM_LOGIN}"}`, `{"secretAccessKey":"${REDACTED}"}`],
    [`{"passphrase": "${NPM_LOGIN}"}`, `{"passphrase": "${REDACTED}"}`],
    ["passphrase: correct-horse-battery-staple-42", `passphrase: ${REDACTED}`],
    ["  passphrase = Tr0ub4dor-3x", `  passphrase = ${REDACTED}`],
    ["gpg --batch --passphrase Zq9vLm2pXr7t --decrypt x.gpg", `gpg --batch --passphrase ${REDACTED} --decrypt x.gpg`],
    [`--password ${NPM_LOGIN}`, `--password ${REDACTED}`],
    [`az login -u me@example.com --password ${NPM_LOGIN}`, `az login -u me@example.com --password ${REDACTED}`],
    [`vault login --token=${NPM_LOGIN} -method=token`, `vault login --token=${REDACTED} -method=token`],
    [`tool --api-key "${NPM_LOGIN}" run`, `tool --api-key "${REDACTED}" run`],
    [`tool --apikey ${NPM_LOGIN}`, `tool --apikey ${REDACTED}`],
    [`ldapsearch-like --passwd '${NPM_LOGIN}'`, `ldapsearch-like --passwd '${REDACTED}'`],
    ["ALTER USER x WITH PASSWORD 'Abc12345';", `ALTER USER x WITH PASSWORD '${REDACTED}';`],
    ["create role app login encrypted password 'Zq9vLm2pXr7t';", `create role app login encrypted password '${REDACTED}';`],
    ["CREATE USER 'app'@'%' IDENTIFIED BY 'Zq9vLm2pXr7t';", `CREATE USER 'app'@'%' IDENTIFIED BY '${REDACTED}';`],
    ["machine api.example.com login bob password Zq9vLm2pXr7t", `machine api.example.com login bob password ${REDACTED}`],
    ["machine api.example.com\n  login bob\n  password Zq9vLm2pXr7t\n", `machine api.example.com\n  login bob\n  password ${REDACTED}\n`],
    ["machine h\naccount ops\nlogin bob\npassword Zq9vLm2pXr7t", `machine h\naccount ops\nlogin bob\npassword ${REDACTED}`],
    ["default login bob password Zq9vLm2pXr7t", `default login bob password ${REDACTED}`],
  ])("redacts the secret in %j", (text, redacted) => {
    expect(redactText(text, [])).toBe(redacted);
    expect(hasSecretValue(text)).toBe(text !== redacted);
  });

  it("hides a variable that holds a netrc file's text, whatever its name, and redacts the password", () => {
    const netrc = "machine github.com login bot password Zq9vLm2pXr7t";
    expect(isHiddenFromAgent("SOME_SETTING", netrc)).toBe(true);
    expect(secretValues({ SOME_SETTING: netrc })).toEqual(["Zq9vLm2pXr7t"]);
  });
});

describe("3.2: prose and code the new rules keep", () => {
  it.each([
    // Command line options that are not a secret, or a placeholder or code where one goes.
    "echo $PASS | docker login -u me --password-stdin",
    "Use --password <password> to log in.",
    "Run `vault login --token=$VAULT_TOKEN`",
    'pass --token "${{ secrets.TOKEN }}"',
    "--token-file /run/secrets/token",
    "--password --verbose",
    "--token --ttl=3600",
    "Use the --api-key flag to set it.",
    'parser.add_argument("--password", help="the password")',
    'args = ["--token", token]',
    "cmd --password=getpass2()",
    "--password=settings.DB_PASSWORD_2",
    "Set --passwd later",
    "git clone --depth 1 --token-auth",
    // Prose and code around netrc words.
    "Click the login page password reset link.",
    "On the login screen, password fields are masked.",
    "machine learning password policies",
    "The machine has no password set.",
    "Log in, then change the password reset2 setting.",
    "Machine x Login y Password z",
    // .npmrc lines and code with _auth or _password in it.
    "_authToken=${NPM_TOKEN}",
    "//registry.npmjs.org/:_authToken=${NPM_TOKEN}",
    "always-auth=true",
    "_auth=",
    "self._password = password",
    "self._auth = auth2",
    "obj._authToken = token",
    // SQL with a placeholder, a parameter or no password literal.
    "ALTER USER x WITH PASSWORD 'changeme';",
    "CREATE USER app WITH PASSWORD :'pw';",
    "IDENTIFIED BY 'password';",
    "the password 'secret' is weak",
    "SELECT password FROM users WHERE id = '42'",
    "UPDATE users SET password_hash = 'x' WHERE id = 7",
    // Passphrases, Rails and JSON fields that hold no literal.
    "passphrase: ${GPG_PASSPHRASE}",
    "passphrase = getpass()",
    'secret_key_base: <%= ENV["SECRET_KEY_BASE"] %>',
    "secret = Rails.application.credentials.secret_key_base",
    '"secretKeyRef": {"name": "db"}',
    '"secretKey": ""',
    '"secretKey": "YOUR_SECRET_KEY"',
    "Passphrase-protected keys are supported.",
    "a passphrase=prompt option",
  ])("keeps %j", (text) => {
    expect(redactText(text, [])).toBe(text);
    expect(hasSecretValue(text)).toBe(false);
  });
});

describe("3.2: netrc, fastlane, SonarQube and CREDS names", () => {
  it.each(["NETRC_DATA", "CI_NETRC", "GIT_NETRC_CONTENT", "FASTLANE_SESSION", "SONAR_LOGIN", "CREDS", "GCP_CREDS", "DOCKER_CREDS_2", "MY_CREDS_PSW", "creds"])(
    "hides %s and redacts its whole value",
    (name) => {
      const value = "Zq9vLm2pXr7t-made-up";
      expect(isSecretName(name)).toBe(true);
      expect(agentEnvironment({ [name]: value, PATH: "/bin" })).toEqual({ PATH: "/bin" });
      expect(secretValues({ [name]: value })).toEqual([value]);
    },
  );

  it("hides NETRC but keeps the path it holds in ordinary text", () => {
    for (const path of ["/home/runner/.netrc", "C:\\Users\\me\\_netrc", "./ci/netrc\n"]) {
      expect(isHiddenFromAgent("NETRC", path), path).toBe(true);
      expect(secretValues({ NETRC: path }), path).toEqual([]);
    }
  });

  it("redacts a netrc file's text whole when the variable holds it", () => {
    const text = "machine github.com\n  login bot\n  password Zq9vLm2pXr7t\n";
    expect(secretValues({ NETRC_DATA: text })).toEqual(expect.arrayContaining([text, text.trim(), "Zq9vLm2pXr7t"]));
  });

  it.each(["INCREDIBLE_FLAG", "CREDSTASH_TABLE", "SCREDS", "MYNETRC_PATH"])("leaves %s visible", (name) => {
    // CREDS must be a whole word (CREDSTASH_TABLE names a DynamoDB table), and NETRC must start the name or follow an
    // underscore.
    expect(isSecretName(name)).toBe(false);
  });
});

describe("the eleventh-round rules stay linear on hostile text", () => {
  it("decides long hostile strings quickly", () => {
    const hostile = [
      "login ".repeat(50_000),
      `login x${" login x".repeat(50_000)}`,
      `machine${" ".repeat(200_000)}x`,
      `machine x${"\n".repeat(200_000)}password`,
      `machine ${"a".repeat(200_000)}`,
      "--password ".repeat(30_000),
      `--token${" ".repeat(200_000)}x`,
      `--api-key=${"-".repeat(200_000)}`,
      "_authToken=".repeat(30_000),
      `_auth${" ".repeat(200_000)}`,
      "password '".repeat(30_000),
      `identified${" ".repeat(200_000)}by`,
      `password '${"a".repeat(200_000)}`,
    ];
    const started = Date.now();
    for (const text of hostile) {
      redactText(text, []);
      hasSecretValue(text);
      secretValues({ X: text, SESSION_SECRET: text });
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("3.3: a trace line that is not JSON is reported without its text", () => {
  const ENV_FILE = ["SECRET_TOKEN=Zq9vLm2pXr7t", "OTHER=1", '{"a":"abc', '{"a":1} trailing', "{bad: 1}", "short"].join("\n");

  it("gives the line number and a fixed reason for each line", () => {
    expect(parseTraceText(ENV_FILE, "creds.env").errors).toEqual([
      "creds.env:1: not valid JSON (unexpected character)",
      "creds.env:2: not valid JSON (unexpected character)",
      "creds.env:3: not valid JSON (cut off before the value ends)",
      "creds.env:4: not valid JSON (text after the value)",
      "creds.env:5: not valid JSON (unexpected character)",
      "creds.env:6: not valid JSON (unexpected character)",
    ]);
  });

  it("never repeats any of the line's text", () => {
    const errors = (parseTraceText(ENV_FILE, "creds.env").errors ?? []).join("\n");
    for (const piece of ["SECRET", "Zq9v", "OTHER", "abc", "trailing", "bad", "short"]) expect(errors).not.toContain(piece);
  });

  it("says a line that stops inside an object was cut off", () => {
    expect(parseTraceText('{"name":"x","attributes":{', "t.jsonl").errors).toEqual(["t.jsonl:1: not valid JSON (cut off before the value ends)"]);
  });
});
