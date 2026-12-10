// Fourth review, B3 and 3.1: common credentials that were neither hidden nor redacted (SSHPASS, BW_SESSION,
// OP_SESSION_*, AUTHORIZATION, KEY2, _JWT_V2, API_KEYS_JSON, a token as a URL's user name, ?password= and the like),
// harmless token-count settings that were hidden, and the one stderr line that names what the agent does not get.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { agentEnvironment, hasSecretValue, hiddenVariableNames, isHiddenFromAgent, isSecretName, REDACTED, redactText, secretValues } from "../src/secrets.ts";

const VALUE = "value-long-enough-to-redact";

/** Names the review found leaking, and close relatives. Each is hidden from the agent and its value redacted. */
const NEW_SECRET_NAMES = [
  "SSHPASS", "sshpass", "BW_SESSION", "bw_session", "OP_SESSION_my", "OP_SESSION_acme_team", "op_session_x",
  "AUTHORIZATION", "HTTP_AUTHORIZATION", "PROXY_AUTHORIZATION", "GITHUB_AUTHORIZATION_HEADER", "authorization",
  "API_KEY2", "OPENAI_API_KEY2", "KEY2", "GITHUB_TOKEN2", "NPM_TOKEN10", "api_key2",
  "CI_JOB_JWT_V2", "API_KEY_V2", "GITHUB_TOKEN_V3", "DB_PASS_V2", "ci_job_jwt_v2",
  "API_KEYS_JSON", "OPENAI_API_KEYS_LIST", "SIGNING_KEYS_PEM", "api_keys_json",
];

/** Token counts, a tokeniser cache and table keys: settings, not secrets. Neither hidden nor redacted. */
const HARMLESS_NAMES = [
  "MAX_THINKING_TOKENS", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "MAX_TOKENS", "max_tokens", "OPENAI_MAX_TOKENS",
  "ANTHROPIC_MAX_TOKENS", "LLM_OUTPUT_TOKENS", "MAX_NEW_TOKENS", "MAX_COMPLETION_TOKENS", "MAX_INPUT_TOKENS",
  "MIN_TOKENS", "NUM_TOKENS", "CONTEXT_WINDOW_TOKENS", "MAX_PROMPT_TOKENS", "MAX_TOKENS_PER_REQUEST", "TOKENS_PER_MINUTE",
  "TOKEN_LIMIT", "TOKEN_BUDGET", "TOKEN_COUNT", "TIKTOKEN_CACHE_DIR", "TIKTOKEN_ENCODING", "tiktoken_cache_dir",
  "TOKENIZERS_PARALLELISM", "SORT_KEY", "PARTITION_KEY", "RANGE_KEY", "FOREIGN_KEY", "DYNAMO_SORT_KEY", "ENV_KEYS_FACT",
  "KEYS_COUNT",
];

/** Ambiguous names: kept hidden on purpose, as are names that hide a secret word behind a harmless one. */
const STILL_HIDDEN = [
  "S3_KEY", "CACHE_KEY", "PRIMARY_KEY", "COSMOS_PRIMARY_KEY", "HASH_KEY", "GITHUB_TOKENS", "MAXTOKENS",
  "MAX_TOKENS_API_KEY", "MAX_TOKENS_GITHUB_TOKEN", "SORT_KEY_SECRET", "TIKTOKEN_API_TOKEN", "OUTPUT_TOKEN",
];

describe("secret names added in the fourth review", () => {
  it("hides each new name and redacts its value", () => {
    for (const name of NEW_SECRET_NAMES) {
      expect(isSecretName(name), name).toBe(true);
      expect(isHiddenFromAgent(name), name).toBe(true);
      expect(secretValues({ [name]: VALUE }), name).toEqual([VALUE]);
      expect(agentEnvironment({ [name]: VALUE, PATH: "/bin" }), name).toEqual({ PATH: "/bin" });
    }
  });

  it("redacts the values of the reviewer's repro, which the agent echoed", () => {
    const env = { SSHPASS: "deploy-pass-123", BW_SESSION: "aGVsbG8gd29ybGQgc2Vzc2lvbiBrZXkgaGVyZSBpbg==" };
    expect(redactText("sshpass: deploy-pass-123\nbw: aGVsbG8gd29ybGQgc2Vzc2lvbiBrZXkgaGVyZSBpbg==\n", secretValues(env))).toBe(`sshpass: ${REDACTED}\nbw: ${REDACTED}\n`);
  });

  it("matches SSHPASS, BW_SESSION and OP_SESSION_<account> exactly: look-alikes stay visible", () => {
    for (const name of ["OP_SESSIONS", "OP_SESSION", "MY_OP_SESSION_X", "MY_BW_SESSION_DIR", "BW_SESSIONS", "SSHPASS_HINT", "NO_SSHPASS"]) {
      expect(isSecretName(name), name).toBe(false);
    }
  });
});

