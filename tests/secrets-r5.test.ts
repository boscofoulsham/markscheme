// Fifth round, review 3.1 to 3.3: standard variables that carry credentials under names no rule matched
// (OTEL_EXPORTER_OTLP_HEADERS, DOCKER_AUTH_CONFIG, Bundler and Yarn logins), value formats no rule matched (an
// Authorization item of a header list, credential headers such as x-api-key, a bare Bearer or Basic credential, known
// token formats, an Azure SAS signature), and object keys, which redactDeep did not redact.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { agentEnvironment, hasSecretValue, hiddenVariableNames, isHiddenFromAgent, isSecretName, REDACTED, redactDeep, redactText, secretValues } from "../src/secrets.ts";

/** Builds a made-up token from two parts, so no secret scanner reads a whole token in this file. */
function fake(prefix: string, rest: string): string {
  return prefix + rest;
}

const VALUE = "value-long-enough-to-redact";
const B64 = "dXNlcjpzM2NyM3RwYXNzd29yZA==";
const GHP = fake("ghp", "_abcdefghijklmnopqrstuvwxyz0123456789");

/** The review's repro (/tmp/rev4/vals.ts): each variable is hidden from the agent, and nothing of its secret is left. */
const REVIEW_ENV: Record<string, { value: string; printed: string }> = {
  DOCKER_AUTH_CONFIG: { value: `{"auths":{"registry.example.com":{"auth":"${B64}"}}}`, printed: REDACTED },
  OTEL_EXPORTER_OTLP_HEADERS: { value: `Authorization=Basic ${B64}`, printed: REDACTED },
  OTEL_EXPORTER_OTLP_HEADERS2: { value: "x-honeycomb-team=hcaik_01abcdefghijklmnopqrstuvwxyz", printed: `x-honeycomb-team=${REDACTED}` },
  OTEL_EXPORTER_OTLP_HEADERS3: { value: "api-key=sk-abcdef0123456789abcdef", printed: `api-key=${REDACTED}` },
  BUNDLE_GITHUB__COM: { value: `x-access-token:${GHP}`, printed: REDACTED },
  YARN_NPM_AUTH_IDENT: { value: "deploy:s3cr3tpassw0rd", printed: REDACTED },
  AZURE_STORAGE_SAS: { value: "sv=2022-11-02&ss=b&srt=co&sp=rl&se=2027-01-01&sig=AbCdEf0123456789xyzXYZ%3D", printed: `sv=2022-11-02&ss=b&srt=co&sp=rl&se=2027-01-01&sig=${REDACTED}` },
  MY_HEADER: { value: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature123456", printed: `Bearer ${REDACTED}` },
  PIP_INDEX_URL: { value: "https://__token__:pypi-AgEIcHlwaS5vcmcCJGFiY2Rl@pypi.example.com/simple", printed: `https://__token__:${REDACTED}@pypi.example.com/simple` },
};

describe("the review's repro", () => {
  it("hides every variable and redacts what the agent would print", () => {
    const env = Object.fromEntries(Object.entries(REVIEW_ENV).map(([name, { value }]) => [name, value]));
    const secrets = secretValues(env);
    for (const [name, { value, printed }] of Object.entries(REVIEW_ENV)) {
      expect(isHiddenFromAgent(name, value), name).toBe(true);
      expect(redactText(`agent printed: ${value}`, secrets), name).toBe(`agent printed: ${printed}`);
    }
    expect(agentEnvironment({ ...env, PATH: "/bin" })).toEqual({ PATH: "/bin" });
  });
});

/** Names that carry credentials. Each is hidden from the agent and its whole value redacted. */
const NEW_SECRET_NAMES = [
  "OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS", "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
  "OTEL_EXPORTER_OTLP_LOGS_HEADERS", "otel_exporter_otlp_headers",
  "DOCKER_AUTH_CONFIG", "docker_auth_config", "VSS_NUGET_EXTERNAL_FEED_ENDPOINTS",
  "BUNDLE_GITHUB__COM", "BUNDLE_GEMS__EXAMPLE__COM", "BUNDLE_GEM__FURY__IO", "BUNDLE_BUILD__EXAMPLE__COM",
  "BUNDLE_RUBYGEMS__PKG__GITHUB__COM", "BUNDLE_ENTERPRISE__CONTRIBSYS__COM", "bundle_github__com",
  "YARN_NPM_AUTH_IDENT", "AUTH_IDENT", "yarn_npm_auth_ident",
  // npm reads these through npm_config_*: _auth, _authToken and _password, globally or for one registry.
  "NPM_CONFIG__AUTH", fake("npm", "_config__auth"), "npm_config_//registry.npmjs.org/:_authToken", "npm_config_//npm.pkg.github.com/:_auth",
  "NPM_CONFIG__PASSWORD",
];

/** Settings next to them that hold no secret: neither hidden nor redacted. */
const HARMLESS_NAMES = [
  "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_PROTOCOL", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_SERVICE_NAME",
  "OTEL_RESOURCE_ATTRIBUTES", "OTEL_EXPORTER_OTLP_TIMEOUT", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_BUILDKIT",
  "BUNDLE_PATH", "BUNDLE_GEMFILE", "BUNDLE_WITHOUT", "BUNDLE_JOBS", "BUNDLE_BUILD__NOKOGIRI", "BUNDLE_BUILD__MYSQL2",
  "BUNDLE_LOCAL__RACK", "BUNDLE_GEM__TEST", "BUNDLE_GEM__CI", "BUNDLE__", "MY_BUNDLE__X", "YARN_NPM_REGISTRY_SERVER",
  "YARN_ENABLE_IMMUTABLE_INSTALLS", "AUTH_IDENTITY", "AUTH_IDENT_PROVIDER", "NPM_CONFIG_REGISTRY", fake("npm", "_config_cache"),
  fake("npm", "_config_user_agent"),
];

describe("names added in the fifth round", () => {
  it("hides each credential name and redacts its value", () => {
    for (const name of NEW_SECRET_NAMES) {
      expect(isSecretName(name), name).toBe(true);
      expect(isHiddenFromAgent(name), name).toBe(true);
      expect(secretValues({ [name]: VALUE }), name).toEqual([VALUE]);
      expect(agentEnvironment({ [name]: VALUE, PATH: "/bin" }), name).toEqual({ PATH: "/bin" });
    }
  });

  it("are named, without values, by hiddenVariableNames", () => {
    const env = { OTEL_EXPORTER_OTLP_LOGS_HEADERS: VALUE, BUNDLE_GEMS__EXAMPLE__COM: VALUE, BUNDLE_BUILD__NOKOGIRI: "--use-system-libraries", MY_HEADER: "Bearer abcdefghijklmnop1", OTEL_SERVICE_NAME: "agent" };
    expect(hiddenVariableNames(env)).toEqual(["BUNDLE_GEMS__EXAMPLE__COM", "MY_HEADER", "OTEL_EXPORTER_OTLP_LOGS_HEADERS"]);
    expect(hiddenVariableNames(env, ["MY_HEADER"])).toEqual(["BUNDLE_GEMS__EXAMPLE__COM", "OTEL_EXPORTER_OTLP_LOGS_HEADERS"]);
  });

  it("keeps the settings next to them visible and unredacted", () => {
    for (const name of HARMLESS_NAMES) {
      expect(isSecretName(name), name).toBe(false);
      expect(isHiddenFromAgent(name, "--use-system-libraries"), name).toBe(false);
      expect(secretValues({ [name]: "--use-system-libraries" }), name).toEqual([]);
    }
  });
});

describe("Authorization headers written with = or quoted", () => {
  it("redacts an Authorization item of a header list, with a space, %20 or no scheme", () => {
    expect(redactText(`Authorization=Basic ${B64}`, [])).toBe(`Authorization=Basic ${REDACTED}`);
    expect(redactText(`Authorization=Basic%20${B64}`, [])).toBe(`Authorization=Basic%20${REDACTED}`);
    expect(redactText("authorization=Bearer%20xaat-0123456789abcdef,X-Axiom-Dataset=traces", [])).toBe(`authorization=Bearer%20${REDACTED},X-Axiom-Dataset=traces`);
    expect(redactText("Authorization=Api-Token dt0c01.ABCDEF.0123456789", [])).toBe(`Authorization=Api-Token ${REDACTED}`);
    expect(redactText("Authorization=ApiKey Zm9vOmJhcg==", [])).toBe(`Authorization=ApiKey ${REDACTED}`);
    expect(redactText("x-dataset=a,Authorization=raw-key-0123", [])).toBe(`x-dataset=a,Authorization=${REDACTED}`);
  });

  it("redacts a quoted key and value, as JSON and Python write them", () => {
    expect(redactText('{"Authorization": "Bearer abc.def-123"}', [])).toBe(`{"Authorization": "Bearer ${REDACTED}"}`);
    expect(redactText("{'authorization': 'token abc123def'}", [])).toBe(`{'authorization': 'token ${REDACTED}'}`);
  });

  it("keeps the word in prose", () => {
    for (const text of ["Authorization failed, try again", "the authorization header is missing", "AUTHORIZATIONS: none", "unauthorization=1"]) {
      expect(redactText(text, []), text).toBe(text);
    }
  });
});

describe("headers that carry a credential", () => {
  const HEADERS = [
    "api-key", "x-api-key", "X-Api-Key", "API-KEY", "x-apikey", "dd-api-key", "DD-API-KEY", "x-goog-api-key",
    "x-honeycomb-team", "x-auth-token", "PRIVATE-TOKEN", "JOB-TOKEN", "x-sf-token", "lightstep-access-token",
    "signoz-ingestion-key", "signoz-access-token", "ocp-apim-subscription-key", "x-amz-security-token", "X-Amz-Signature",
    "X-Goog-Signature", "uptrace-dsn", "access-token",
  ];

  it("redacts the value of each, as an HTTP header, a header list item, a query parameter and JSON", () => {
    for (const header of HEADERS) {
      expect(redactText(`curl -H "${header}: k-0123456789" url`, []), header).toBe(`curl -H "${header}: ${REDACTED}" url`);
      expect(redactText(`x-dataset=t,${header}=k-0123456789,x-other=1`, []), header).toBe(`x-dataset=t,${header}=${REDACTED},x-other=1`);
      expect(redactText(`https://h/x?a=1&${header}=k-0123456789&b=2#f`, []), header).toBe(`https://h/x?a=1&${header}=${REDACTED}&b=2#f`);
      expect(redactText(`{"${header}":"k-0123456789"}`, []), header).toBe(`{"${header}":"${REDACTED}"}`);
      expect(redactText(`${header}=k-0123456789`, []), header).toBe(`${header}=${REDACTED}`);
    }
  });

  it("redacts the NAME=value lines that `env` prints", () => {
    expect(redactText("OTEL_EXPORTER_OTLP_HEADERS=x-api-key=k-0123456789\nPATH=/bin", [])).toBe(`OTEL_EXPORTER_OTLP_HEADERS=x-api-key=${REDACTED}\nPATH=/bin`);
    expect(redactText(`OTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Basic%20${B64}`, [])).toBe(`OTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Basic%20${REDACTED}`);
  });

  it("hides a variable whose value is a header list with one of them", () => {
    expect(isHiddenFromAgent("HONEYCOMB_HEADERS", "x-honeycomb-team=hcaik_0123")).toBe(true);
    expect(secretValues({ NR_HEADERS: "api-key=eu01xx0123456789abcdefNRAL" })).toEqual(["eu01xx0123456789abcdefNRAL"]);
  });

  it("keeps other headers, words inside longer names and CLI flags", () => {
    for (const text of ["x-request-id: 1234", "content-type: application/json", "x-dataset=traces", "monkey-key: 1", "next-token: abc", "sort-key=a", "my_api-keys=1", "--x-api-key=abc", "the api-key is in the console", "api-key: <your key>"]) {
      expect(redactText(text, []), text).toBe(text);
      expect(hasSecretValue(text), text).toBe(false);
    }
  });
});

describe("a bare Bearer or Basic credential", () => {
  it("redacts the credential and keeps the scheme", () => {
    expect(redactText("Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature123456", [])).toBe(`Bearer ${REDACTED}`);
    expect(redactText("bearer abcdefghijklmnop1", [])).toBe(`bearer ${REDACTED}`);
    expect(redactText("Bearer%20abcdefghijklmn0p+q", [])).toBe(`Bearer%20${REDACTED}`);
    expect(redactText(`header was Basic ${B64}.`, [])).toBe(`header was Basic ${REDACTED}.`);
    expect(redactText("Basic YWxhZGRpbjpvcGVuc2VzYW1l", [])).toBe(`Basic ${REDACTED}`);
    expect(redactText("Basic dXNlcjpwYXNzd29yZA", [])).toBe(`Basic ${REDACTED}`);
  });

  it("keeps prose and short or plain words after the scheme", () => {
    for (const text of ["Bearer of bad news", "Bearer tokens are sent in a header", "Basic information about tokens", "basic x86_64-linux-gnu", "Bearer abc123", "Basic 1234", "Bearer state-of-the-art-design", "Basic authentication-with-passwords"]) {
      expect(redactText(text, []), text).toBe(text);
      expect(hasSecretValue(text), text).toBe(false);
    }
  });
});

describe("tokens in a known format", () => {
  const TOKENS = [
    GHP, fake("gho", "_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"), fake("ghu", "_abcdefghijklmnopqrstuvwxyz0123456789"),
    fake("ghs", "_abcdefghijklmnopqrstuvwxyz0123456789"), fake("ghr", "_abcdefghijklmnopqrstuvwxyz0123456789"),
    fake("git", "hub_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz"), fake("sk-", "ant-api03-abcdefghijklmnopqrstuvwxyz0123456789-AA"),
    fake("sk-", "proj-abcdefghijklmnopqrstuvwxyz0123"), fake("sk-", "abcdef0123456789abcdef"), fake("sk_", "live_abcdefghij0123456789"), fake("rk_", "test_abcdefghij0123456789"),
    fake("xox", "b-1234567890-0987654321-abcdefghijkl"), fake("xox", "p-0123456789-abc"), fake("xox", "a-2-0123456789"), fake("xox", "r-0123456789abc"), fake("xox", "e-1-abcdefghij"),
    fake("glp", "at-abcdefghij0123456789"), fake("gld", "t-abcdefghij0123456789"), fake("glr", "t-abcdefghij0123456789"), fake("glp", "tt-abcdefghij0123456789abcdef"),
    fake("AKI", "AIOSFODNN7EXAMPLE"), fake("ASI", "AY34FZKBOKMUTVV7A"), fake("hf_", "abcdefghijklmnopqrstuvwxyzABCDEFGH"), fake("npm", "_abcdefghijklmnopqrstuvwxyz0123456789"),
    fake("AIz", "aSyA-abcdefghijklmnopqrstuvwxyz01234"), fake("pyp", "i-AgEIcHlwaS5vcmcCJGFiY2Rl"), fake("eyJ", "hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlMTIz"),
  ];

  it("redacts each whole token in text, a value or a JSON string", () => {
    for (const token of TOKENS) {
      expect(redactText(`the key is ${token} ok`, []), token).toBe(`the key is ${REDACTED} ok`);
      expect(redactText(`{"k":"${token}"}`, []), token).toBe(`{"k":"${REDACTED}"}`);
      expect(redactText(`X=${token}`, []), token).toBe(`X=${REDACTED}`);
      expect(isHiddenFromAgent("SOME_SETTING", token), token).toBe(true);
      expect(secretValues({ SOME_SETTING: `prefix ${token}` }), token).toEqual([token]);
    }
  });

  it("keeps ordinary words that start the same way, and tokens too short to be real", () => {
    const words = [
      "ghp_short", fake("ghp", "_abcdefghijklmnopqrstuvwxyz012345678"), "gh_abcdefghijklmnopqrstuvwxyz0123456789", "github_pat_short",
      "sk-learn-compatible-estimators", "sk-learn", fake("sk-", "0123456789"), "sk_live_short", "xoxo-hugs-and-kisses", "xoxb-short",
      "glpat-short", fake("AKI", "APOLICY"), fake("AKI", "AIOSFODNN7EXAMPLEX"), "akiaiosfodnn7example", fake("hf_", "hub_download"), fake("hf_", "transfer"),
      fake("npm", "_config_cache"), fake("npm", "_package_json"), fake("npm", "_lifecycle_event"), "AIzaShort", fake("pyp", "i-package"), fake("eyJ", "hbGciOiJIUzI1NiJ9"),
      "eyJ.a.b", fake("my_gh", "p_abcdefghijklmnopqrstuvwxyz0123456789"), "xsk-abcdef0123456789abcdef", "risk-assessment-2024-final-v2",
    ];
    for (const word of words) {
      expect(redactText(`see ${word} here`, []), word).toBe(`see ${word} here`);
      expect(hasSecretValue(word), word).toBe(false);
    }
  });
});

describe("JSON fields that hold a secret", () => {
  it("redacts password, client_secret, and Docker's auth and identitytoken", () => {
    expect(redactText(`{"auths":{"r.example.com":{"auth":"${B64}"}}}`, [])).toBe(`{"auths":{"r.example.com":{"auth":"${REDACTED}"}}}`);
    expect(redactText('{"identitytoken": "abc123def"}', [])).toBe(`{"identitytoken": "${REDACTED}"}`);
    expect(redactText('{"username":"u","password":"p4ss-w0rd"}', [])).toBe(`{"username":"u","password":"${REDACTED}"}`);
    expect(redactText('{"Client_Secret":"x1234567"}', [])).toBe(`{"Client_Secret":"${REDACTED}"}`);
  });

  it("keeps other fields and empty values", () => {
    for (const text of ['{"auths":{}}', '{"author":"Ann"}', '{"password_hint":"pet"}', '{"password":""}', '{"oauth":"x"}']) {
      expect(redactText(text, []), text).toBe(text);
    }
  });
});

describe("Azure shared access signatures (review 3.2)", () => {
  const SAS = "sv=2022-11-02&ss=b&srt=co&sp=rl&se=2027-01-01&sig=AbCdEf0123456789xyzXYZ%3D";

  it("redacts sig= and collects it raw and percent-decoded, whatever the variable's name", () => {
    expect(secretValues({ AZURE_STORAGE_SAS: SAS })).toEqual(["AbCdEf0123456789xyzXYZ%253D", "AbCdEf0123456789xyzXYZ%3D", "AbCdEf0123456789xyzXYZ="]);
    const url = `https://acct.blob.core.windows.net/c/file.txt?${SAS}`;
    expect(isHiddenFromAgent("BLOB_URL", url)).toBe(true);
    expect(redactText(url, [])).toBe(`https://acct.blob.core.windows.net/c/file.txt?sv=2022-11-02&ss=b&srt=co&sp=rl&se=2027-01-01&sig=${REDACTED}`);
  });

  it("keeps AZURE_* settings unredacted and the rest of the SAS readable", () => {
    expect(secretValues({ AZURE_TENANT_ID: "11111111-2222-3333-4444-555555555555" })).toEqual([]);
    for (const text of ["sv=2022-11-02&sp=rl", "signature=1", "mysig=abc", "SIG=uppercase-env-line"]) {
      expect(redactText(text, []), text).toBe(text);
    }
  });
});

describe("redactDeep redacts object keys (review 3.3)", () => {
  it("redacts a secret in a key, at any depth, and keeps every value and field name", () => {
    const run = { cases: [{ id: "a", unrecordedArgs: { [`call ${GHP}`]: 2, "Authorization: Bearer abcdefgh123": 1, read_file: 3 } }], n: 1, ok: true, none: null };
    expect(redactDeep(run, [])).toEqual({ cases: [{ id: "a", unrecordedArgs: { [`call ${REDACTED}`]: 2, [`Authorization: Bearer ${REDACTED}`]: 1, read_file: 3 } }], n: 1, ok: true, none: null });
    expect(redactDeep({ "pre-abcdefgh": { "abcdefgh": "abcdefgh" } }, ["abcdefgh"])).toEqual({ [`pre-${REDACTED}`]: { [REDACTED]: REDACTED } });
  });

  it("keeps field names that look like secret names, since only a secret value in a key is redacted", () => {
    const value = { password: "x", api_key: "y", token: 1, authorization: true, "x-api-key": "z" };
    expect(redactDeep(value, [])).toEqual({ password: "x", api_key: "y", token: 1, authorization: true, "x-api-key": "z" });
  });

  it("keeps both entries when two keys redact to the same text, and never renames a key that had no secret", () => {
    const value = { "token=aaaa1111": 1, "token=bbbb2222": 2, [`token=${REDACTED}`]: 3, [`token=${REDACTED} (2)`]: 4 };
    expect(redactDeep(value, [])).toEqual({ [`token=${REDACTED}`]: 3, [`token=${REDACTED} (2)`]: 4, [`token=${REDACTED} (3)`]: 1, [`token=${REDACTED} (4)`]: 2 });
  });

  it("keeps a __proto__ key as data and returns plain arrays", () => {
    const value = JSON.parse(`{"__proto__":{"k":"token=abc12345"},"list":[{"sig=x1234567":"sig=y1234567"}]}`) as unknown;
    const out = redactDeep(value, []) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.keys(out)).toEqual(["__proto__", "list"]);
    expect(JSON.stringify(out)).toBe(`{"__proto__":{"k":"token=${REDACTED}"},"list":[{"sig=${REDACTED}":"sig=${REDACTED}"}]}`);
  });
});

