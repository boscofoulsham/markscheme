// Eighteenth round, review 3.1 and 3.2 (secrets findings of round 17).
// 3.1: a password with "&", "#", ";", ",", a quote, "<", ">" or a bracket in it was not redacted, or only partly, in an
// unquoted config line or assignment (DB_PASSWORD=Xy7kQ&9mVt2Lw was kept, password: Tr0ub4dor&3xyz became ***&3xyz).
// 3.2: aws_session_token = ... and session_token: ... in lower case were kept.
import { describe, expect, it } from "vitest";
import { hasSecretValue, REDACTED, redactText } from "../src/secrets.ts";

/** Redacts with no environment secrets, so only the value rules act. */
const redact = (text: string) => redactText(text, []);

/** Joins two parts at run time, so no whole token-shaped literal is written in this file. */
function fake(prefix: string, rest: string): string {
  return prefix + rest;
}

/** An AWS session token and secret access key, built at run time. */
const SESSION_TOKEN = fake("IQoJb3JpZ2luX2VjEHcaCXVz", "LWVhc3QtMSJHMEUCIQDabc123def456ghi789");
const LONG_SESSION_TOKEN = fake("FwoGZXIvYXdzEJr//////////wEaDOg", "1234567890abcdefghijklmnopqrstuvwxyzABCDEFG");
const SECRET_ACCESS_KEY = fake("wJalrXUtnFEMI/K7MDENG", "&bPxRfiCYEXAMPLEKEY");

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

describe("3.1: a password with a stop character in an unquoted config line or assignment", () => {
  it("redacts the whole password whatever character it holds", () => {
    for (const c of ["&", "#", ";", ",", "'", '"', "<", ">", "(", ")", "[", "]", "{", "}"]) {
      expectRedacted([
        [`password: Xy7kQ${c}9mVt2Lw`, `password: ${REDACTED}`],
        [`DB_PASSWORD=Xy7kQ${c}9mVt2Lw`, `DB_PASSWORD=${REDACTED}`],
      ]);
    }
  });

  it("redacts the reviewer's examples whole, leaving no part of the password", () => {
    expectRedacted([
      ["DB_PASSWORD=Xy7kQ&9mVt2Lw", `DB_PASSWORD=${REDACTED}`],
      ["POSTGRES_PASSWORD: Xy7kQ#9mVt2Lw", `POSTGRES_PASSWORD: ${REDACTED}`],
      ["password = Xy7kQ;9mVt2Lw", `password = ${REDACTED}`],
      ["client_secret: AbC123,dEf456GhI789", `client_secret: ${REDACTED}`],
      ["password: Tr0ub4dor&3xyz", `password: ${REDACTED}`],
      ["db:\n  password: Tr0ub4dor&3", `db:\n  password: ${REDACTED}`],
      [`aws_secret_access_key = ${SECRET_ACCESS_KEY}`, `aws_secret_access_key = ${REDACTED}`],
    ]);
  });

  it("redacts a password=value line whole, though the parameter rule would cut it at the &", () => {
    expectRedacted([
      ["password=Tr0ub4dor&3xyz", `password=${REDACTED}`],
      ["password=abc&def123", `password=${REDACTED}`],
      ["token=ab12CD34&ef56GH78ij90", `token=${REDACTED}`],
    ]);
  });

  it("ends a quoted value at its closing quote", () => {
    expectRedacted([
      ["PASSWORD='Xy7kQ;9mVt2Lw'", `PASSWORD='${REDACTED}'`],
      ['["API_KEY=abc123def456", "B=2"]', `["API_KEY=${REDACTED}", "B=2"]`],
    ]);
  });

  it("leaves out a , ; closing bracket or backtick at the end, as prose and code put one there", () => {
    expectRedacted([
      ["export DB_PASSWORD=Tr0ub4dor&3xyz; npm start", `export DB_PASSWORD=${REDACTED}; npm start`],
      ["Set API_KEY=abc123def456, then run.", `Set API_KEY=${REDACTED}, then run.`],
      ["(API_KEY=abc123def456)", `(API_KEY=${REDACTED})`],
      ["`API_KEY=abc123def456`", `\`API_KEY=${REDACTED}\``],
      ["token: abc123def456;", `token: ${REDACTED};`],
    ]);
  });

  it("finds each assignment when a ; joins them", () => {
    expectRedacted([
      ["A=1;API_KEY=abc123def456", `A=1;API_KEY=${REDACTED}`],
      ["API_KEY=$KEY;DB_PASSWORD=Xy7kQ&9mVt2Lw", `API_KEY=$KEY;DB_PASSWORD=${REDACTED}`],
    ]);
  });

  it("keeps placeholders, templates and values that start with a bracket", () => {
    expectKept([
      "password: <your-password>",
      "password: {api_key_2}",
      "password: [REDACTED]",
      "api_key: ${API_KEY}",
      "API_KEY=$(cat key.txt)",
      'API_KEY="$(cat key.txt)"',
      "password: {{ vault_db_password }}",
      "session_token: changeme",
    ]);
  });

  it("keeps calls and indexes in code, with the bracket closed later on the line", () => {
    expectKept([
      "token = sha256Hex(body)",
      "secret = base64.b64encode(os.urandom(32))",
      "password = hashlib.sha256(raw.encode())",
      "password = bcrypt.hashpw(pw, bcrypt.gensalt())",
      "password = request.form['password']",
      'token = os.getenv("TOKEN", "")',
      "session_token = request.cookies.get('session')",
      "API_KEY = ENV.fetch('API_KEY')",
    ]);
  });

  it("keeps prose and file names, with a ; or , after them", () => {
    expectKept([
      "the password is set in config.yml;",
      "password: see config.yml;",
      "password: config.yml, then restart",
      "token: required, see the docs",
    ]);
  });

  it("stays linear on long hostile text", () => {
    const hostile = [
      ";API_KEY=".repeat(25_000),
      "(API_KEY=".repeat(25_000),
      '"API_KEY='.repeat(25_000),
      `API_KEY=${";".repeat(200_000)}`,
      `password: a${"(".repeat(200_000)}`,
      `password: ${"a;".repeat(100_000)}`,
      `API_KEY=a;${"A".repeat(200_000)}`,
      "\npassword: a&b".repeat(20_000),
    ];
    const started = Date.now();
    for (const text of hostile) redact(text);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("3.2: AWS session tokens in lower case", () => {
  it("redacts aws_session_token and session_token lines", () => {
    expectRedacted([
      [`aws_session_token = ${SESSION_TOKEN}`, `aws_session_token = ${REDACTED}`],
      [`aws_session_token = ${LONG_SESSION_TOKEN}`, `aws_session_token = ${REDACTED}`],
      [`session_token: ${SESSION_TOKEN}`, `session_token: ${REDACTED}`],
      [`sessionToken: "${SESSION_TOKEN}"`, `sessionToken: "${REDACTED}"`],
    ]);
  });

  it("redacts the session token in a credentials file with the other keys", () => {
    const file = `[default]\naws_secret_access_key = ${SECRET_ACCESS_KEY}\naws_session_token = ${SESSION_TOKEN}`;
    expect(redact(file)).toBe(`[default]\naws_secret_access_key = ${REDACTED}\naws_session_token = ${REDACTED}`);
  });

  it("keeps a session token placeholder or variable", () => {
    expectKept(["aws_session_token = $AWS_SESSION_TOKEN", "session_token: <session-token>", "session_token = None"]);
  });
});
