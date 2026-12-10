// Thirteenth round, review 3.1 and 3.2 (secrets findings of round 12).
// 3.1: HMAC, MY_SALT, HASH_SALT, PEPPER, MY_PRIVKEY and SSH_PRIVKEY were not hidden from the agent.
// 3.2: a Maven <password> element, a JSON password of lower-case words, a JSON api_key of small letters only, and the
// tail after a "#" in SECRET_KEY = '...' were left in what markscheme writes.
import { describe, expect, it } from "vitest";
import {
  agentEnvironment,
  hasSecretValue,
  hiddenVariableNames,
  isSecretName,
  isSecretNamedSetting,
  REDACTED,
  redactText,
  secretValues,
} from "../src/secrets.ts";

/** Redacts with no environment secrets, so only the value rules act. */
const redact = (text: string) => redactText(text, []);

describe("3.1: HMAC, SALT, PEPPER and PRIVKEY names", () => {
  const names = [
    "HMAC",
    "HMAC_SHA256",
    "WEBHOOK_HMAC",
    "MY_SALT",
    "HASH_SALT",
    "SALT",
    "SALT_2",
    "PASSWORD_SALT",
    "PEPPER",
    "APP_PEPPER",
    "PASSWORD_PEPPER_2",
    "MY_PRIVKEY",
    "SSH_PRIVKEY",
    "PRIVKEY",
    "hash_salt",
  ];

  it("hides them from the agent and redacts their whole value", () => {
    for (const name of names) {
      expect(isSecretName(name), name).toBe(true);
      expect(isSecretNamedSetting(name), name).toBe(false);
      const env = { [name]: "kd8Ls02pqZ7x", HOME: "/home/runner" };
      expect(agentEnvironment(env), name).toEqual({ HOME: "/home/runner" });
      expect(hiddenVariableNames(env), name).toEqual([name]);
      expect(secretValues(env), name).toContain("kd8Ls02pqZ7x");
    }
  });

  it("redacts an assignment to one of them in what the agent prints", () => {
    expect(redact("export HASH_SALT=kd8Ls02pqZ7x")).toBe(`export HASH_SALT=${REDACTED}`);
    expect(redact("HMAC: 9f8e7d6c5b4a3928")).toBe(`HMAC: ${REDACTED}`);
    expect(redact('PEPPER="p3pp3r-v4lue"')).toBe(`PEPPER="${REDACTED}"`);
  });

  it("does not hide names where the word is part of another word, nor salt settings", () => {
    for (const name of [
      "SALTWATER",
      "SALTSTACK_HOME",
      "PEPPERONI",
      "PEPPERONI_PIZZA",
      "HMACRO",
      "ASALT",
      "SALT_ROUNDS",
      "BCRYPT_SALT_ROUNDS",
      "SALT_LENGTH",
      "SALT_SIZE",
      "PRIV_DIR",
    ]) {
      expect(isSecretName(name), name).toBe(false);
      expect(agentEnvironment({ [name]: "12" }), name).toEqual({ [name]: "12" });
    }
  });

  it("still hides a salt setting when the rest of the name is a secret name", () => {
    expect(isSecretName("PASSWORD_SALT_ROUNDS")).toBe(true);
    expect(isSecretName("HMAC_SALT_ROUNDS")).toBe(true);
  });

  it("hides an HMAC setting but does not redact its value", () => {
    expect(isSecretName("HMAC_ALGORITHM")).toBe(true);
    expect(isSecretNamedSetting("HMAC_ALGORITHM")).toBe(true);
    expect(secretValues({ HMAC_ALGORITHM: "sha256-hmac" })).toEqual([]);
  });
});