describe("the fifth-round rules stay linear on hostile text", () => {
  it("redacts long hostile strings quickly", () => {
    const hostile = [
      ` ${"a-".repeat(100_000)}`,
      ` ${"x-".repeat(100_000)}api-ke`,
      ",api-key".repeat(30_000),
      "=api-key=".repeat(30_000),
      `api-key${" ".repeat(200_000)}`,
      `x-api-key:${" ".repeat(200_000)}`,
      `Bearer ${"a".repeat(200_000)}`,
      `Basic ${"A".repeat(200_000)}`,
      "Bearer ".repeat(30_000),
      `Bearer ${"a/Bearer ".repeat(20_000)}`,
      `Authorization=${" ".repeat(200_000)}`,
      `Authorization="${" ".repeat(200_000)}`,
      `sk-${"a".repeat(200_000)}`,
      "sk-".repeat(60_000),
      `eyJ${"a".repeat(200_000)}`,
      `eyJ${"aaaaa.".repeat(30_000)}`,
      ".eyJaaaaa".repeat(20_000),
      "ghp_".repeat(50_000),
      `AKIA${"A".repeat(200_000)}`,
      `xoxb-${"-".repeat(200_000)}`,
      `"password":"${"\\".repeat(200_000)}`,
      "&sig=".repeat(40_000),
    ];
    const started = Date.now();
    for (const text of hostile) {
      redactText(text, []);
      hasSecretValue(text);
      secretValues({ X: text });
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("checks long hostile names quickly", () => {
    const names = [`BUNDLE_${"_".repeat(200_000)}`, `BUNDLE_BUILD__${"A_".repeat(100_000)}`, `BUNDLE_${"A__".repeat(60_000)}`, "_AUTH_IDENT".repeat(20_000), `OTEL_EXPORTER_OTLP_${"X".repeat(200_000)}`];
    const started = Date.now();
    for (const name of names) isSecretName(name);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("markscheme run names the new hidden variables on stderr and redacts what the agent prints", () => {
  let saved: NodeJS.ProcessEnv;
  beforeEach(() => {
    saved = process.env;
    process.env = { PATH: saved.PATH, HOME: saved.HOME };
  });
  afterEach(() => {
    process.env = saved;
  });

  it("prints one sorted line of names, never the values, and stores no secret", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-r5-notice-"));
    const agent = `echo "otel=\${OTEL_EXPORTER_OTLP_HEADERS:-unset} bundle=\${BUNDLE_GITHUB__COM:-unset} path=\${BUNDLE_PATH:-unset} literal=${GHP} hdr=x-api-key:abcdef0123"`;
    writeFileSync(join(dir, "markscheme.yml"), `name: notice\nthreshold: 0\nrun:\n  command: '${agent}'\ncases:\n  - id: a\n    input: x\n    assert: [ { type: contains, value: otel } ]\n`);
    const out: string[] = [];
    const err: string[] = [];
    const env = {
      OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Basic%20${B64}`,
      DOCKER_AUTH_CONFIG: `{"auths":{"r":{"auth":"${B64}"}}}`,
      BUNDLE_GITHUB__COM: `x-access-token:${GHP}`,
      YARN_NPM_AUTH_IDENT: "deploy:s3cr3tpassw0rd",
      BUNDLE_PATH: "vendor/bundle",
    };
    const code = await main(["run", "--out", join(dir, "out")], { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t), env, cwd: dir });
    expect(code).toBe(0);
    expect(err).toEqual(["markscheme: hidden from the agent because they look like secrets or secret settings: BUNDLE_GITHUB__COM, DOCKER_AUTH_CONFIG, OTEL_EXPORTER_OTLP_HEADERS, YARN_NPM_AUTH_IDENT. This is expected; to pass one on, list it in run.env_passthrough (see the Security notes in the README).\n"]);
    expect(err.join("")).not.toContain(B64);
    const results = readFileSync(join(dir, "out", "results.json"), "utf8");
    expect(results).toContain(`otel=unset bundle=unset path=vendor/bundle literal=${REDACTED} hdr=x-api-key:${REDACTED}`);
    expect(results).not.toContain(GHP);
    expect(results).not.toContain("abcdef0123");
  });
});
