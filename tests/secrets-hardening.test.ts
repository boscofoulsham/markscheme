// Names that hold a secret anywhere in them (SECRET, PASSPHRASE, PRIVATE_KEY, COOKIE, CREDENTIAL) and the ssh and gpg
// agent sockets are kept from the agent, while the variables markscheme and common tools need still pass.
import { describe, expect, it } from "vitest";
import { agentEnvironment, isHiddenFromAgent, REDACTED, redactText, secretValues } from "../src/secrets.ts";

const leaking = ["MY_SECRET_VALUE", "DB_PASSPHRASE", "PRIVATE_KEY_PEM", "SESSION_COOKIE", "SSH_AUTH_SOCK", "GPG_AGENT_INFO"];

describe("hardened secret names", () => {
  it.each(leaking)("hides %s from the agent", (name) => {
    expect(isHiddenFromAgent(name)).toBe(true);
    expect(agentEnvironment({ [name]: "value-long-enough", PATH: "/usr/bin" })).toEqual({ PATH: "/usr/bin" });
  });

  it.each(["my_secret_value", "Db_PassPhrase", "private_key_pem", "session_cookie", "ssh_auth_sock", "gpg_agent_info"])("matches %s whatever the case", (name) => {
    expect(isHiddenFromAgent(name)).toBe(true);
  });

  it.each(["SECRETARY_NAME", "APP_CREDENTIAL_FILE", "COOKIE_JAR_DIR", "GPG_PASSPHRASE_FILE", "SIGNING_PRIVATE_KEY_PATH", "CLIENT_SECRETS"])(
    "hides %s, which contains a secret word, in the middle or at the end",
    (name) => expect(isHiddenFromAgent(name)).toBe(true),
  );

  it("still passes what markscheme and common tools need, in both modes", () => {
    const base = {
      PATH: "/usr/bin",
      HOME: "/home/u",
      USER: "u",
      SHELL: "/bin/bash",
      LANG: "en_GB.UTF-8",
      LC_ALL: "C",
      TMPDIR: "/tmp",
      CI: "true",
      NODE_OPTIONS: "--max-old-space-size=4096",
      MARKSCHEME_INPUT: "question",
      MARKSCHEME_CASE_ID: "case-1",
      MARKSCHEME_VAR_TOPIC: "refunds",
      MARKSCHEME_TRACES_DIR: "/tmp/traces",
      KEYBOARD: "uk",
      TOKENIZER_PATH: "/models/tok",
      SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 22",
    };
    expect(agentEnvironment(base)).toEqual(base);
    const minimal = agentEnvironment(base, [], "minimal");
    for (const name of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "CI", "MARKSCHEME_INPUT", "MARKSCHEME_VAR_TOPIC", "MARKSCHEME_TRACES_DIR"]) {
      expect(minimal[name], name).toBe(base[name as keyof typeof base]);
    }
  });

  it("lets a listed name through run.env_passthrough", () => {
    const env = agentEnvironment({ SSH_AUTH_SOCK: "/tmp/ssh-x/agent.1", SESSION_COOKIE: "abc" }, ["SSH_AUTH_SOCK"]);
    expect(env).toEqual({ SSH_AUTH_SOCK: "/tmp/ssh-x/agent.1" });
  });

  it("redacts the values of the new secret names, but not the agent socket paths", () => {
    const env = {
      MY_SECRET_VALUE: "s3cr3t-value-1",
      DB_PASSPHRASE: "correct horse battery",
      PRIVATE_KEY_PEM: "-----BEGIN KEY-----abc",
      SESSION_COOKIE: "sid=0123456789",
      SSH_AUTH_SOCK: "/tmp/ssh-XXXX/agent.123",
      GPG_AGENT_INFO: "/run/user/1000/gnupg/S.gpg-agent:0:1",
    };
    const secrets = secretValues(env);
    for (const name of ["MY_SECRET_VALUE", "DB_PASSPHRASE", "PRIVATE_KEY_PEM", "SESSION_COOKIE"] as const) expect(secrets).toContain(env[name]);
    expect(secrets).not.toContain(env.SSH_AUTH_SOCK);
    expect(secrets).not.toContain(env.GPG_AGENT_INFO);
    expect(redactText(`cookie ${env.SESSION_COOKIE} socket ${env.SSH_AUTH_SOCK}`, secrets)).toBe(`cookie ${REDACTED} socket ${env.SSH_AUTH_SOCK}`);
  });
});
