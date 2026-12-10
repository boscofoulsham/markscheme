// Second security review, item 1: secrets the first denylist missed (cloud keys, credentials files, npm auth,
// personal access tokens, URLs with a password), redaction of the same, and run.env: minimal.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { ConfigError, parseSuite } from "../src/config.ts";
import { runSuite } from "../src/runner.ts";
import { agentEnvironment, hasUrlPassword, isHiddenFromAgent, isMinimalVariable, redactDeep, redactText, secretValues } from "../src/secrets.ts";
import type { RunResult, SuiteConfig } from "../src/types.ts";

const suite = (over: Partial<SuiteConfig>): SuiteConfig => ({ version: 1, name: "t", threshold: 0, cases: [], ...over });

/** The variables the reviewer showed reaching the agent, with values long enough to be redacted. */
const REVIEWER_ENV = {
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
  GOOGLE_APPLICATION_CREDENTIALS: "/home/someone/keys/service-account.json",
  NPM_AUTH: "npm-auth-value-0123456789",
  GH_PAT: "ghp_examplePersonalAccessToken0123",
  DATABASE_URL: "postgres://app:Sup3r-Secret-Pw@db.internal:5432/app",
};

describe("item 1a: the agent no longer sees the variables the reviewer found", () => {
  it("hides cloud keys, credentials, auth, personal access tokens, npm tokens, keys and DSNs by name", () => {
    const hidden = [
      ...Object.keys(REVIEWER_ENV).filter((n) => n !== "DATABASE_URL"),
      "AWS_SESSION_TOKEN",
      "AWS_REGION",
      "AZURE_CLIENT_SECRET",
      "AZURE_TENANT_ID",
      "DOCKER_CREDENTIALS",
      "CREDENTIALS",
      "SLACK_AUTH_TOKEN",
      "REGISTRY_AUTH",
      "GITHUB_PAT",
      "NPM_TOKEN",
      "NPM_CONFIG__AUTHTOKEN",
      "npm_config__authToken",
      "SSH_KEY",
      "SIGNING_KEY",
      "KEY",
      "SENTRY_DSN",
      "DB_PASSWD",
      "APP_SECRETS",
    ];
    for (const name of hidden) expect(isHiddenFromAgent(name), name).toBe(true);
  });

  it("keeps harmless names that only contain those words", () => {
    for (const name of ["PATH", "HOME", "KEYBOARD", "KEYBOARD_LAYOUT", "MONKEY", "PATTERN", "PATH_EXTRA", "OAUTH_CALLBACK_PORT", "AUTHOR", "TOKENIZER_PATH", "API_KEY_FILE_DIR", "NODE_OPTIONS", "DATABASE_URL"]) {
      expect(isHiddenFromAgent(name), name).toBe(false);
    }
  });

  it("hides any variable whose value is a URL with a password", () => {
    expect(isHiddenFromAgent("DATABASE_URL", REVIEWER_ENV.DATABASE_URL)).toBe(true);
    expect(isHiddenFromAgent("REDIS_URL", "redis://:short@cache:6379")).toBe(true);
    expect(isHiddenFromAgent("MIRROR", "see https://user:pa:ss@example.com/x")).toBe(true);
    for (const value of ["postgres://db.internal:5432/app", "ssh://git@github.com/org/repo", "https://example.com:8080/path", "user:pass", "git@github.com:org/repo.git"]) {
      expect(hasUrlPassword(value), value).toBe(false);
      expect(isHiddenFromAgent("SOME_URL", value), value).toBe(false);
    }
  });

  it("runs the reviewer's example: none of the six values reach the agent", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ms-env2-"));
    const config = suite({ run: { command: "env" }, cases: [{ id: "c", input: "", assert: [{ type: "contains", value: "MARKSCHEME_CASE_ID=c" }] }] });
    const run = await runSuite(config, { cwd, env: { PATH: process.env.PATH, ...REVIEWER_ENV, PLAIN_URL: "https://example.com/x" } });
    const output = run.cases[0]?.output ?? "";
    expect(run.cases[0]?.checks[0]?.status).toBe("pass");
    for (const [name, value] of Object.entries(REVIEWER_ENV)) {
      expect(output, name).not.toContain(`${name}=`);
      expect(output, name).not.toContain(value);
    }
    expect(output).toContain("PLAIN_URL=https://example.com/x");
  });
});

