// Sixth round, review S1, S2 and S4.
// S1: the Authorization, credential header, query parameter and JSON field rules redacted placeholders and code
// ("Authorization: Bearer <token>", "token=$TOKEN", {"password": "at least 12 characters"}), so an honest agent that
// passed in `run` failed in the three-job flow. Those rules now redact only values that look like credentials.
// S2: redaction rewrote the suite name, case ids and check ids, which come from the suite file, so rejudge refused an
// honest run. writeResults now keeps them (redactRun).
// S4: secrets the rules missed (OAuth token fields, PGP private keys, Tailscale, DigitalOcean, SendGrid and Grafana
// tokens, TS_AUTHKEY) and a harmless name that was hidden (BUN_TLS_EXTRA_DISTRUSTED_KEYS).
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import {
  agentEnvironment,
  hasSecretValue,
  isHiddenFromAgent,
  isSecretName,
  looksLikeCredential,
  REDACTED,
  redactRun,
  redactText,
  secretValues,
} from "../src/secrets.ts";
import type { CaseResult, RunResult } from "../src/types.ts";

/** Builds a made-up token from two parts, so no secret scanner reads a whole token in this file. */
function fake(prefix: string, rest: string): string {
  return prefix + rest;
}

/** Asserts that redaction keeps each text as it is and finds no secret in it. */
function expectKept(texts: readonly string[]): void {
  for (const text of texts) {
    expect(redactText(text, []), text).toBe(text);
    expect(hasSecretValue(text), text).toBe(false);
    expect(secretValues({ SOME_SETTING: text }), text).toEqual([]);
  }
}