describe("3.2: XML elements that hold a secret", () => {
  it("redacts the text of a Maven settings.xml password and similar elements", () => {
    const cases: [string, string][] = [
      ["<password>Zq8vLm2pXr7t</password>", `<password>${REDACTED}</password>`],
      [
        "<server><id>central</id><username>deploy</username><password>Zq8vLm2pXr7t</password></server>",
        `<server><id>central</id><username>deploy</username><password>${REDACTED}</password></server>`,
      ],
      ["<passphrase>correct-horse-battery-staple</passphrase>", `<passphrase>${REDACTED}</passphrase>`],
      ["<password>{COQLCE6DU6GtcS5P=}</password>", `<password>${REDACTED}</password>`],
      ["<Password>abc#def!ghi</Password>", `<Password>${REDACTED}</Password>`],
      ['<apiKey env="prod">abcdefghijklmnopqrstuvwxyz</apiKey>', `<apiKey env="prod">${REDACTED}</apiKey>`],
      ["<client_secret>Zq8vLm2pXr7t</client_secret>", `<client_secret>${REDACTED}</client_secret>`],
      ["<m:token>Zq8vLm2pXr7t</m:token>", `<m:token>${REDACTED}</m:token>`],
    ];
    for (const [text, redacted] of cases) {
      expect(redact(text), text).toBe(redacted);
      expect(hasSecretValue(text), text).toBe(true);
    }
  });

  it("keeps placeholders, prose, short text and elements that are not closed by the same element", () => {
    for (const text of [
      "<password>${env.MVN_PASSWORD}</password>",
      "<password>${{ secrets.MAVEN_PASSWORD }}</password>",
      "<password>your password</password>",
      "<password>changeme</password>",
      "<password>********</password>",
      "<password>abc123</password>",
      "<password></password>",
      "<password/>",
      "<password>required</password>",
      "<password>Zq8vLm2pXr7t</passphrase>",
      "<passwordPolicy>Zq8vLm2pXr7t</passwordPolicy>",
      "<tokenizer>Zq8vLm2pXr7t</tokenizer>",
      "<id>Zq8vLm2pXr7t</id>",
    ]) {
      expect(redact(text), text).toBe(text);
      expect(hasSecretValue(text), text).toBe(false);
    }
  });

  it("hides a variable whose value holds a secret element, and redacts only the secret", () => {
    const env = { MAVEN_SETTINGS: "<settings><password>Zq8vLm2pXr7t</password></settings>" };
    expect(hiddenVariableNames(env)).toEqual(["MAVEN_SETTINGS"]);
    expect(secretValues(env)).toEqual(["Zq8vLm2pXr7t"]);
  });
});

describe("3.2: JSON fields that hold a secret, whatever the shape of the string", () => {
  it("redacts lower-case words, letters only and text with symbols", () => {
    const cases: [string, string][] = [
      ['{"password": "correct-horse-battery-staple"}', `{"password": "${REDACTED}"}`],
      ['{"api_key": "abcdefghijklmnopqrstuvwxyz"}', `{"api_key": "${REDACTED}"}`],
      ['{"secret": "abc#def!ghi"}', `{"secret": "${REDACTED}"}`],
      ['{"apiKey": "abcd1234#tail"}', `{"apiKey": "${REDACTED}"}`],
      ['{"token": "p@ss(w0rd)"}', `{"token": "${REDACTED}"}`],
      ['{"passphrase":"alice-secret"}', `{"passphrase":"${REDACTED}"}`],
    ];
    for (const [text, redacted] of cases) {
      expect(redact(text), text).toBe(redacted);
      expect(hasSecretValue(text), text).toBe(true);
    }
  });

  it("keeps placeholders, templates, prose, plain words, short values, dates, versions and paths", () => {
    for (const text of [
      '{"password": ""}',
      '{"password": "changeme"}',
      '{"password": "change-me"}',
      '{"api_key": "<your-key>"}',
      '{"api_key": "<YOUR_API_KEY>"}',
      '{"api_key": "{api_key}"}',
      '{"api_key": "{{api_key}}"}',
      '{"api_key": "${API_KEY}"}',
      '{"api_key": "%API_KEY%"}',
      '{"api_key": "your-api-key-here"}',
      '{"password": "xxxxxxxxxxxx"}',
      '{"password": "at least 12 characters"}',
      '{"auth": "required"}',
      '{"password": "abcdefghijklmnopqrst"}',
      '{"secret": "abc1234"}',
      '{"token": "2026-12-10"}',
      '{"token": "1.3.6.1.5.5.7"}',
      '{"token": "/var/run/secrets/token1"}',
    ]) {
      expect(redact(text), text).toBe(text);
      expect(hasSecretValue(text), text).toBe(false);
    }
  });

  it("finds the secret of a JSON field in a variable with any name", () => {
    expect(secretValues({ APP_CONFIG: '{"password": "correct-horse-battery-staple"}' })).toContain("correct-horse-battery-staple");
  });
});

