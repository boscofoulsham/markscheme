import { describe, expect, it } from "vitest";
import { agentEnvironment, isHiddenFromAgent, redactText, secretValues } from "../src/secrets.ts";

const HIDDEN = [
  "PGPASSWORD", "APIKEY", "GITHUBTOKEN", "MAPBOX_ACCESSTOKEN", "GOOGLE_API_KEY_1", "DB_PASSWORD_1", "MYSQL_PWD", "CI_JOB_JWT",
  "PASSWORD", "DB_PASSWORD", "MYPASSWD", "DB_PASSWD_OLD", "TOKEN", "AUTH_TOKEN", "NPMTOKEN", "TOKEN_FILE_1", "SLACK_TOKEN_2",
  "MY_APIKEY", "APIKEY_PROD", "API_KEY", "STRIPE_API_KEY", "OPENAI_API_KEY_2", "KEY", "SSH_KEY", "SIGNING_KEY", "AWS_KEY_1",
  "KEY_1", "SERVICE_KEY_22", "REDIS_PWD", "DEPLOY_PWD", "VAULT_JWT", "GITLAB_JWT", "pgpassword", "github_token", "Mapbox_AccessToken",
  "db_password_1", "mysql_pwd", "ci_job_jwt", "ANTHROPIC_API_KEY", "GH_TOKEN",
];
const ALLOWED = [
  "PATH", "HOME", "USER", "SHELL", "TERM", "LANG", "TZ", "TMPDIR", "CI", "NODE_OPTIONS", "MARKSCHEME_INPUT", "MARKSCHEME_CASE_ID",
  "LC_ALL", "KEYBOARD", "KEYBOARD_LAYOUT", "MONKEY", "PATTERN", "PWD", "OLDPWD", "TOKENIZER_PATH", "TOKENIZERS_PARALLELISM",
  "API_KEY_FILE_DIR", "AUTHOR", "DATABASE_URL", "EDITOR", "PAGER", "HOSTNAME", "JWTISH_NOTE",
];

describe("secret names: the rule as coded", () => {
  it.each(HIDDEN)("hides %s from the agent and redacts its value", (name) => {
    expect(isHiddenFromAgent(name)).toBe(true);
    expect(agentEnvironment({ [name]: "abcdefgh12345" })).toEqual({});
    expect(secretValues({ [name]: "abcdefgh12345" })).toEqual(["abcdefgh12345"]);
    expect(redactText("x abcdefgh12345 y", secretValues({ [name]: "abcdefgh12345" }))).toBe("x *** y");
  });

  it.each(ALLOWED)("lets %s through", (name) => {
    expect(isHiddenFromAgent(name)).toBe(false);
    expect(agentEnvironment({ [name]: "value" })).toEqual({ [name]: "value" });
  });

  it("covers 40 or more names", () => {
    expect(HIDDEN.length + ALLOWED.length).toBeGreaterThanOrEqual(40);
  });

  it("still lets a hidden name through run.env_passthrough", () => {
    expect(agentEnvironment({ PGPASSWORD: "x", MYSQL_PWD: "y" }, ["PGPASSWORD"])).toEqual({ PGPASSWORD: "x" });
  });
});