describe("S1: placeholders and code where a credential goes are kept", () => {
  it("keeps the reviewer's docs-agent answer whole, code spans included", () => {
    expectKept([
      "To call the API, send the header `Authorization: Bearer <token>` and set `x-api-key: YOUR_API_KEY`. The password field is required: {\"password\": \"at least 12 characters\"}.",
    ]);
  });

  it("keeps the reviewer's table of examples", () => {
    expectKept([
      'curl -H "Authorization: Bearer $TOKEN"',
      "Bearer ${GITHUB_TOKEN}",
      "headers = {'Authorization': f'Bearer {token}'}",
      "headers: { Authorization: `Bearer ${apiKey}` }",
      "GET /items?token=YOUR_TOKEN&page=2",
      "Authorization: required",
      "authorization = required for all routes",
      "x-api-key is required; api-key: optional",
      "The api-key: is missing",
      '{"auth": "oauth2"}',
      "Authorization: Basic base64(user:pass)",
    ]);
  });

  it("keeps shell, CI and template variables", () => {
    expectKept([
      'curl -H "Authorization: Bearer ${GITHUB_TOKEN}" https://api.github.com/user',
      'curl -H "Authorization: token $GH_TOKEN" https://api.github.com/repos/o/r',
      'curl -H "x-api-key: $ANTHROPIC_API_KEY" https://api.anthropic.com/v1/messages',
      'curl -u "$USER:$PASS" -H "Authorization: Bearer $(gcloud auth print-access-token)" url',
      "Authorization: Bearer ${{ secrets.GITHUB_TOKEN }}",
      "Authorization: Bearer {{token}}",
      "x-api-key: {{api_key}}",
      "set Authorization=Bearer %API_TOKEN% in cmd.exe",
      "https://api.example.com/v1?access_token=${ACCESS_TOKEN}",
      "https://api.example.com/v1?token=%TOKEN%",
      '{"secret": "${{ secrets.MY_SECRET }}"}',
      '{"api_key": "$OPENAI_API_KEY"}',
    ]);
  });

  it("keeps placeholders written as words, angle brackets, x's, stars and dots", () => {
    expectKept([
      "Authorization: Bearer <access_token>",
      "Proxy-Authorization: Basic <credentials>",
      "Authorization: Basic <base64 of user:password>",
      "Authorization: Bearer YOUR_TOKEN_HERE",
      "Authorization: Bearer xxxxxxxxxxxxxxxxxxxx",
      "Authorization: Bearer XXXXXXXX1234",
      "Authorization: Bearer ****************",
      "Authorization: Bearer ...",
      "Authorization: Bearer sk-...",
      "X-API-Key: my-api-key",
      "x-api-key: your-api-key-here",
      "api-key: changeme123",
      "x-api-key: REDACTED",
      "x-api-key: 00000000",
      "Set api_key=<your key> in config.ini",
      "https://api.example.com/v1/items?api_key=<your-api-key>",
      "https://api.nasa.gov/planetary/apod?api_key=DEMO_KEY",
      "[the docs](https://example.com/auth?token=YOUR_TOKEN)",
      "append &sig=<signature> to the URL",
      '"password": "********"',
      '{"token": "<your token>"}',
      '{"access_token": "YOUR_ACCESS_TOKEN", "token_type": "bearer", "expires_in": 3600}',
      '{"api_key": "your-api-key-here"}',
      '{"client_secret": "REDACTED"}',
      '{"refresh_token": "..."}',
      `Authorization: Bearer ${fake("ghp", "_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx")}`,
      `export GITHUB_TOKEN=${fake("ghp", "_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX")}`,
      `OPENAI_API_KEY=${fake("sk-", "proj-xxxxxxxxxxxxxxxxxxxxxxxx1")}`,
    ]);
  });

  it("keeps prose and form field descriptions", () => {
    expectKept([
      "authorization: none",
      "Authorization: optional for public endpoints",
      "The Authorization: header must be sent on every call.",
      "x-api-key: required (see the dashboard)",
      '{"auth": "required", "password": "must be at least 8 characters"}',
      '{"password": "at least 12 characters, with a digit"}',
      '{"secret": "the signing secret from your dashboard"}',
      "Key 'auth': \"must be set\"",
      "Use the max token=4096 setting",
      "password=at least 8 characters",
      "The token= parameter is optional.",
      "the access_token=abc expired",
    ]);
  });

  it("keeps Python, JavaScript, Go and shell code that builds a header", () => {
    expectKept([
      'headers = {"Authorization": f"Bearer {os.environ[\'API_TOKEN\']}"}',
      "headers = {'Authorization': 'Bearer ' + token}",
      "requests.get(url, params={'api_key': api_key})",
      'client = OpenAI(api_key=os.environ["OPENAI_API_KEY"])',
      "client = Anthropic(api_key=api_key)",
      "session.headers.update({'x-api-key': settings.api_key})",
      "fetch(url, { headers: { 'x-api-key': apiKey } })",
      "headers: { Authorization: authHeader }",
      "headers: { Authorization: getAuthHeader() }",
      "headers: { Authorization: accessToken, 'Content-Type': 'application/json' }",
      "headers: { 'x-api-key': process.env.API_KEY }",
      "const config = { Authorization: this.props.authToken };",
      "req.headers['authorization'] = 'Bearer ' + token",
      "axios.get(url, { headers: { Authorization: `Basic ${btoa(`${user}:${pass}`)}` } })",
      'req.Header.Set("Authorization", "Bearer "+token)',
      'Authorization: settings.githubToken',
      "Authorization: XMLHttpRequest",
      'export AUTH_HEADER="Authorization: Bearer $(cat token.txt)"',
    ]);
  });

  it("keeps the closing backtick of a code span and the bracket of a Markdown link after a real credential", () => {
    expect(redactText("send `Authorization: Bearer abc123def456` now", [])).toBe(`send \`Authorization: Bearer ${REDACTED}\` now`);
    expect(redactText("[link](https://h.example/cb?token=abc12345def)", [])).toBe(`[link](https://h.example/cb?token=${REDACTED})`);
    expect(redactText("(x-api-key: 0123abcd4567efgh)", [])).toBe(`(x-api-key: ${REDACTED})`);
    expect(redactText("{Authorization: Zx81kQp02LmN}", [])).toBe(`{Authorization: ${REDACTED}}`);
  });

  it("still redacts credentials after each name, with a digit or random mixed case", () => {
    const cases: [string, string][] = [
      ["Authorization: Bearer abcDEF123ghiJKL456", `Authorization: Bearer ${REDACTED}`],
      ["Authorization: Basic dXNlcjpwYXNz", `Authorization: Basic ${REDACTED}`],
      ["Authorization: AbCdEfGhIjKlMnOp", `Authorization: ${REDACTED}`],
      ['curl -H "x-api-key: 0123abcd4567efgh" url', `curl -H "x-api-key: ${REDACTED}" url`],
      ["x-api-key: hcaikQwErTyUiOpAsDfG", `x-api-key: ${REDACTED}`],
      ["GET /v1?user=me&token=Zx81kQp02LmN&page=2", `GET /v1?user=me&token=${REDACTED}&page=2`],
      ["login with password=hunter2hunter2", `login with password=${REDACTED}`],
      ['{"password": "hunter2hunter2"}', `{"password": "${REDACTED}"}`],
      ['{"password": "p@ss-w0rd!"}', `{"password": "${REDACTED}"}`],
      ['{"token": "aB3dE5fG7hJ9kL1m"}', `{"token": "${REDACTED}"}`],
    ];
    for (const [text, redacted] of cases) {
      expect(redactText(text, []), text).toBe(redacted);
      expect(hasSecretValue(text), text).toBe(true);
    }
  });

  it("aligns the length rule with the one for variables: a credential after its name has 8 or more characters", () => {
    expect(redactText("token=abc1234", [])).toBe("token=abc1234");
    expect(redactText("token=abc12345", [])).toBe(`token=${REDACTED}`);
    expect(redactText("Authorization: Bearer abc1234", [])).toBe("Authorization: Bearer abc1234");
    expect(redactText('{"secret": "abc1234"}', [])).toBe('{"secret": "abc1234"}');
  });
});

