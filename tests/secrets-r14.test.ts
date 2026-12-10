// Fourteenth round, review 3.1 and 3.2 (secrets findings of round 13).
// 3.1: honest text was redacted: list settings such as AUTH_PASSWORD_VALIDATORS and SECRET_KEY_FALLBACKS, JSON token,
// secret and auth fields that hold words, and <apiKey> or <token> text that is words joined by "-".
// 3.2: lower-case keys that end in a password word (db_password, dbPassword) and a <password> whose text sits on its
// own lines were not redacted.
import { describe, expect, it } from "vitest";
import { hasSecretValue, REDACTED, redactText, secretValues } from "../src/secrets.ts";

/** Redacts with no environment secrets, so only the value rules act. */
const redact = (text: string) => redactText(text, []);

/** Joins two parts at run time, so no whole token-shaped literal is written in this file. */
function fake(prefix: string, rest: string): string {
  return prefix + rest;
}

/** A JSON Web Token, built at run time. */
const JWT = fake("eyJhbGciOiJIUzI1NiJ9", ".e30.c2lnbmF0dXJlMTIz");
/** Base64 of "user:pass", as a Docker config.json writes a login. */
const DOCKER_LOGIN = Buffer.from("user:pass").toString("base64");

/** Expects each text to come back unchanged, with no secret found in it. */
function expectKept(texts: readonly string[]): void {
  for (const text of texts) {
    expect(redact(text), text).toBe(text);
    expect(hasSecretValue(text), text).toBe(false);
  }
}

/** Expects each text to be redacted as given, with a secret found in it. */
function expectRedacted(cases: readonly (readonly [string, string])[]): void {
  for (const [text, redacted] of cases) {
    expect(redact(text), text).toBe(redacted);
    expect(hasSecretValue(text), text).toBe(true);
  }
}

describe("3.1: list settings under a secret name", () => {
  it("keeps a class name or a note in a quoted string", () => {
    expectKept([
      'AUTH_PASSWORD_VALIDATORS = "UserAttributeSimilarityValidator"',
      "AUTH_PASSWORD_VALIDATORS = 'MinimumLengthValidator'",
      'SECRET_KEY_FALLBACKS = "old-key-rotation"',
      'PASSWORD_HASHERS = "django.contrib.auth.hashers.ScryptPasswordHasher"',
      'TOKEN_BACKENDS = "rest_framework.authtoken"',
    ]);
  });

  it("still redacts a string that looks like a credential", () => {
    expectRedacted([
      ['SECRET_KEY_FALLBACKS = "django-insecure-x8Kq2mZp7a"', `SECRET_KEY_FALLBACKS = "${REDACTED}"`],
      ["SECRET_KEY_FALLBACKS = 'Zq8v#Lm2pXr7t'", `SECRET_KEY_FALLBACKS = '${REDACTED}'`],
      // A digit makes it look like a credential, as in round 12.
      ['PASSWORD_HASHERS = "django.contrib.auth.hashers.Argon2PasswordHasher"', `PASSWORD_HASHERS = "${REDACTED}"`],
    ]);
  });

  it("still redacts any shape under a name that is not a list setting", () => {
    expectRedacted([
      ['SECRET_KEY = "old-key-rotation"', `SECRET_KEY = "${REDACTED}"`],
      ['DB_PASSWORD = "UserAttributeSimilarityValidator"', `DB_PASSWORD = "${REDACTED}"`],
    ]);
  });
});

describe("3.1: JSON token, secret and auth fields", () => {
  it("keeps words joined by '-' or '_'", () => {
    expectKept([
      '{"token": "next_page_cursor"}',
      '{"token": "remember-to-rotate"}',
      '{"secret": "is-the-sauce"}',
      '{"auth": "oauth2-pkce"}',
      '{"Token": "Next-Page-Cursor"}',
      '{"auth": "api.key.v2"}',
    ]);
  });

  it("still redacts credentials", () => {
    expectRedacted([
      [`{"token": "${JWT}"}`, `{"token": "${REDACTED}"}`],
      [`{"auth": "${DOCKER_LOGIN}"}`, `{"auth": "${REDACTED}"}`],
      ['{"token": "abcdefghijklmnopqrstuvwxyz"}', `{"token": "${REDACTED}"}`],
      ['{"token": "k-0123456789"}', `{"token": "${REDACTED}"}`],
      ['{"secret": "x8$Kq2#mZp"}', `{"secret": "${REDACTED}"}`],
      ['{"secret": "123e4567-e89b-12d3-a456-426614174000"}', `{"secret": "${REDACTED}"}`],
    ]);
  });

  it("still redacts words in a field whose name says it holds a secret", () => {
    expectRedacted([
      ['{"password": "remember-to-rotate"}', `{"password": "${REDACTED}"}`],
      ['{"access_token": "next_page_cursor"}', `{"access_token": "${REDACTED}"}`],
      ['{"apiKey": "abc-def-ghi-jkl"}', `{"apiKey": "${REDACTED}"}`],
      ['{"client_secret": "is-the-sauce"}', `{"client_secret": "${REDACTED}"}`],
    ]);
  });
});

