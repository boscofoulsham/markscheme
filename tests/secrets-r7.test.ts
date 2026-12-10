// Seventh round, review 3.1 to 3.4.
// 3.1: a variable whose name looks secret but whose value is a setting (TOKEN_URL, COOKIE_DOMAIN,
// PASSWORD_MIN_LENGTH, PUBLIC_KEY) had its whole value redacted everywhere, so an honest output that named the domain
// changed and rejudge turned its passes into errors. Such names are still hidden from the agent, but their whole
// value is no longer redacted (isSecretNamedSetting).
// 3.2: a date or a path after token=, sig= or pwd= was taken for a credential.
// 3.3: NAME=value and YAML or INI lines with a secret were found only when the value was in the environment.
// 3.4: trace file names the agent chose were stored unredacted, and a comment said they came from the suite.
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import {
  agentEnvironment,
  hasSecretValue,
  hiddenVariableNames,
  isHiddenFromAgent,
  isSecretName,
  isSecretNamedSetting,
  looksLikeCredential,
  REDACTED,
  redactRun,
  redactText,
  redactTracePath,
  secretValues,
} from "../src/secrets.ts";
import type { CaseResult, RunResult } from "../src/types.ts";

/** Builds a made-up token from two parts, so no secret scanner reads a whole token in this file. */
function fake(prefix: string, rest: string): string {
  return prefix + rest;
}

const GHP = fake("ghp", "_aB3dE5fG7hJ9kL1mN0pQ2rS4tU6vW8xY0zA2");

describe("3.1: secret-looking names whose values are settings", () => {
  /** Each setting word, after a word that makes the name look secret. */
  const SETTING_WORD_NAMES = [
    "TOKEN_URL", "OAUTH_TOKEN_URI", "TOKEN_ENDPOINT", "COOKIE_HOST", "COOKIE_DOMAIN", "PRIVATE_KEY_PATH", "PASSWORD_FILE",
    "CREDENTIALS_DIR", "SIGNING_KEY_ID", "DB_SECRET_ARN", "CSRF_COOKIE_NAME", "SERVICE_ACCOUNT_EMAIL", "PASSWORD_MIN_LENGTH",
    "SECRET_LEN", "TOKEN_SIZE", "TOKEN_TTL", "MAX_COOKIE_AGE", "TOKEN_EXPIRY", "TOKEN_TIMEOUT", "PASSWORD_RETRY_COUNT",
    "PASSWORD_MIN", "PASSWORD_MAX", "COOKIE_ENABLED", "SECRET_MODE", "TOKEN_TYPE", "TOKEN_ALGORITHM", "API_KEY_HEADER",
    "TOKEN_PREFIX", "SECRETS_MANAGER_REGION", "SECRET_VERSION", "SECRET_NAME", "SECRET_PATH_NAME", "token_url",
  ];
  /** Public material under a secret-looking name. */
  const PUBLIC_NAMES = ["PUBLIC_KEY", "JWT_PUBLIC_KEY", "STRIPE_PUBLISHABLE_KEY", "SIGNING_KEY_CERT", "TOKEN_CERTIFICATE", "TOKEN_CA", "SSH_KEY_FINGERPRINT"];
  /** Secret names whose whole value is still redacted, among them names that end in a setting word that can hold the secret. */
  const STILL_SECRET = [
    "API_KEY", "DB_PASSWORD", "SESSION_SECRET", "SECRET_KEY_BASE", "TOKEN_SECRET_URL", "SECRET_URL", "VAULT_SECRET_ID",
    "CLIENT_SECRET_URI", "SLACK_WEBHOOK_URL", "WEBHOOK_ENDPOINT", "WEBHOOK_SECRET_PATH", "COOKIE_HEADER", "AUTHORIZATION_HEADER",
    "GITHUB_TOKEN", "SENTRY_DSN", "PRIVATE_KEY", "PUBLIC_KEY_PASSPHRASE", "TOKEN_URL_SECRET", "URL_TOKEN",
  ];
  const VALUE = "value-long-enough-to-redact";

  it.each([...SETTING_WORD_NAMES, ...PUBLIC_NAMES])("hides %s from the agent but does not redact its whole value", (name) => {
    expect(isSecretName(name)).toBe(true);
    expect(isSecretNamedSetting(name)).toBe(true);
    expect(isHiddenFromAgent(name, VALUE)).toBe(true);
    expect(agentEnvironment({ [name]: VALUE, PATH: "/bin" })).toEqual({ PATH: "/bin" });
    expect(hiddenVariableNames({ [name]: VALUE })).toEqual([name]);
    expect(secretValues({ [name]: VALUE })).toEqual([]);
  });

  it.each(STILL_SECRET)("still redacts the whole value of %s", (name) => {
    expect(isSecretName(name)).toBe(true);
    expect(isSecretNamedSetting(name)).toBe(false);
    expect(secretValues({ [name]: VALUE })).toEqual([VALUE]);
  });

  it("is false for names that do not look secret, whatever their last word", () => {
    for (const name of ["DATABASE_URL", "PATH", "SERVICE_NAME", "AWS_REGION", "AZURE_CLIENT_ID", "KEY_VAULT_NAME"]) expect(isSecretNamedSetting(name), name).toBe(false);
  });

  it("keeps the review's settings in ordinary text and still redacts a secret their values hold", () => {
    const env = {
      TOKEN_URL: "https://auth.example.com/oauth/token",
      COOKIE_DOMAIN: "example.com",
      PASSWORD_MIN_LENGTH: "12",
      PUBLIC_KEY: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOk",
      SIGNING_KEY_ID: "key-2026-12-a",
      CSRF_COOKIE_NAME: "csrftoken",
      PASSWORD_RESET_URL: "https://u:hunter2hunter2@example.com/reset",
      SESSION_SECRET: "s3ss10n-s3cr3t-value",
    };
    const secrets = secretValues(env);
    expect(secrets).toEqual(["s3ss10n-s3cr3t-value", "hunter2hunter2"]);
    const text = "Log in at https://auth.example.com/oauth/token on example.com with key key-2026-12-a, csrftoken and ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOk.";
    expect(redactText(text, secrets)).toBe(text);
    expect(redactText(`reset at ${env.PASSWORD_RESET_URL}, session ${env.SESSION_SECRET}`, secrets)).toBe(`reset at https://u:${REDACTED}@example.com/reset, session ${REDACTED}`);
  });

  it("still redacts a token shape under a setting name, such as an AWS access key id", () => {
    const keyId = fake("AKIA", "IOSFODNN7EXAMPLE");
    expect(isSecretNamedSetting("AWS_ACCESS_KEY_ID")).toBe(true);
    expect(secretValues({ AWS_ACCESS_KEY_ID: keyId })).toEqual([keyId]);
  });
});