describe("looksLikeCredential", () => {
  it("is true for values with a digit, and for random mixed case", () => {
    const long = "aBcDeFgHiJ".repeat(11);
    for (const value of ["hunter2hunter2", "k-0123456789", "dXNlcjpwYXNz", "AbCdEfGhIjKlMnOp", "p@ss-w0rd", "s3cr3tpassw0rd", "abc12345", "Zm9vOmJhcg==", long]) {
      expect(looksLikeCredential(value), value).toBe(true);
    }
  });

  it("is false for words, names in code, placeholders, short values and values with spaces or brackets", () => {
    const values = [
      "required", "optional", "postgres", "password", "authHeader", "getAccessToken", "XMLHttpRequest", "userID",
      "process.env.API_KEY", "settings.githubToken", "self.auth_header", "this.props.authToken", "api-token",
      "Api-Token", "YOUR_API_KEY", "your-token-here", "MY_TOKEN", "paste_key_here", "$TOKEN", "$1abcdefgh", "%TOKEN%",
      "xxxxxxxx1", "XXXX1234abcd", "********", "...12345", "12345…", "REDACTED123", "redacted-0001", "changeme123",
      "change_me_42", "00000000", "aaaaaaaa", "abc123", "", "at least 12 characters", "base64(user:pass)", "<token123>",
      "{token123}", "`Bearer123`", "[abc12345]", "tab\there1",
    ];
    for (const value of values) expect(looksLikeCredential(value), value).toBe(false);
  });
});

describe("bare Bearer and known token formats skip placeholders", () => {
  it("keeps a bare Bearer of x's or stars, and redacts a real one", () => {
    expectKept(["Bearer xxxxxxxxxxxxxxxx1234", "Bearer ****************1234"]);
    expect(redactText("Bearer abcdefghijklmnop1", [])).toBe(`Bearer ${REDACTED}`);
  });
});

describe("S1: a secret variable set to a published default password", () => {
  it("is hidden from the agent, but its value is not redacted from ordinary text", () => {
    for (const [name, value] of [["POSTGRES_PASSWORD", "postgres"], ["DB_PASSWORD", "password"], ["ADMIN_PASSWORD", "changeme"], ["PGPASSWORD", "mysecretpassword"]] as const) {
      expect(isHiddenFromAgent(name, value), name).toBe(true);
      expect(agentEnvironment({ [name]: value, PATH: "/bin" }), name).toEqual({ PATH: "/bin" });
      expect(secretValues({ [name]: value }), name).toEqual([]);
    }
    const secrets = secretValues({ POSTGRES_PASSWORD: "postgres" });
    expect(redactText("Use the postgres image and connect to the postgres database.", secrets)).toBe("Use the postgres image and connect to the postgres database.");
  });

  it("still redacts any other value of a secret name that is not one plain word (round 10 keeps plain words)", () => {
    expect(secretValues({ DB_PASSWORD: "analytics42" })).toEqual(["analytics42"]);
    expect(secretValues({ POSTGRES_PASSWORD: "Postgres-1" })).toEqual(["Postgres-1"]);
    expect(redactText("Use the analytics42 schema", secretValues({ DB_PASSWORD: "analytics42" }))).toBe(`Use the ${REDACTED} schema`);
  });

  it("still redacts the password of a URL, whatever it is", () => {
    expect(redactText("postgres://postgres:postgres@localhost:5432/app", [])).toBe(`postgres://postgres:${REDACTED}@localhost:5432/app`);
  });
});