describe("item 1b: redaction covers the same names and every URL password", () => {
  it("collects the reviewer's values, and the password (raw and decoded) of a URL in any variable", () => {
    const secrets = secretValues({ ...REVIEWER_ENV, MIRROR_URL: "https://me:p%40ssw0rd-long@mirror.example/x", AWS_REGION: "eu-west-2a", PATH: "/usr/local/bin" });
    for (const name of ["AWS_SECRET_ACCESS_KEY", "AWS_ACCESS_KEY_ID", "NPM_AUTH", "GH_PAT"] as const) {
      expect(secrets, name).toContain(REVIEWER_ENV[name]);
    }
    // GOOGLE_APPLICATION_CREDENTIALS is hidden from the agent, but it holds a path, which is a setting, not a secret.
    expect(secrets).not.toContain(REVIEWER_ENV.GOOGLE_APPLICATION_CREDENTIALS);
    expect(secrets).toContain("Sup3r-Secret-Pw");
    expect(secrets).toContain("p%40ssw0rd-long");
    expect(secrets).toContain("p@ssw0rd-long");
    // AWS_REGION is hidden from the agent by its prefix, but a region is not a secret, so outputs keep it.
    expect(secrets).not.toContain("eu-west-2a");
    expect(secrets).not.toContain("/usr/local/bin");
  });

  it("replaces the password of any URL with a password, even a short one no variable holds", () => {
    expect(redactText("connect to postgres://bob:pw@db:5432/x and https://example.com/", [])).toBe("connect to postgres://bob:***@db:5432/x and https://example.com/");
    expect(redactText("redis://:hunter2@cache", [])).toBe("redis://:***@cache");
    expect(redactText("ssh://git@github.com/x and user:pass", [])).toBe("ssh://git@github.com/x and user:pass");
    expect(redactDeep({ a: ["https://u:p@h"], n: 1 }, [])).toEqual({ a: ["https://u:***@h"], n: 1 });
  });

  it("keeps the passed-through values out of results.json, summary.md, report.html and the job summary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-leak2-"));
    writeFileSync(
      join(dir, "markscheme.yml"),
      `name: leak
threshold: 0
run:
  command: printf 'pat=%s db=%s npm=%s aws=%s made-up=https://bob:hunter2@example.com' "$GH_PAT" "$DATABASE_URL" "$NPM_AUTH" "$AWS_SECRET_ACCESS_KEY"
  env_passthrough: [GH_PAT, DATABASE_URL, NPM_AUTH, AWS_SECRET_ACCESS_KEY]
cases:
  - id: c
    input: q
    assert:
      - type: equals
        value: nothing
`,
    );
    const stepSummary = join(dir, "step.md");
    const out: string[] = [];
    const io = { stdout: (t: string) => void out.push(t), stderr: () => {}, env: { ...REVIEWER_ENV, GITHUB_STEP_SUMMARY: stepSummary }, cwd: dir };
    expect(await main(["run"], io)).toBe(0);
    const run = JSON.parse(readFileSync(join(dir, ".markscheme/results.json"), "utf8")) as RunResult;
    expect(run.cases[0]?.output).toBe("pat=*** db=postgres://app:***@db.internal:5432/app npm=*** aws=*** made-up=https://bob:***@example.com");
    for (const file of [".markscheme/results.json", ".markscheme/summary.md", ".markscheme/report.html", "step.md"]) {
      const text = readFileSync(join(dir, file), "utf8");
      for (const secret of [REVIEWER_ENV.GH_PAT, "Sup3r-Secret-Pw", REVIEWER_ENV.NPM_AUTH, REVIEWER_ENV.AWS_SECRET_ACCESS_KEY, "hunter2"]) {
        expect(text, `${file} ${secret}`).not.toContain(secret);
      }
    }
    expect(out.join("")).not.toContain("Sup3r-Secret-Pw");
  });
});