describe("3.2: dates, times and paths are not credentials", () => {
  it.each([
    ["The token=2024-12-10 was used", "The token=2024-12-10 was used"],
    ["?sig=2026-01-01", "?sig=2026-01-01"],
    ["pwd=/home/user/project1", "pwd=/home/user/project1"],
    ["token=2026-12-10T09:30:00Z", "token=2026-12-10T09:30:00Z"],
    ["&token=2026-12-10T09%3A30%3A00.123%2B01%3A00", "&token=2026-12-10T09%3A30%3A00.123%2B01%3A00"],
    ["secret=09:30:00.5", "secret=09:30:00.5"],
    ["password=~/.config/app/pass1", "password=~/.config/app/pass1"],
    ["pwd=../build/out2", "pwd=../build/out2"],
    ["pwd=C:\\Users\\Sam\\Project2", "pwd=C:\\Users\\Sam\\Project2"],
    ['{"token": "/var/run/secrets/token1"}', '{"token": "/var/run/secrets/token1"}'],
  ])("keeps %s", (text, kept) => {
    expect(redactText(text, [])).toBe(kept);
  });

  it("still takes credentials for credentials, including base64 that starts with / and a date inside a longer value", () => {
    for (const value of ["/9j/4AAQSkZJRgABAQ", "/aB3dE5/fG7hJ9kL", "2026-12-10Tx7Kq9", "hunter2hunter2", "20261210abcdef"]) expect(looksLikeCredential(value), value).toBe(true);
    expect(redactText("token=/9j/4AAQSkZJRgABAQ", [])).toBe(`token=${REDACTED}`);
  });

  it.each(["2026-12-10", "2026-12-10T09:30:00Z", "2026-12-10T09:30+0100", "09:30:00", "/home/user/project1", "/Users/Sam/Documents", "~/.ssh/known_hosts", "./node_modules/@types/node"])(
    "looksLikeCredential is false for %s",
    (value) => {
      expect(looksLikeCredential(value)).toBe(false);
    },
  );
});