/** A run with one case of two attempts, whose names hold "analytics42", the value of DB_PASSWORD below. */
function runWithNames(): RunResult {
  const check = (attempt: number, kind: string, index: number) => ({
    id: `case:analytics42-setup/${kind}#${index}@${attempt}`,
    kind,
    status: "pass" as const,
    score: 1,
    weight: 1,
    judged: false,
    message: "found analytics42 in the output",
    details: { attempt, seen: "analytics42" },
  });
  const trace = (attempt: number) => [`.markscheme/traces/analytics42-setup-0123456789ab/${attempt}/analytics42.jsonl`];
  const c: CaseResult = {
    caseId: "analytics42-setup",
    input: "Which analytics42 database?",
    output: "Connected to analytics42.",
    exitCode: 0,
    durationMs: 5,
    checks: [check(1, "contains", 0), check(1, "tool-called", 1), check(2, "contains", 0), check(2, "tool-called", 1)],
    attempts: [1, 2].map((attempt) => ({ attempt, output: "Connected to analytics42.", exitCode: 0, durationMs: 5, score: 1, passed: true, traceFiles: trace(attempt) })),
    traceFiles: [...trace(1), ...trace(2)],
  };
  return {
    schema: "markscheme.run/v1",
    suite: "analytics42-helper",
    startedAt: "2026-12-10T00:00:00.000Z",
    finishedAt: "2026-12-10T00:00:01.000Z",
    harnessVersion: "test",
    judge: { id: null, available: false },
    threshold: 1,
    passed: true,
    failureReasons: ["analytics42-setup failed"],
    summary: { deterministic: 1, judged: null, overall: 1, counts: { pass: 4, fail: 0, skipped: 0, error: 0 }, judgeSkipped: 0 },
    cases: [c],
  };
}

describe("S2: redactRun keeps the names that come from the suite file and the runner", () => {
  const secrets = secretValues({ DB_PASSWORD: "analytics42" });

  it("keeps the suite name, case id, check ids, check kinds and the trace folders, and redacts the file names the agent chose", () => {
    const raw = runWithNames();
    const run = redactRun(raw, secrets);
    expect(run.suite).toBe("analytics42-helper");
    const c = run.cases[0] as CaseResult;
    expect(c.caseId).toBe("analytics42-setup");
    expect(c.checks.map((ch) => [ch.id, ch.kind])).toEqual(raw.cases[0]?.checks.map((ch) => [ch.id, ch.kind]));
    const agentFile = (attempt: number) => `.markscheme/traces/analytics42-setup-0123456789ab/${attempt}/${REDACTED}.jsonl`;
    expect(c.traceFiles).toEqual([agentFile(1), agentFile(2)]);
    expect(c.attempts?.map((a) => a.traceFiles)).toEqual([[agentFile(1)], [agentFile(2)]]);
  });

  it("redacts outputs, inputs, messages, details and failure reasons", () => {
    const run = redactRun(runWithNames(), secrets);
    const c = run.cases[0] as CaseResult;
    expect(c.output).toBe(`Connected to ${REDACTED}.`);
    expect(c.input).toBe(`Which ${REDACTED} database?`);
    expect(c.attempts?.map((a) => a.output)).toEqual([`Connected to ${REDACTED}.`, `Connected to ${REDACTED}.`]);
    expect(c.checks.map((ch) => ch.message)).toEqual(Array(4).fill(`found ${REDACTED} in the output`));
    expect(c.checks[0]?.details).toEqual({ attempt: 1, seen: REDACTED });
    expect(run.failureReasons).toEqual([`${REDACTED}-setup failed`]);
  });

  it("does not change the run it was given, and keeps a case with no attempts or trace files as it is", () => {
    const raw = runWithNames();
    const before = JSON.stringify(raw);
    redactRun(raw, secrets);
    expect(JSON.stringify(raw)).toBe(before);
    const plain = runWithNames();
    const only = plain.cases[0] as CaseResult;
    delete only.attempts;
    delete only.traceFiles;
    const c = redactRun(plain, secrets).cases[0] as CaseResult;
    expect("attempts" in c).toBe(false);
    expect("traceFiles" in c).toBe(false);
    expect(Object.keys(c)).toEqual(Object.keys(only));
  });
});