describe("item 1c: run.env: minimal", () => {
  const base = {
    PATH: "/bin",
    HOME: "/home/me",
    USER: "me",
    LANG: "en_GB.UTF-8",
    LC_ALL: "en_GB.UTF-8",
    TZ: "Europe/London",
    TMPDIR: "/tmp",
    CI: "true",
    MARKSCHEME_FOO: "bar",
    MARKSCHEME_JUDGE: "anthropic:x",
    GITHUB_TOKEN: "gh-secret-value",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_ACTIONS: "true",
    NODE_OPTIONS: "--require ./x.js",
    COMPANY_SETTING: "x",
    ALLOWED_TOKEN: "kept",
    LC_DSN: "postgres://u:pw@h/x",
  };

  it("passes only the short list, LC_*, MARKSCHEME_* (not the judge settings) and env_passthrough", () => {
    expect(agentEnvironment(base, ["ALLOWED_TOKEN"], "minimal")).toEqual({
      PATH: "/bin",
      HOME: "/home/me",
      USER: "me",
      LANG: "en_GB.UTF-8",
      LC_ALL: "en_GB.UTF-8",
      TZ: "Europe/London",
      TMPDIR: "/tmp",
      CI: "true",
      MARKSCHEME_FOO: "bar",
      ALLOWED_TOKEN: "kept",
    });
    for (const name of ["SYSTEMROOT", "ComSpec", "PATHEXT", "TEMP", "TMP", "SHELL", "TERM", "LOGNAME", "LANGUAGE", "LC_CTYPE"]) expect(isMinimalVariable(name), name).toBe(true);
    for (const name of ["GITHUB_TOKEN", "GITHUB_ACTIONS", "NODE_OPTIONS", "SSH_AUTH_SOCK", "PATHS"]) expect(isMinimalVariable(name), name).toBe(false);
  });

  it("inherit stays the default and keeps v1 behaviour", () => {
    const env = agentEnvironment(base);
    expect(env).toMatchObject({ COMPANY_SETTING: "x", GITHUB_REPOSITORY: "o/r", NODE_OPTIONS: "--require ./x.js" });
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
    expect(env).not.toHaveProperty("LC_DSN");
    expect(agentEnvironment(base, [], "inherit")).toEqual(env);
  });

  it("is read from run.env, defaults to inherit, and refuses other values", () => {
    const yaml = (env: string) => `name: s\nrun:\n  command: echo\n${env}cases:\n  - id: a\n    output: x\n    assert: [{ type: contains, value: x }]\n`;
    expect(parseSuite(yaml("  env: minimal\n"), tmpdir()).run).toEqual({ command: "echo", env: "minimal" });
    expect(parseSuite(yaml("  env: inherit\n"), tmpdir()).run?.env).toBe("inherit");
    expect(parseSuite(yaml(""), tmpdir()).run?.env).toBeUndefined();
    expect(() => parseSuite(yaml("  env: none\n"), tmpdir())).toThrow(ConfigError);
    expect(() => parseSuite(yaml("  env: none\n"), tmpdir())).toThrow('run.env: expected "inherit" or "minimal"');
  });

  it("the agent gets the minimal environment when the suite asks for it", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ms-minimal-"));
    const config = suite({ run: { command: "env", env: "minimal" }, cases: [{ id: "c", input: "", assert: [{ type: "contains", value: "MARKSCHEME_INPUT=" }] }] });
    const run = await runSuite(config, { cwd, env: { ...base, PATH: process.env.PATH } });
    const names = (run.cases[0]?.output ?? "")
      .split("\n")
      .map((l) => l.split("=")[0])
      .filter((n): n is string => n !== undefined && /^[A-Z_][A-Z0-9_]*$/i.test(n));
    // The shell may add a few of its own (PWD, SHLVL, _), which are not from markscheme's environment.
    const fromShell = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);
    expect(names.filter((n) => !fromShell.has(n)).sort()).toEqual(
      ["CI", "HOME", "LANG", "LC_ALL", "MARKSCHEME_CASE_ID", "MARKSCHEME_FOO", "MARKSCHEME_INPUT", "PATH", "TMPDIR", "TZ", "USER"].sort(),
    );
  });
});