describe("3.3: secrets set in a shell, a .env file or a config file", () => {
  it.each([
    ["export API_KEY=abc123def456", `export API_KEY=${REDACTED}`],
    ["PGPASSWORD=Secr3tPass psql -h db", `PGPASSWORD=${REDACTED} psql -h db`],
    ["services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: Secr3tPass\n", `services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: ${REDACTED}\n`],
    ['- "SESSION_SECRET=s3ss10n-s3cr3t"', `- "SESSION_SECRET=${REDACTED}"`],
    ["Run `DB_PASSWORD=Secr3tPass npm start`.", `Run \`DB_PASSWORD=${REDACTED} npm start\`.`],
    ["client_secret: Abc12345678", `client_secret: ${REDACTED}`],
    [`[default]\naws_secret_access_key = ${fake("wJalrXUtnFEMI", "/K7MDENG/bPxRfiCYEXAMPLEKEY")}\n`, `[default]\naws_secret_access_key = ${REDACTED}\n`],
    ["auth:\n  - Password: 'Hunter2hunter2'\n", `auth:\n  - Password: '${REDACTED}'\n`],
    ['token = "aB3dE5fG7hJ9kL1m"', `token = "${REDACTED}"`],
  ])("redacts the value in %j", (text, printed) => {
    expect(redactText(text, [])).toBe(printed);
    expect(hasSecretValue(text)).toBe(true);
  });

  it.each([
    "TOKEN_URL=https://auth.example.com/oauth/token",
    "COOKIE_DOMAIN=example.com",
    "PASSWORD_MIN_LENGTH=12",
    "API_KEY=$API_KEY",
    "API_KEY=${API_KEY}",
    "DB_PASSWORD=postgres",
    "API_KEY=your_api_key_here",
    "NODE_ENV=production2",
    "NOTE: Version12 is out",
    "  - key: linux-node-abc123",
    "cache_key: user-123456",
    "password: at least 12 characters",
    "max_tokens: 4096",
    "the password: hunter2hunter2 was in prose",
    "Database: TOKEN_URL: https://a.example/b1",
  ])("keeps %j", (text) => {
    expect(redactText(text, [])).toBe(text);
  });
});

describe("3.4: trace file names the agent chose", () => {
  const secrets = secretValues({ DB_PASSWORD: "analytics42" });

  it("redacts what follows the per-attempt trace folder and keeps the folders", () => {
    expect(redactTracePath(".markscheme/traces/analytics42-setup-0123456789ab/1/analytics42.jsonl", secrets)).toBe(
      `.markscheme/traces/analytics42-setup-0123456789ab/1/${REDACTED}.jsonl`,
    );
    expect(redactTracePath(`traces/c-0123456789ab/2/sub/${GHP}.jsonl`, [])).toBe(`traces/c-0123456789ab/2/sub/${REDACTED}.jsonl`);
    expect(redactTracePath(".markscheme\\traces\\analytics42-0123456789ab\\1\\analytics42.jsonl", secrets)).toBe(
      `.markscheme\\traces\\analytics42-0123456789ab\\1\\${REDACTED}.jsonl`,
    );
  });

  it("keeps a path the suite gives and an agent file name with no secret in it", () => {
    expect(redactTracePath("logs/analytics42.jsonl", secrets)).toBe("logs/analytics42.jsonl");
    expect(redactTracePath("traces/analytics42.jsonl", secrets)).toBe("traces/analytics42.jsonl");
    expect(redactTracePath(".markscheme/traces/analytics42-setup-0123456789ab/1/agent.jsonl", secrets)).toBe(".markscheme/traces/analytics42-setup-0123456789ab/1/agent.jsonl");
  });

  it("redactRun redacts agent file names in the case and in each attempt, and keeps the suite's", () => {
    const suiteFile = "logs/analytics42.jsonl";
    const agentFile = ".markscheme/traces/analytics42-setup-0123456789ab/1/analytics42.jsonl";
    const c: CaseResult = {
      caseId: "analytics42-setup",
      output: "ok",
      exitCode: 0,
      durationMs: 1,
      checks: [],
      attempts: [{ attempt: 1, output: "ok", exitCode: 0, durationMs: 1, score: null, passed: true, traceFiles: [suiteFile, agentFile] }],
      traceFiles: [suiteFile, agentFile],
    };
    const run = { suite: "analytics42-helper", cases: [c] } as unknown as RunResult;
    const out = redactRun(run, secrets).cases[0] as CaseResult;
    const stored = [suiteFile, `.markscheme/traces/analytics42-setup-0123456789ab/1/${REDACTED}.jsonl`];
    expect(out.traceFiles).toEqual(stored);
    expect(out.attempts?.[0]?.traceFiles).toEqual(stored);
  });
});

function capture(cwd: string, env: Record<string, string>) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env, cwd },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

/**
 * Runs the suite in a new folder with `env`, then rejudges the stored results in a second new folder with no
 * secrets, as the judge job does: the suite file, and the run's out folder copied beside it.
 */