describe("3.2: a quoted literal with a secret name is redacted whole", () => {
  it("does not stop at a '#' inside the quotes", () => {
    const cases: [string, string][] = [
      ["SECRET_KEY = 'django-insecure-+7@x!k2n#9v'", `SECRET_KEY = '${REDACTED}'`],
      ['SECRET_KEY = "django-insecure-+7@x!k2n#9v"', `SECRET_KEY = "${REDACTED}"`],
      ['export DB_PASSWORD="Zq9v#Lm2pXr7t"', `export DB_PASSWORD="${REDACTED}"`],
      ["password = 'Zq9v#Lm2pXr7t'", `password = '${REDACTED}'`],
      ["{'token': 'aB3dE5#fG7hJ9kL1m'}", `{'token': '${REDACTED}'}`],
      ["  secret_key: 'Zq9v#Lm2pXr7t'  # rotate", `  secret_key: '${REDACTED}'  # rotate`],
      ["connect(password='Zq9v#Lm2pXr7t')", `connect(password='${REDACTED}')`],
    ];
    for (const [text, redacted] of cases) {
      expect(redact(text), text).toBe(redacted);
      expect(hasSecretValue(text), text).toBe(true);
    }
  });

  it("redacts a quoted value of a capitals secret name whatever its shape", () => {
    expect(redact("API_KEY = 'abcdefghijklmnopqrstuvwxyz'")).toBe(`API_KEY = '${REDACTED}'`);
    expect(redact('JWT_SECRET="super-secret-jwt-key"')).toBe(`JWT_SECRET="${REDACTED}"`);
    expect(redact("SECRET_KEY = 'it\\'s-a-s3cret'")).toBe(`SECRET_KEY = '${REDACTED}'`);
  });

  it("keeps placeholders, plain words, settings and code", () => {
    for (const text of [
      "SECRET_KEY = 'change-me-in-production'",
      "SECRET_KEY = 'changeme'",
      "SECRET_KEY = ''",
      'API_KEY="your-api-key"',
      'API_KEY="${API_KEY}"',
      'API_KEY="<your-key>"',
      'DB_PASSWORD="postgres"',
      "TOKEN_URL = 'https://auth.example.com/token#frag'",
      "SERVER_AUTH = '1.3.6.1.5.5.7.3.1'",
      "if PASSWORD == 'abc#def12345':",
      'password="alice-secret"',
      "password = 'must be set'",
      "cache_key = 'user#1234:profile'",
      "API_KEY = 'sk-' + rest",
    ]) {
      expect(redact(text), text).toBe(text);
    }
  });
});

describe("the thirteenth-round rules stay linear on hostile text", () => {
  it("redacts long hostile strings quickly", () => {
    const hostile = [
      `SECRET_KEY = '${"a#".repeat(100_000)}`,
      `SECRET_KEY = "${"\\".repeat(200_000)}`,
      "A='".repeat(50_000),
      `A${" ".repeat(200_000)}`,
      " a = ".repeat(50_000),
      `<password>${"a".repeat(200_000)}`,
      "<password>".repeat(20_000),
      `<password ${"a".repeat(200_000)}`,
      `{"password": "${"a#".repeat(100_000)}"}`,
    ];
    const started = Date.now();
    for (const text of hostile) {
      redactText(text, []);
      hasSecretValue(text);
      secretValues({ X: text });
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