describe("S2: run --defer-judge with a secret that is part of the suite's names, then rejudge in a fresh folder", () => {
  const SUITE = `version: 2
name: analytics42-helper
threshold: 1
run:
  command: node agent.mjs
cases:
  - id: analytics42-setup
    input: Which database?
    assert:
      - { type: contains, value: warehouse }
      - { type: tool-called, value: lookup_db }
`;
  const AGENT = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const span = { name: "execute_tool lookup_db", trace_id: "5d1e2f3a4b5c6d7e8f9a0b1c2d3e4f50", span_id: "0a1b2c3d4e5f6071",
  attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_db" } };
writeFileSync(join(process.env.MARKSCHEME_TRACES_DIR, "agent.jsonl"), JSON.stringify(span) + "\\n");
process.stdout.write("Connected to the analytics42 warehouse.\\n");
`;

  function capture(cwd: string, env: Record<string, string>) {
    const out: string[] = [];
    return { io: { stdout: (t: string) => void out.push(t), stderr: () => {}, env, cwd }, out: () => out.join("") };
  }

  it("stores the names unredacted and the output redacted, and rejudge accepts the run", async () => {
    const evalDir = mkdtempSync(join(tmpdir(), "ms-r6-eval-"));
    writeFileSync(join(evalDir, "agent.mjs"), AGENT);
    writeFileSync(join(evalDir, "markscheme.yml"), SUITE);
    const ran = capture(evalDir, { DB_PASSWORD: "analytics42" });
    expect(await main(["run", "--defer-judge", "--out", ".markscheme"], ran.io)).toBe(0);
    expect(ran.out()).toContain("markscheme: analytics42-helper: 100%");

    const stored = JSON.parse(readFileSync(join(evalDir, ".markscheme", "results.json"), "utf8")) as RunResult;
    const c = stored.cases[0] as CaseResult;
    expect(stored.suite).toBe("analytics42-helper");
    expect(c.caseId).toBe("analytics42-setup");
    expect(c.checks.map((ch) => ch.id)).toEqual(["case:analytics42-setup/contains#0", "case:analytics42-setup/tool-called#1"]);
    expect(c.traceFiles).toHaveLength(1);
    expect(c.traceFiles?.[0]).toMatch(/^\.markscheme\/traces\/analytics42-setup-[0-9a-f]{12}\/1\/agent\.jsonl$/);
    expect(c.output).toBe(`Connected to the ${REDACTED} warehouse.\n`);

    // The judge job gets the suite file and the eval job's .markscheme folder, and no DB_PASSWORD.
    const judgeDir = mkdtempSync(join(tmpdir(), "ms-r6-judge-"));
    writeFileSync(join(judgeDir, "markscheme.yml"), SUITE);
    cpSync(join(evalDir, ".markscheme"), join(judgeDir, ".markscheme"), { recursive: true });
    const judged = capture(judgeDir, {});
    const code = await main(["rejudge", "--results", ".markscheme/results.json", "--out", "judged", "--judge", "none"], judged.io);
    expect(judged.out()).toContain("markscheme: analytics42-helper: 100% (threshold 100%) PASSED");
    expect(code).toBe(0);
    const rejudged = JSON.parse(readFileSync(join(judgeDir, "judged", "results.json"), "utf8")) as RunResult;
    expect(rejudged.cases[0]?.checks.map((ch) => ch.status)).toEqual(["pass", "pass"]);
  });
});

describe("S4: secret JSON fields of an OAuth token response and API settings", () => {
  it("redacts each field when its value looks like a credential, in any letter case and with or without _", () => {
    const fields = ["access_token", "refresh_token", "id_token", "token", "api_key", "apikey", "apiKey", "secret", "client_secret", "clientSecret", "accessToken", "Refresh_Token"];
    for (const field of fields) {
      expect(redactText(`{"${field}": "aB3dE5fG7hJ9kL1m", "n": 1}`, []), field).toBe(`{"${field}": "${REDACTED}", "n": 1}`);
      expect(hasSecretValue(`{"${field}":"aB3dE5fG7hJ9kL1m"}`), field).toBe(true);
    }
  });

  it("redacts an OAuth token response printed by an agent and keeps its other fields", () => {
    const response = `{"access_token":"${fake("ya29", ".a0AfH6SMBx1234567890abcdef")}","expires_in":3599,"refresh_token":"${fake("1//", "0gAbCdEf123456")}","scope":"openid","token_type":"Bearer","id_token":"opaque-0123456789"}`;
    expect(redactText(response, [])).toBe(`{"access_token":"${REDACTED}","expires_in":3599,"refresh_token":"${REDACTED}","scope":"openid","token_type":"Bearer","id_token":"${REDACTED}"}`);
  });

  it("keeps fields whose names only contain the words, and token types", () => {
    expectKept(['{"token_type": "Bearer1234"}', '{"secret_name": "prod-db-01"}', '{"api_key_id": "key-0123456789"}', '{"max_tokens": "4096abcd"}', '{"tokenizer": "cl100k_base"}']);
  });
});

