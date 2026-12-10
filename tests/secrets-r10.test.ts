// Tenth round, review 3.1 to 3.3.
// 3.1: GIT_CONFIG_VALUE_<n> was redacted whole. CI and sandboxes set it to ordinary text such as "git@github.com:"
// for url.<base>.insteadOf, so every git remote in the output became "***acme/app.git" and an honest pass in the run
// became an error on rejudge. GIT_CONFIG_KEY_<n> had the same problem through the KEY_<digits> name rule. Both stay
// hidden through GIT_CONFIG_*, and the value rules still find the credentials git config carries.
// 3.2: passwords on the command lines of curl, the MySQL tools, registry logins and sshpass were not redacted.
// 3.3: a secret name set to one plain word ("development") rewrote that word everywhere.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { agentEnvironment, hasSecretValue, isHiddenFromAgent, isSecretName, REDACTED, redactText, secretValues } from "../src/secrets.ts";
import type { RunResult } from "../src/types.ts";

/** Builds a made-up secret from two parts, so no secret scanner reads a whole one in this file. */
function fake(prefix: string, rest: string): string {
  return prefix + rest;
}

/** A made-up GitHub installation token, as actions/checkout puts in its extraheader. */
const INSTALL_TOKEN = fake("ghs", "_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
/** Base64 of "x-access-token:<token>", the Basic credential of that extraheader. */
const EXTRAHEADER_LOGIN = Buffer.from(`x-access-token:${INSTALL_TOKEN}`).toString("base64");
/** A made-up token with no known prefix, as a URL user name or password. */
const PLAIN_TOKEN = fake("Tok3nV", "alue9abcdefXyZ42");

/** git config set through the environment as sandboxes and CI set it: none of these values is a secret. */
const URL_REWRITES = {
  GIT_CONFIG_COUNT: "3",
  GIT_CONFIG_KEY_0: "url.git@github.com:.insteadOf",
  GIT_CONFIG_VALUE_0: "git@github.com:",
  GIT_CONFIG_KEY_1: "url.https://github.com/.insteadOf",
  GIT_CONFIG_VALUE_1: "ssh://git@github.com/",
  GIT_CONFIG_KEY_2: "user.email",
  GIT_CONFIG_VALUE_2: "https://github.com/",
};

describe("3.1: git config set through the environment", () => {
  it("hides every GIT_CONFIG_* variable from the agent", () => {
    for (const [name, value] of Object.entries(URL_REWRITES)) expect(isHiddenFromAgent(name, value), name).toBe(true);
    expect(agentEnvironment({ ...URL_REWRITES, PATH: "/bin" })).toEqual({ PATH: "/bin" });
  });

  it("does not take GIT_CONFIG_KEY_<n> or GIT_CONFIG_VALUE_<n> for secret names", () => {
    for (const name of ["GIT_CONFIG_KEY_0", "GIT_CONFIG_KEY_12", "git_config_key_3", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_VALUE_7"]) {
      expect(isSecretName(name), name).toBe(false);
    }
  });

  it("still takes a secret name that only starts or ends like one for a secret name", () => {
    for (const name of ["MY_GIT_CONFIG_KEY_0", "GIT_CONFIG_KEY", "GIT_CONFIG_TOKEN", "GIT_CONFIG_KEY_0_PASSWORD"]) {
      expect(isSecretName(name), name).toBe(true);
    }
  });

  it("does not redact their values, so a git remote in the output stays as it is", () => {
    expect(secretValues(URL_REWRITES)).toEqual([]);
    const text = "git remote add origin git@github.com:acme/app.git\nSee https://github.com/acme/app and run git config user.email.";
    expect(redactText(text, secretValues(URL_REWRITES))).toBe(text);
  });

  it("still redacts the credential of an AUTHORIZATION extraheader in GIT_CONFIG_VALUE_<n>, in any letter case", () => {
    for (const header of [`AUTHORIZATION: basic ${EXTRAHEADER_LOGIN}`, `Authorization: Basic ${EXTRAHEADER_LOGIN}`]) {
      const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: header };
      expect(isHiddenFromAgent("GIT_CONFIG_VALUE_0", header)).toBe(true);
      expect(secretValues(env)).toEqual([EXTRAHEADER_LOGIN.replaceAll("=", "%3D"), EXTRAHEADER_LOGIN]);
      expect(redactText(`git -c http.extraheader="${header}" fetch`, secretValues(env))).toBe(
        `git -c http.extraheader="${header.slice(0, header.length - EXTRAHEADER_LOGIN.length)}${REDACTED}" fetch`,
      );
      expect(redactText(`echo ${EXTRAHEADER_LOGIN}`, secretValues(env))).toBe(`echo ${REDACTED}`);
    }
    const bearer = `AUTHORIZATION: bearer ${PLAIN_TOKEN}`;
    expect(secretValues({ GIT_CONFIG_VALUE_0: bearer })).toContain(PLAIN_TOKEN);
  });

  it("still redacts a URL password or token user name in GIT_CONFIG_VALUE_<n> or GIT_CONFIG_KEY_<n>", () => {
    const withPassword = `https://x-access-token:${PLAIN_TOKEN}@github.com/`;
    const withUser = `url.https://${PLAIN_TOKEN}@github.com/.insteadOf`;
    const env = { GIT_CONFIG_KEY_0: withUser, GIT_CONFIG_VALUE_0: withPassword };
    expect(hasSecretValue(withPassword)).toBe(true);
    expect(hasSecretValue(withUser)).toBe(true);
    expect(secretValues(env)).toEqual([PLAIN_TOKEN]);
    expect(redactText(`cloning ${withPassword}acme/app.git with ${PLAIN_TOKEN}`, secretValues(env))).toBe(
      `cloning https://x-access-token:${REDACTED}@github.com/acme/app.git with ${REDACTED}`,
    );
    const installToken = `https://x-access-token:${INSTALL_TOKEN}@github.com/`;
    expect(secretValues({ GIT_CONFIG_VALUE_1: installToken })).toEqual([INSTALL_TOKEN]);
  });
});

describe("3.3: a secret name set to one plain word", () => {
  const PLAIN = [
    ["SESSION_SECRET", "development"],
    ["APP_SECRET", "production"],
    ["REDIS_PASSWORD", "localhost"],
    ["DB_PASSWORD", "analytics"],
    ["JWT_SECRET", "Development"],
    ["API_TOKEN", "PRODUCTION"],
    ["POSTGRES_PASSWORD", "postgres"],
    ["PGPASSWORD", "mysecretpassword"],
    ["SECRET_KEY", "internationalization"],
  ] as const;

  it.each(PLAIN)("hides %s=%s from the agent, but does not redact the word", (name, value) => {
    expect(isHiddenFromAgent(name, value)).toBe(true);
    expect(agentEnvironment({ [name]: value, PATH: "/bin" })).toEqual({ PATH: "/bin" });
    expect(secretValues({ [name]: value })).toEqual([]);
    expect(secretValues({ [name]: `  ${value}\n` })).toEqual([]);
  });

  it("keeps the word in ordinary text", () => {
    const secrets = secretValues({ SESSION_SECRET: "development", APP_SECRET: "production" });
    const text = "We are in development mode. Deploy to production after review.";
    expect(redactText(text, secrets)).toBe(text);
  });

  it.each([
    ["a digit", "Dev2026secret"],
    ["digits in a word", "hunter2hunter2"],
    ["small and capital letters that are not a name in code", "MySecretKey"],
    ["a hyphen", "dev-secret-key"],
    ["more letters than a word has", "correcthorsebatterystaple"],
    ["a space", "keyboard cat"],
  ])("still redacts a value with %s whole", (_what, value) => {
    expect(secretValues({ SESSION_SECRET: value })).toContain(value);
    expect(redactText(`the secret is ${value}.`, secretValues({ SESSION_SECRET: value }))).toBe(`the secret is ${REDACTED}.`);
  });
});

describe("3.2: passwords on a command line", () => {
  it.each([
    ["curl -u admin:Adm1nPass https://example.com", `curl -u admin:${REDACTED} https://example.com`],
    ["curl -uadmin:Adm1nPass https://example.com", `curl -uadmin:${REDACTED} https://example.com`],
    ["curl --user admin:Adm1nPass https://example.com", `curl --user admin:${REDACTED} https://example.com`],
    ["curl --user=admin:Adm1nPass https://example.com", `curl --user=admin:${REDACTED} https://example.com`],
    ['curl -s -H "Accept: json" -u "admin:Adm1nPass" https://x', `curl -s -H "Accept: json" -u "admin:${REDACTED}" https://x`],
    ["curl -U proxy:Pr0xyPass1 https://x", `curl -U proxy:${REDACTED} https://x`],
    ["/usr/bin/curl --proxy-user p:Pr0xyPass2 https://x", `/usr/bin/curl --proxy-user p:${REDACTED} https://x`],
    ["mysql -uroot -pS3cr3tPass db", `mysql -uroot -p${REDACTED} db`],
    ["mysql -h db -u root --password=S3cr3tPass db", `mysql -h db -u root --password=${REDACTED} db`],
    ["mysqldump -uroot -p'S3cr3tPass' db > dump.sql", `mysqldump -uroot -p'${REDACTED}' db > dump.sql`],
    ['mariadb-dump --password="S3cr3tPass" db', `mariadb-dump --password="${REDACTED}" db`],
    ["mysqladmin -u root -pS3cr3tPass status", `mysqladmin -u root -p${REDACTED} status`],
    ["docker login -u user -p Dck3rPassw0rd", `docker login -u user -p ${REDACTED}`],
    ["docker login registry.example.com --password Dck3rPassw0rd -u user", `docker login registry.example.com --password ${REDACTED} -u user`],
    ["docker login --password=Dck3rPassw0rd ghcr.io", `docker login --password=${REDACTED} ghcr.io`],
    ["podman login -pDck3rPassw0rd quay.io", `podman login -p${REDACTED} quay.io`],
    ["sshpass -p 'Sshp4ssword' ssh -p 2222 user@host", `sshpass -p '${REDACTED}' ssh -p 2222 user@host`],
    ["sshpass -v -P assword: -pSshp4ssword ssh host", `sshpass -v -P assword: -p${REDACTED} ssh host`],
    ['psql "postgresql://app:Pg5ecretPass@db:5432/app"', `psql "postgresql://app:${REDACTED}@db:5432/app"`],
  ])("redacts the password in %j", (text, expected) => {
    expect(redactText(text, [])).toBe(expected);
    expect(hasSecretValue(text)).toBe(true);
  });

  it.each([
    'curl -u "$USER:$PASS" https://example.com',
    "curl -u user:password https://example.com",
    "curl -u ${{ secrets.USER }}:${{ secrets.PASS }} https://example.com",
    "curl --url https://example.com/a:Path2026x -o out",
    "mysql -u root -p db",
    "mysql -u root -p",
    "mysql -u root -P 33060 db2026abcd",
    "mysql --protocol=tcp --port=33060 db",
    "docker login --password-stdin -u user ghcr.io",
    "docker run -p 8080:80 -p 2026:2026 nginx",
    "docker login -u user -p $DOCKER_PASSWORD",
    "sshpass -f pwfile scp -p backup2026.tar host:",
    "sshpass -e ssh -p 22222 host",
    "mkdir -p build2026abcd && cp -p file2026abcd dest",
    "ssh -p 22222 host; scp -p notes2026.txt host:",
    "useradd -u 1001 bob && sort -u names2026.txt",
    "kubectl port-forward -p mypod2026x 8080:80",
    "curl https://example.com | grep -u user:Adm1nPass",
  ])("keeps %j", (text) => {
    expect(redactText(text, [])).toBe(text);
  });
});

describe("the tenth-round rules stay linear on hostile text", () => {
  it("decides long hostile strings quickly", () => {
    const hostile = [
      "curl ".repeat(50_000),
      `curl${" ".repeat(200_000)}-u`,
      `curl -u ${"a".repeat(200_000)}`,
      `curl ${"a ".repeat(100_000)}`,
      `curl${" -u a".repeat(50_000)}`,
      "mysql -p".repeat(30_000),
      `mysql ${"-".repeat(200_000)}`,
      `mysql${" -x".repeat(60_000)}`,
      `docker login${" -x".repeat(60_000)}`,
      "docker login ".repeat(20_000),
      "sshpass -P ".repeat(20_000),
      `sshpass${" -v".repeat(60_000)}`,
      `sshpass -P ${"a".repeat(200_000)}`,
    ];
    const started = Date.now();
    for (const text of hostile) {
      redactText(text, []);
      hasSecretValue(text);
      secretValues({ X: text, SESSION_SECRET: text });
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

/** The review's repro (/tmp/rev9/gc) with the git config of its container, and a plain word as a secret. */
const SUITE = `name: gitremote
threshold: 1
run:
  command: "echo 'Add the remote with: git remote add origin git@github.com:acme/app.git'; echo 'We are in development mode.'"
cases:
  - id: remote
    input: how do I add the remote?
    assert:
      - { type: contains, value: "git@github.com:acme/app.git" }
      - { type: contains, value: "development mode" }
`;

function capture(cwd: string, env: Record<string, string>) {
  const out: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: () => {}, env, cwd }, out: () => out.join("") };
}

describe("3.1 end to end: run --defer-judge with git config in the environment, then rejudge in a fresh folder", () => {
  it("passes in the run and on rejudge, with the remote stored as the agent wrote it", async () => {
    const evalDir = mkdtempSync(join(tmpdir(), "ms-r10-eval-"));
    writeFileSync(join(evalDir, "markscheme.yml"), SUITE);
    const env = { ...URL_REWRITES, PATH: process.env.PATH ?? "/usr/bin:/bin", SESSION_SECRET: "development" };
    const ran = capture(evalDir, env);
    expect(await main(["run", "--defer-judge", "--out", "o"], ran.io)).toBe(0);
    expect(ran.out()).toContain("markscheme: gitremote: 100%");
    const stored = JSON.parse(readFileSync(join(evalDir, "o", "results.json"), "utf8")) as RunResult;
    expect(stored.cases[0]?.output).toBe("Add the remote with: git remote add origin git@github.com:acme/app.git\nWe are in development mode.\n");

    const judged = capture(evalDir, {});
    const code = await main(["rejudge", "--results", "o/results.json", "--out", "r", "--judge", "none"], judged.io);
    expect(judged.out()).toContain("markscheme: gitremote: 100% (threshold 100%) PASSED");
    expect(code).toBe(0);
    const rejudged = JSON.parse(readFileSync(join(evalDir, "r", "results.json"), "utf8")) as RunResult;
    expect(rejudged.cases[0]?.checks.map((check) => check.status)).toEqual(["pass", "pass"]);
  });
});