async function runThenRejudge(suite: string, agent: string, env: Record<string, string>) {
  const evalDir = mkdtempSync(join(tmpdir(), "ms-r7-eval-"));
  writeFileSync(join(evalDir, "agent.mjs"), agent);
  writeFileSync(join(evalDir, "markscheme.yml"), suite);
  const ran = capture(evalDir, env);
  const runCode = await main(["run", "--defer-judge", "--out", "out"], ran.io);
  const judgeDir = mkdtempSync(join(tmpdir(), "ms-r7-judge-"));
  writeFileSync(join(judgeDir, "markscheme.yml"), suite);
  cpSync(join(evalDir, "out"), join(judgeDir, "out"), { recursive: true });
  const judged = capture(judgeDir, {});
  const rejudgeCode = await main(["rejudge", "--results", "out/results.json", "--out", "rj", "--judge", "none"], judged.io);
  return {
    ran,
    runCode,
    stored: JSON.parse(readFileSync(join(evalDir, "out", "results.json"), "utf8")) as RunResult,
    judged,
    rejudgeCode,
    rejudged: JSON.parse(readFileSync(join(judgeDir, "rj", "results.json"), "utf8")) as RunResult,
  };
}

describe("3.1: run then rejudge in a fresh folder with the review's environment", () => {
  const SUITE = `name: login-helper
threshold: 1
run:
  command: node agent.mjs
cases:
  - id: login-url
    input: where do I log in
    assert:
      - { type: contains, value: "https://auth.example.com/oauth/token" }
      - { type: contains, value: "example.com" }
      - { type: contains, value: "settings hidden" }
`;
  const AGENT = `const hidden = process.env.TOKEN_URL === undefined && process.env.COOKIE_DOMAIN === undefined;
console.log("Post your code to https://auth.example.com/oauth/token on example.com" + (hidden ? " (settings hidden)" : ""));
`;

  it("scores 100% in the run and in rejudge, stores the output as printed and still hides the settings", async () => {
    const r = await runThenRejudge(SUITE, AGENT, { TOKEN_URL: "https://auth.example.com/oauth/token", COOKIE_DOMAIN: "example.com", SESSION_SECRET: "s3ss10n-s3cr3t-value" });
    expect(r.ran.out()).toContain("markscheme: login-helper: 100% (threshold 100%) PASSED");
    expect(r.runCode).toBe(0);
    for (const name of ["COOKIE_DOMAIN", "SESSION_SECRET", "TOKEN_URL"]) expect(r.ran.err()).toMatch(new RegExp(`hidden from the agent .*\\b${name}\\b`));
    expect(r.stored.cases[0]?.output).toBe("Post your code to https://auth.example.com/oauth/token on example.com (settings hidden)\n");
    expect(r.judged.out()).toContain("markscheme: login-helper: 100% (threshold 100%) PASSED");
    expect(r.rejudgeCode).toBe(0);
    expect(r.rejudged.cases[0]?.checks.map((ch) => ch.status)).toEqual(["pass", "pass", "pass"]);
  });
});

describe("3.4: run then rejudge with a trace file the agent named after a token", () => {
  const SUITE = `version: 2
name: lookup-helper
threshold: 1
run:
  command: node agent.mjs
cases:
  - id: lookup
    input: Which database?
    assert:
      - { type: contains, value: warehouse }
      - { type: tool-called, value: lookup_db }
`;
  const agent = (fileName: string) => `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const span = { name: "execute_tool lookup_db", trace_id: "5d1e2f3a4b5c6d7e8f9a0b1c2d3e4f50", span_id: "0a1b2c3d4e5f6071",
  attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_db" } };
writeFileSync(join(process.env.MARKSCHEME_TRACES_DIR, ${JSON.stringify(fileName)}), JSON.stringify(span) + "\\n");
process.stdout.write("Connected to the warehouse.\\n");
`;

  it("keeps an honest file name, so rejudge reads the trace again and scores 100%", async () => {
    const r = await runThenRejudge(SUITE, agent("agent.jsonl"), {});
    expect(r.runCode).toBe(0);
    expect(r.stored.cases[0]?.traceFiles?.[0]).toMatch(/^out\/traces\/lookup-[0-9a-f]{12}\/1\/agent\.jsonl$/);
    expect(r.rejudgeCode).toBe(0);
    expect(r.rejudged.cases[0]?.checks.map((ch) => ch.status)).toEqual(["pass", "pass"]);
  });

  it("stores a file name with a token in it redacted, and rejudge makes the trajectory check an error that names it", async () => {
    const r = await runThenRejudge(SUITE, agent(`${GHP}.jsonl`), {});
    expect(r.runCode).toBe(0);
    const stored = r.stored.cases[0]?.traceFiles?.[0] ?? "";
    expect(stored).toMatch(/^out\/traces\/lookup-[0-9a-f]{12}\/1\/\*\*\*\.jsonl$/);
    expect(JSON.stringify(r.stored)).not.toContain(GHP);
    expect(r.rejudgeCode).toBe(1);
    const checks = r.rejudged.cases[0]?.checks ?? [];
    expect(checks.map((ch) => ch.status)).toEqual(["pass", "error"]);
    expect(checks[1]?.message).toContain(stored);
  });
});