describe("S4: OpenPGP private key blocks", () => {
  it("redacts the body of an armoured private key and keeps the armour lines", () => {
    const begin = fake("-----BEGIN PGP PRIVATE", " KEY BLOCK-----");
    const end = fake("-----END PGP PRIVATE", " KEY BLOCK-----");
    const block = `${begin}\nVersion: GnuPG v2\n\nlQOYBGNh0123456789abcdefABCDEF\n=AbCd\n${end}`;
    expect(redactText(`key:\n${block}\nend`, [])).toBe(`key:\n${begin}${REDACTED}${end}\nend`);
    expect(isHiddenFromAgent("SIGNING_MATERIAL", block)).toBe(true);
  });

  it("keeps a public key block", () => {
    expectKept(["-----BEGIN PGP PUBLIC KEY BLOCK-----\nmQINBGNh0123\n-----END PGP PUBLIC KEY BLOCK-----"]);
  });
});

describe("S4: Tailscale, DigitalOcean, SendGrid and Grafana token formats", () => {
  const HEX64 = "0123456789abcdef".repeat(4);
  const TOKENS = [
    fake("tskey", "-auth-kABCDEF1CNTRL-abcdefghijklmnopqrstuvwxyz0123"),
    fake("tskey", "-api-k0123456789ABCDEF-abcdefghijklmnop"),
    fake("tskey", "-client-kAbCd0123CNTRL-0123456789abcdefghij"),
    fake("dop", `_v1_${HEX64}`),
    fake("doo", `_v1_${HEX64}`),
    fake("dor", `_v1_${HEX64}`),
    fake("SG", ".abcdefghijklmnopqrstuv.abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"),
    fake("glsa", "_abcdefghijklmnopqrstuvwxyz012345_abcdef12"),
    fake("glc", "_eyJvIjoiMTIzNDU2IiwibiI6InN0YWNrLTEyMzQ1Ni1obS1yZWFkIiwiayI6IjAxMjM0NTY3ODkiLCJtIjp7InIiOiJ1cyJ9fQ=="),
  ];

  it("redacts each whole token in text, a value or a JSON string", () => {
    for (const token of TOKENS) {
      expect(redactText(`the key is ${token} ok`, []), token).toBe(`the key is ${REDACTED} ok`);
      expect(redactText(`{"k":"${token}"}`, []), token).toBe(`{"k":"${REDACTED}"}`);
      expect(isHiddenFromAgent("SOME_SETTING", token), token).toBe(true);
      // A token with "=" padding also comes percent-encoded (eleventh round, review 3.1).
      expect(secretValues({ SOME_SETTING: `prefix ${token}` }), token).toEqual(token.endsWith("=") ? [token.replaceAll("=", "%3D"), token] : [token]);
    }
  });

  it("keeps words that start the same way and tokens too short to be real", () => {
    expectKept([
      "tskey-auth-short", "tskey-", "the tskey-auth- prefix", fake("dop", "_v1_0123abcd"), fake("dop", `_v1_${"g".repeat(64)}`), fake("dop", `_v2_${HEX64}`),
      "SG.short.key", "SG.abc", fake("glsa", "_short_abcdef12"), fake("glsa", "_abcdefghijklmnopqrstuvwxyz012345_ghijklmn"), "glc_short", fake("myglc", "_abcdefghijklmnopqrstuvwxyz0123456789"),
    ]);
  });
});