describe("3.1: XML token and apiKey elements", () => {
  it("keeps words and words joined by '-'", () => {
    expectKept([
      "<apiKey>abc-def-ghi-jkl</apiKey>",
      "<token>state-of-the-art</token>",
      "<token>Washington</token>",
      "<secret>top-secret-project</secret>",
      "<access_token>\n  next_page_cursor\n</access_token>",
    ]);
  });

  it("still redacts credentials", () => {
    expectRedacted([
      ["<apiKey>Zq8vLm2pXr7tQ</apiKey>", `<apiKey>${REDACTED}</apiKey>`],
      ["<token>k-0123456789</token>", `<token>${REDACTED}</token>`],
      [`<token>${JWT}</token>`, `<token>${REDACTED}</token>`],
      ["<secret>abc#def!ghi</secret>", `<secret>${REDACTED}</secret>`],
    ]);
  });

  it("still redacts a password element whatever its shape", () => {
    expectRedacted([
      ["<password>correct-horse-battery-staple</password>", `<password>${REDACTED}</password>`],
      ["<passphrase>abc-def-ghi-jkl</passphrase>", `<passphrase>${REDACTED}</passphrase>`],
      ["<m:password>abc-def-ghi-jkl</m:password>", `<m:password>${REDACTED}</m:password>`],
      ["<Password>remember-to-rotate</Password>", `<Password>${REDACTED}</Password>`],
    ]);
  });
});

describe("3.2: lower-case keys that end in a password word", () => {
  it("redacts a quoted credential", () => {
    expectRedacted([
      ['db_password = "x8$Kq2#mZp"', `db_password = "${REDACTED}"`],
      ['dbPassword: "x8$Kq2#mZp"', `dbPassword: "${REDACTED}"`],
      ["admin_pwd = 'x8$Kq2#mZp'", `admin_pwd = '${REDACTED}'`],
      ['pwd = "x8$Kq2#mZp"', `pwd = "${REDACTED}"`],
      ['root_passphrase = "Zq8v#Lm2pXr7t"', `root_passphrase = "${REDACTED}"`],
      ['{"db_password": "x8$Kq2#mZp"}', `{"db_password": "${REDACTED}"}`],
      ['connect(dbPassword="Zq8vLm2pXr7t")', `connect(dbPassword="${REDACTED}")`],
    ]);
  });

  it("redacts an unquoted credential on a config line", () => {
    expectRedacted([
      ["db_password: x8Kq2mZp7a", `db_password: ${REDACTED}`],
      ["  adminPassword = Zq8vLm2pXr7t", `  adminPassword = ${REDACTED}`],
      ["- smtp_pwd: Zq8vLm2pXr7t", `- smtp_pwd: ${REDACTED}`],
    ]);
  });

  it("keeps placeholders, templates, code, paths and other key names", () => {
    expectKept([
      'db_password = "please-change"',
      'dbPassword: "{{ vault_db_password }}"',
      "db_password: ${DB_PASSWORD}",
      'db_password = os.environ["DB_PASSWORD"]',
      "db_password = hashlib.sha256(raw)",
      'pwd = "/home/user/project1"',
      'password_hint = "x8Kq2mZp7a"',
      'password_reset_url = "https://example.com/reset1"',
      'compass = "Zq8vLm2pXr7t"',
    ]);
  });

  it("finds the secret in a variable with any name", () => {
    expect(secretValues({ APP_SETTINGS: 'db_password = "x8$Kq2#mZp"' })).toContain("x8$Kq2#mZp");
  });
});

describe("3.2: a password element whose text sits on its own lines", () => {
  it("redacts the text and keeps the line breaks around it", () => {
    expectRedacted([
      ["<password>\n  Zq8vLm2pXr7t\n</password>", `<password>\n  ${REDACTED}\n</password>`],
      ["<password>\r\n\tcorrect-horse-battery-staple\r\n</password>", `<password>\r\n\t${REDACTED}\r\n</password>`],
      ["<server>\n  <password>\n    hunter2hunter2\n  </password>\n</server>", `<server>\n  <password>\n    ${REDACTED}\n  </password>\n</server>`],
    ]);
  });

  it("keeps a template, an empty element and an element closed by another tag", () => {
    expectKept([
      "<password>\n  ${env.MVN_PASSWORD}\n</password>",
      "<password>\n</password>",
      "<password>\n  Zq8vLm2pXr7t\n</user>",
    ]);
  });
});