describe("harmless token-count settings are no longer hidden", () => {
  it("passes them to the agent and does not redact their values", () => {
    for (const name of HARMLESS_NAMES) {
      expect(isSecretName(name), name).toBe(false);
      expect(isHiddenFromAgent(name, "16000"), name).toBe(false);
      expect(secretValues({ [name]: "/home/runner/.cache/tiktoken" }), name).toEqual([]);
      expect(agentEnvironment({ [name]: "32000" }), name).toEqual({ [name]: "32000" });
    }
  });

  it("keeps ambiguous names hidden, and a secret word after a harmless one still counts", () => {
    for (const name of STILL_HIDDEN) {
      expect(isSecretName(name), name).toBe(true);
      expect(secretValues({ [name]: VALUE }), name).toEqual([VALUE]);
    }
  });

  it("gives the reviewer's repro variables to the agent", () => {
    const env = { MAX_THINKING_TOKENS: "16000", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "32000", TIKTOKEN_CACHE_DIR: "/home/runner/.cache/tiktoken" };
    expect(agentEnvironment(env)).toEqual(env);
    expect(agentEnvironment(env, [], "minimal")).toEqual({});
    expect(redactText("cache at /home/runner/.cache/tiktoken", secretValues(env))).toBe("cache at /home/runner/.cache/tiktoken");
  });
});

const GHP = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