describe("S4: Tailscale's variables are hidden; Bun's distrusted key fingerprints are not", () => {
  it("hides TS_AUTHKEY, TAILSCALE_AUTHKEY and AUTHKEY, and redacts their values", () => {
    for (const name of ["TS_AUTHKEY", "TAILSCALE_AUTHKEY", "AUTHKEY", "ts_authkey", "TS_AUTHKEY_2"]) {
      expect(isSecretName(name), name).toBe(true);
      expect(secretValues({ [name]: "value-long-enough" }), name).toEqual(["value-long-enough"]);
    }
    expect(isSecretName("AUTHKEYS_DIR")).toBe(false);
  });

  it("keeps BUN_TLS_EXTRA_DISTRUSTED_KEYS: SHA-256 fingerprints of public keys TLS refuses, which are public", () => {
    const fingerprints = `${"376a1a70".repeat(8)},${"ece28e35".repeat(8)}`;
    expect(isSecretName("BUN_TLS_EXTRA_DISTRUSTED_KEYS")).toBe(false);
    expect(isHiddenFromAgent("BUN_TLS_EXTRA_DISTRUSTED_KEYS", fingerprints)).toBe(false);
    expect(agentEnvironment({ BUN_TLS_EXTRA_DISTRUSTED_KEYS: fingerprints })).toEqual({ BUN_TLS_EXTRA_DISTRUSTED_KEYS: fingerprints });
    expect(secretValues({ BUN_TLS_EXTRA_DISTRUSTED_KEYS: fingerprints })).toEqual([]);
  });

  it("still hides other KEYS names and a secret after DISTRUSTED_KEYS", () => {
    for (const name of ["API_KEYS", "SSH_KEYS", "TRUSTED_KEYS", "DISTRUSTED_KEYS_API_KEY", "DISTRUSTED_KEYS_TOKEN"]) expect(isSecretName(name), name).toBe(true);
  });
});

describe("the sixth-round rules stay linear on hostile text", () => {
  it("redacts long hostile strings quickly", () => {
    const hostile = [
      `Authorization: ${"aB".repeat(100_000)}`,
      `Authorization: a${"A".repeat(200_000)}b`,
      `x-api-key: ${"aBc.".repeat(50_000)}`,
      `x-api-key: ${"Ab-".repeat(60_000)}`,
      `token=${"x".repeat(200_000)}`,
      `token=$${"A".repeat(200_000)}`,
      `token=${"ab".repeat(100_000)}_here`,
      `{"token": "${"aB ".repeat(60_000)}"}`,
      `{"access_token": "${"a".repeat(200_000)}`,
      '{"token":"'.repeat(20_000),
      `tskey-${"a".repeat(200_000)}`,
      `tskey-a-${"-".repeat(200_000)}`,
      "tskey-a-".repeat(25_000),
      `dop_v1_${"a".repeat(200_000)}`,
      "SG.".repeat(60_000),
      `SG.${"a".repeat(200_000)}`,
      `glsa_${"a".repeat(200_000)}`,
      `glc_${"A".repeat(200_000)}`,
      `${fake("-----BEGIN PGP PRIVATE", " KEY BLOCK-----")}${"-".repeat(200_000)}`,
      fake("-----BEGIN PGP PRIVATE", " KEY BLOCK-----a").repeat(5_000),
      "Authorization: Bearer <".repeat(10_000),
      `Bearer ${"x".repeat(200_000)}1`,
    ];
    const started = Date.now();
    for (const text of hostile) {
      redactText(text, []);
      hasSecretValue(text);
      secretValues({ X: text });
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("decides long hostile values quickly", () => {
    const values = [`a${"A".repeat(99)}`, `${"aB".repeat(50)}`, `${"a".repeat(98)}Ab`, `${"Abc".repeat(33)}x`, "aB".repeat(100_000), `${"A".repeat(200_000)}b`];
    const started = Date.now();
    for (let i = 0; i < 200; i++) for (const value of values) looksLikeCredential(value);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