describe("a token as a URL's user name", () => {
  it("hides a variable that holds one and redacts only the token", () => {
    const url = `https://${GHP}@github.com/o/r.git`;
    expect(hasSecretValue(url)).toBe(true);
    expect(isHiddenFromAgent("REPO_URL", url)).toBe(true);
    expect(secretValues({ REPO_URL: url })).toEqual([GHP]);
    expect(redactText(`remote: ${url}\n`, [])).toBe(`remote: https://${REDACTED}@github.com/o/r.git\n`);
  });

  it("catches other token shapes as the user name", () => {
    for (const token of ["glpat-abcdefghij0123456789", "github_pat_11ABCDEFG0123456789_abcdefghijklmnop", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln", "00000000000000000000"]) {
      expect(redactText(`git clone https://${token}@gitlab.com/g/p.git`, []), token).toBe(`git clone https://${REDACTED}@gitlab.com/g/p.git`);
    }
  });

  it("still redacts x-access-token:<token>@ and oauth2:<token>@ through the URL password rule", () => {
    expect(redactText(`https://x-access-token:${GHP}@github.com/o/r`, [])).toBe(`https://x-access-token:${REDACTED}@github.com/o/r`);
    expect(redactText("https://oauth2:glpat-abcdefghij0123456789@gitlab.com/g/p", [])).toBe(`https://oauth2:${REDACTED}@gitlab.com/g/p`);
  });

  it("keeps ordinary logins: short, or 20 or more characters with no digit", () => {
    for (const text of ["git@github.com:o/r.git", "ssh://git@github.com/o/r.git", "https://deploy-user@example.com/x", "ssh://aaaaaaaaaabbbbbbbbbbcccc@host/x", "https://user1234567890123456789/no-at-sign", "mailto:someone.with.a.long.name1@example.com"]) {
      expect(redactText(text, []), text).toBe(text);
      expect(hasSecretValue(text), text).toBe(false);
    }
  });
});

describe("secret query and form parameters", () => {
  it("redacts the value of each listed name, and only the value", () => {
    for (const name of ["password", "passwd", "pwd", "token", "access_token", "api_key", "apikey", "secret", "client_secret", "refresh_token", "auth_token", "private_token", "id_token"]) {
      expect(redactText(`GET https://api.example.com/v1?user=me&${name}=s3cr3t-value&page=2`, []), name).toBe(`GET https://api.example.com/v1?user=me&${name}=${REDACTED}&page=2`);
      expect(redactText(`https://example.com/cb?${name}=abc12345#frag`, []), name).toBe(`https://example.com/cb?${name}=${REDACTED}#frag`);
    }
  });

  it("redacts a form body, a parameter at the start and one after a space or quote", () => {
    expect(redactText("curl -d 'user=a&password=p@ss-w0rd word'", [])).toBe(`curl -d 'user=a&password=${REDACTED} word'`);
    expect(redactText("token=abc123def", [])).toBe(`token=${REDACTED}`);
    expect(redactText('body "api_key=k-12345678;x=1"', [])).toBe(`body "api_key=${REDACTED};x=1"`);
    expect(redactText("postgres://app@db.internal:5432/app?password=hunter2hunter2", [])).toBe(`postgres://app@db.internal:5432/app?password=${REDACTED}`);
  });

  it("hides a variable whose value holds one and redacts the parameter's value", () => {
    const url = "postgres://app@db.internal:5432/app?password=hunter2hunter2";
    expect(isHiddenFromAgent("DB_URL", url)).toBe(true);
    expect(secretValues({ DB_URL: url })).toEqual(["hunter2hunter2"]);
  });

  it("keeps look-alikes: upper-case env lines, other names and names inside longer words", () => {
    for (const text of ["PWD=/home/runner/work", "TOKEN=x printed by env", "?user=me&page=2", "--max-token=5", "my_password=x", "mytoken=abc", "token= spaced", "password=&next=1"]) {
      expect(redactText(text, []), text).toBe(text);
    }
  });
});

describe("HTTP Authorization headers", () => {
  it("redacts the credential and keeps the scheme", () => {
    expect(redactText("Authorization: Bearer live-abcdefghijklmnop42", [])).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(redactText("authorization: Basic dXNlcjpwYXNz", [])).toBe(`authorization: Basic ${REDACTED}`);
    expect(redactText(`curl -H "Authorization: token ${GHP}" url`, [])).toBe(`curl -H "Authorization: token ${REDACTED}" url`);
    expect(redactText("Proxy-Authorization: Basic abc12345=", [])).toBe(`Proxy-Authorization: Basic ${REDACTED}`);
    expect(redactText("Authorization:raw-key-123", [])).toBe(`Authorization:${REDACTED}`);
  });

  it("hides a variable that holds a header, whatever its name", () => {
    expect(isHiddenFromAgent("AUTH_HEADER", "Authorization: Bearer live-abcdefghijklmnop42")).toBe(true);
    expect(secretValues({ AUTH_HEADER: "Authorization: Bearer live-abcdefghijklmnop42" })).toEqual(["live-abcdefghijklmnop42"]);
  });
});

describe("the new rules stay linear on hostile text", () => {
  it("redacts long hostile strings quickly", () => {
    const hostile = [
      `a://${"1".repeat(200_000)}`,
      `a://${"b1".repeat(100_000)}`,
      "/a://".repeat(50_000),
      `/a://${"1".repeat(19)}`.repeat(10_000),
      `?token=${"x".repeat(200_000)}`,
      "&token=".repeat(30_000),
      ` ${"pwd".repeat(70_000)}=`,
      `Authorization:${" ".repeat(200_000)}`,
      `authorization${" ".repeat(200_000)}`,
      "Authorization: Bearer ".repeat(10_000),
    ];
    const started = Date.now();
    for (const text of hostile) {
      redactText(text, []);
      hasSecretValue(text);
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("checks long hostile names quickly", () => {
    const names = ["MAX_TOKENS_".repeat(20_000), "_KEY".repeat(50_000), `${"TOKEN".repeat(40_000)}2`, `OP_SESSION_${"A".repeat(200_000)}`];
    const started = Date.now();
    for (const name of names) isSecretName(name);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("hiddenVariableNames", () => {
  it("lists the hidden names, sorted, without values", () => {
    const env = { ZED_TOKEN: VALUE, PATH: "/bin", AWS_REGION: "eu-west-2", REPO_URL: `https://${GHP}@github.com/o/r`, MAX_TOKENS: "100", A_SECRET: VALUE };
    expect(hiddenVariableNames(env)).toEqual(["AWS_REGION", "A_SECRET", "REPO_URL", "ZED_TOKEN"]);
  });

  it("leaves out names in run.env_passthrough, unset names and the GitHub Actions file commands", () => {
    const env = { ZED_TOKEN: VALUE, A_SECRET: VALUE, UNSET_TOKEN: undefined, GITHUB_ENV: "/tmp/set_env", GITHUB_PATH: "/tmp/add_path" };
    expect(hiddenVariableNames(env, ["ZED_TOKEN"])).toEqual(["A_SECRET"]);
    expect(hiddenVariableNames({ PATH: "/bin" })).toEqual([]);
  });
});

describe("markscheme run names the hidden variables on stderr, once", () => {
  let saved: NodeJS.ProcessEnv;
  beforeEach(() => {
    saved = process.env;
    process.env = { PATH: saved.PATH, HOME: saved.HOME };
  });
  afterEach(() => {
    process.env = saved;
  });

  function suite(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), "ms-r4-notice-"));
    writeFileSync(join(dir, "markscheme.yml"), `name: notice\nthreshold: 0\n${body}`);
    return dir;
  }

  async function run(dir: string, env: Record<string, string>): Promise<{ code: number; out: string; err: string[] }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(["run", "--out", join(dir, "out")], { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t), env, cwd: dir });
    return { code, out: out.join(""), err };
  }

  const AGENT = "run:\n  command: echo \"key=${ZED_TOKEN:-unset} max=${MAX_TOKENS:-unset}\"\n";
  const CASES = "repeat: 3\ncases:\n  - id: a\n    input: x\n    assert: [ { type: contains, value: key } ]\n  - id: b\n    input: y\n    assert: [ { type: contains, value: key } ]\n";

  it("prints one sorted line of names for a run of several cases and attempts, never the values or on stdout", async () => {
    const dir = suite(AGENT + CASES);
    const r = await run(dir, { ZED_TOKEN: VALUE, SSHPASS: "deploy-pass-123", MAX_TOKENS: "4096", B_PASSWORD: VALUE });
    expect(r.code).toBe(0);
    expect(r.err).toEqual(["markscheme: hidden from the agent because they look like secrets or secret settings: B_PASSWORD, SSHPASS, ZED_TOKEN. This is expected; to pass one on, list it in run.env_passthrough (see the Security notes in the README).\n"]);
    expect(r.out).not.toContain("hidden from the agent");
    expect(r.err.join("")).not.toContain(VALUE);
    expect(r.err.join("")).not.toContain("deploy-pass-123");
    const results = readFileSync(join(dir, "out", "results.json"), "utf8");
    expect(results).toContain("key=unset max=4096");
  });

  it("leaves out names listed in run.env_passthrough", async () => {
    const dir = suite(`run:\n  command: echo key\n  env_passthrough: [ZED_TOKEN]\n${CASES}`);
    const r = await run(dir, { ZED_TOKEN: VALUE, SSHPASS: "deploy-pass-123" });
    expect(r.err).toEqual(["markscheme: hidden from the agent because they look like secrets or secret settings: SSHPASS. This is expected; to pass one on, list it in run.env_passthrough (see the Security notes in the README).\n"]);
  });

  it("prints nothing when nothing is hidden", async () => {
    const dir = suite(AGENT + CASES);
    const r = await run(dir, { MAX_TOKENS: "4096" });
    expect(r.err).toEqual([]);
  });

  it("prints nothing when no case runs the agent", async () => {
    const dir = suite("run:\n  command: echo key\ncases:\n  - id: a\n    input: x\n    output: key\n    assert: [ { type: contains, value: key } ]\n");
    const r = await run(dir, { ZED_TOKEN: VALUE });
    expect(r.err).toEqual([]);
  });
});
