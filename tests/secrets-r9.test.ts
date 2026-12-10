// Ninth round, review 3.1 to 3.4.
// 3.1: the bare Basic rule redacted prose. "BIOS stands for Basic Input/Output System." became "Basic *** System.",
// so an honest output passed a check in the run and failed it on rejudge. A bare Basic credential must now decode to
// "user:password", or have the length of base64 and not be words joined by "/" or "+". A bare Bearer credential that
// is words joined by "/" or "+" is kept too.
// 3.2: a private key's BEGIN line in code or docs redacted everything after it up to the next "-----". A key needs a
// body of base64 lines and the END line of the same kind; a key cut short needs whole base64 lines straight after the
// BEGIN line.
// 3.3 and 3.4: code signing bundles and one-time password seeds were not hidden; connection string passwords and keys
// and secret command line options were not redacted; an OID, KEY_FORMAT and the public GPG_KEY fingerprint were.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { agentEnvironment, hasSecretValue, isHiddenFromAgent, isSecretName, isSecretNamedSetting, REDACTED, redactText, secretValues } from "../src/secrets.ts";
import type { RunResult } from "../src/types.ts";

/** Builds a made-up secret from two parts, so no secret scanner reads a whole one in this file. */
function fake(prefix: string, rest: string): string {
  return prefix + rest;
}

/** Base64 of a made-up "user:password" login, as an HTTP Basic credential holds it. */
function basicLogin(user: string, password: string): string {
  return Buffer.from(`${user}:${password}`).toString("base64");
}

const BEGIN_RSA = fake("-----BEGIN RSA PRIVATE", " KEY-----");
const END_RSA = fake("-----END RSA PRIVATE", " KEY-----");
const BEGIN_OPENSSH = fake("-----BEGIN OPENSSH PRIVATE", " KEY-----");
const END_OPENSSH = fake("-----END OPENSSH PRIVATE", " KEY-----");
const BEGIN_PKCS8 = fake("-----BEGIN PRIVATE", " KEY-----");
const END_PKCS8 = fake("-----END PRIVATE", " KEY-----");
const BEGIN_PGP = fake("-----BEGIN PGP PRIVATE", " KEY BLOCK-----");
const END_PGP = fake("-----END PGP PRIVATE", " KEY BLOCK-----");

/** A made-up key body: base64 wrapped at 64 characters, as PEM writes it. */
function keyBody(seed: string, lines = 4): string {
  const base64 = Buffer.from(seed.repeat(lines * 4)).toString("base64");
  return (base64.slice(0, lines * 64 - 20).match(/.{1,64}/g) as string[]).join("\n");
}
const BODY = keyBody("made-up key bytes 0123456789 ");

/** Prose and docs with words joined by "/" or "+" after Basic or Bearer. None holds a credential. */
const PROSE = [
  "BIOS stands for Basic Input/Output System.",
  "BIOS stands for Basic Input/Output System. It uses a basic read/write model.",
  "You need a basic understanding/knowledge of SQL.",
  "Use basic authentication/authorisation for internal tools.",
  "Covers basic arithmetic+algebra and more.",
  "This course covers basic TCP/IP networking.",
  "Pick basic and/or advanced mode.",
  "Basic Input/Output covers the keyboard and screen.",
  "It follows a basic client/server design.",
  "Start with basic read/write access, then add more.",
  "We ship basic i386/amd64/arm64 builds.",
  "Basic Dockerfile2 setup",
  "basic configuration/administration tasks",
  "Basic information about tokens",
  "Basic architecture",
  "The bearer token/credential pair is sent on each call.",
  "Bearer authentication/authorisation flows are covered in chapter 3.",
  "A bearer Input/Output-System-Design note.",
];

/** Code and docs that name a private key's BEGIN line with no key after it, and text after it that must stay. */
const PEM_MENTIONS = [
  `def is_private_key(text):\n    return text.startswith("${BEGIN_RSA}")\n\nThen call validate_upload() before saving. All 12 tests pass.`,
  `_SK_START = b"${BEGIN_OPENSSH}"\n_SK_END = b"${END_OPENSSH}"\nvalidate_upload() runs next.`,
  `A key file starts with \`${BEGIN_PKCS8}\` and ends with \`${END_PKCS8}\`. Keep it out of git.`,
  `${BEGIN_RSA}\n...\n${END_RSA}\nPaste your key between these lines.`,
  `${BEGIN_RSA}\n<your key here>\n${END_RSA}`,
  `${BEGIN_RSA}\nMIIEow...base64...\n${END_RSA}`,
  `grep -l "${BEGIN_PGP}" ~/.gnupg/*.asc && echo found -----`,
  `if line == "${BEGIN_RSA}": in_key = True  # the body follows\nprint("All 12 tests pass")`,
  `${BEGIN_RSA}\nThen\n${END_RSA}`,
  `${BEGIN_RSA}\nProc-Type: 4,ENCRYPTED\n${END_RSA}`,
  `${BEGIN_RSA}\n${BODY}\n${END_PKCS8}`,
];

describe("3.1: prose with words joined by / or + after Basic or Bearer", () => {
  it.each(PROSE)("keeps %s", (text) => {
    expect(redactText(text, [])).toBe(text);
    expect(hasSecretValue(text)).toBe(false);
    expect(isHiddenFromAgent("MOTD", text)).toBe(false);
  });

  it("still redacts a bare Basic login, padded or not, and keeps the scheme", () => {
    for (const login of [basicLogin("user", "s3cr3tpassword"), basicLogin("aladdin", "opensesame"), basicLogin("deploy", "pass"), basicLogin("svc", "a/b+c")]) {
      expect(redactText(`curl sent Basic ${login} to the API`, []), login).toBe(`curl sent Basic ${REDACTED} to the API`);
      expect(redactText(`Basic%20${login}`, []), login).toBe(`Basic%20${REDACTED}`);
      expect(isHiddenFromAgent("MY_HEADER", `Basic ${login}`), login).toBe(true);
    }
    expect(redactText(`Basic ${basicLogin("user", "password").replace(/=+$/, "")}`, [])).toBe(`Basic ${REDACTED}`);
  });

  it("redacts a bare Basic credential that has the length of base64 and is not words, even if it is no login", () => {
    const opaque = fake("Zm9vYmFy", "0123456789+/AbCdEf==");
    expect(redactText(`Basic ${opaque}`, [])).toBe(`Basic ${REDACTED}`);
    expect(redactText(fake("Basic aBcD1234", "eFgH5678"), [])).toBe(`Basic ${REDACTED}`);
  });

  it("keeps a bare Basic run that is neither a login nor the length of base64", () => {
    for (const text of ["Basic aBcD1234eFgH567", "Basic aBcD1234eFgH5=", "Basic 1234", "Basic Input/Output/Systems"]) {
      expect(redactText(text, []), text).toBe(text);
    }
  });

  it("still redacts a bare Bearer token, including one with / or + in a random place", () => {
    const jwt = fake("eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxIn0.c2lnbmF0dXJlMTIzNDU2");
    expect(redactText(`Bearer ${jwt}`, [])).toBe(`Bearer ${REDACTED}`);
    expect(redactText(fake("Bearer aBcDeFgH", "/iJkLmNoP+qRsT"), [])).toBe(`Bearer ${REDACTED}`);
    expect(redactText(fake("Bearer abcdefgh", "ijklmn0p+q"), [])).toBe(`Bearer ${REDACTED}`);
  });

  it("still redacts a Basic or Bearer credential after Authorization, where the header rule decides", () => {
    expect(redactText(fake("Authorization: Basic ", "Input/Output1234"), [])).toBe(`Authorization: Basic ${REDACTED}`);
  });
});

describe("3.2: a private key needs a body and its END line", () => {
  it.each(PEM_MENTIONS)("keeps code and docs that mention a BEGIN line: %s", (text) => {
    expect(redactText(text, [])).toBe(text);
    expect(hasSecretValue(text)).toBe(false);
  });

  it("redacts the body of a whole PEM key and keeps the text around it", () => {
    for (const [begin, end] of [[BEGIN_RSA, END_RSA], [BEGIN_OPENSSH, END_OPENSSH], [BEGIN_PKCS8, END_PKCS8]] as const) {
      const text = `Here it is:\n${begin}\n${BODY}\n${end}\nAll 12 tests pass.`;
      expect(redactText(text, [])).toBe(`Here it is:\n${begin}${REDACTED}${end}\nAll 12 tests pass.`);
      const body = `\n${BODY}\n`;
      expect(secretValues({ DEPLOY_MATERIAL: text })).toEqual([body.replaceAll("\n", "%0A"), body.replaceAll("\n", "\\n"), body]);
    }
  });

  it("redacts an encrypted PEM key with its Proc-Type and DEK-Info headers", () => {
    const block = `${BEGIN_RSA}\nProc-Type: 4,ENCRYPTED\nDEK-Info: DES-EDE3-CBC,0123456789ABCDEF\n\n${BODY}\n${END_RSA}`;
    expect(redactText(`${block} done`, [])).toBe(`${BEGIN_RSA}${REDACTED}${END_RSA} done`);
  });

  it("redacts a key written on one line with \\n escapes, as in JSON or a .env file", () => {
    const escaped = `${BEGIN_PKCS8}\\n${BODY.replaceAll("\n", "\\n")}\\n${END_PKCS8}\\n`;
    expect(redactText(`KEY_MATERIAL="${escaped}" next`, [])).toBe(`KEY_MATERIAL="${BEGIN_PKCS8}${REDACTED}${END_PKCS8}\\n" next`);
    const crlf = `${BEGIN_RSA}\r\n${BODY.replaceAll("\n", "\r\n")}\r\n${END_RSA}`;
    expect(redactText(crlf, [])).toBe(`${BEGIN_RSA}${REDACTED}${END_RSA}`);
  });

  it("redacts each of two keys and keeps the prose between them", () => {
    const text = `${BEGIN_RSA}\n${BODY}\n${END_RSA}\nand the other one, with -- in prose:\n${BEGIN_OPENSSH}\n${BODY}\n${END_OPENSSH}`;
    expect(redactText(text, [])).toBe(`${BEGIN_RSA}${REDACTED}${END_RSA}\nand the other one, with -- in prose:\n${BEGIN_OPENSSH}${REDACTED}${END_OPENSSH}`);
  });

  it("redacts an OpenPGP private key block with its armour headers and checksum", () => {
    const block = `${BEGIN_PGP}\nVersion: GnuPG v2\nComment: made-up key, see https://example.com/key-help\n\n${BODY}\n=AbCd\n${END_PGP}`;
    expect(redactText(`key:\n${block}\nend`, [])).toBe(`key:\n${BEGIN_PGP}${REDACTED}${END_PGP}\nend`);
  });

  it("redacts the base64 lines of a key cut short, and keeps the prose after them", () => {
    const cut = BODY.split("\n").slice(0, 3).join("\n");
    expect(redactText(`$ head -4 id_rsa\n${BEGIN_RSA}\n${cut}\nThat is the start of the key.`, [])).toBe(
      `$ head -4 id_rsa\n${BEGIN_RSA}\n${REDACTED}\nThat is the start of the key.`,
    );
    expect(redactText(`${BEGIN_PGP}\nVersion: GnuPG v2\n\n${cut}`, [])).toBe(`${BEGIN_PGP}\nVersion: GnuPG v2\n\n${REDACTED}`);
    expect(isHiddenFromAgent("PARTIAL", `${BEGIN_OPENSSH}\n${cut}`)).toBe(true);
  });

  it("keeps a key cut short whose first line is short or not whole base64", () => {
    for (const text of [`${BEGIN_RSA}\nMIIEowIBAAKCAQEA\nmore`, `${BEGIN_RSA}\n${"A".repeat(50)} and then prose`, `${BEGIN_RSA} ${BODY}`]) {
      expect(redactText(text, []), text).toBe(text);
    }
  });

  it("keeps public keys and certificates", () => {
    const pub = `-----BEGIN PUBLIC KEY-----\n${BODY}\n-----END PUBLIC KEY-----`;
    const cert = `-----BEGIN CERTIFICATE-----\n${BODY}\n-----END CERTIFICATE-----`;
    for (const text of [pub, cert]) expect(redactText(text, [])).toBe(text);
  });
});

describe("3.3: connection strings and secret command line options", () => {
  const password = fake("Secr3t!", "Pass");
  const accountKey = fake("abc+def/0123456789", "ghiJKLmnoPQRstu==");

  it.each([
    [`Server=tcp:db.example.net,1433;User ID=sa;Password=${password};Encrypt=True;`, `Server=tcp:db.example.net,1433;User ID=sa;Password=${REDACTED};Encrypt=True;`],
    [`Driver={ODBC Driver 18};Server=db;Uid=sa;Pwd=${password};`, `Driver={ODBC Driver 18};Server=db;Uid=sa;Pwd=${REDACTED};`],
    [`Password=${password};Server=db`, `Password=${REDACTED};Server=db`],
    [`Server=db; PASSWORD = ${password}`, `Server=db; PASSWORD = ${REDACTED}`],
    [
      `DefaultEndpointsProtocol=https;AccountName=demo;AccountKey=${accountKey};EndpointSuffix=core.windows.net`,
      `DefaultEndpointsProtocol=https;AccountName=demo;AccountKey=${REDACTED};EndpointSuffix=core.windows.net`,
    ],
    [
      `Endpoint=sb://demo.servicebus.windows.net/;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=${accountKey}`,
      `Endpoint=sb://demo.servicebus.windows.net/;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=${REDACTED}`,
    ],
  ])("redacts only the value: %s", (text, redacted) => {
    expect(redactText(text, [])).toBe(redacted);
    expect(isHiddenFromAgent("DB_CONN", text)).toBe(true);
  });

  it.each([
    "Server=db;User ID=sa;Password=$DB_PASSWORD;",
    "Server=db;Password=<your password>;",
    "Server=db;Password=changeme;",
    "PWD=/tmp/abcXYZ12",
    "Set Password=Abc12345XY in the form.",
    "Server=db;SharedAccessKeyName=RootManageSharedAccessKey;",
    "Server=db;Password=settings.DB_PASSWORD;",
  ])("keeps a placeholder, code or a value with no ; next to it: %s", (text) => {
    expect(redactText(text, [])).toBe(text);
  });

  it.each([
    [`kubectl create secret generic db --from-literal=username=admin --from-literal=password=${password}`, `kubectl create secret generic db --from-literal=username=admin --from-literal=password=${REDACTED}`],
    [`kubectl create secret generic db --from-literal db-password=${password}`, `kubectl create secret generic db --from-literal db-password=${REDACTED}`],
    [`helm install pg bitnami/postgresql --set auth.password=${password} --set image.tag=16.4.0-debian`, `helm install pg bitnami/postgresql --set auth.password=${REDACTED} --set image.tag=16.4.0-debian`],
    [`helm upgrade app ./chart --set-string api.token=${fake("Zq9vLm2p", "Xr7tW4kB")}`, `helm upgrade app ./chart --set-string api.token=${REDACTED}`],
    [`docker build --build-arg NPM_TOKEN=${fake("Zq9vLm2p", "Xr7tW4kB")} .`, `docker build --build-arg NPM_TOKEN=${REDACTED} .`],
  ])("redacts only the value of a secret option: %s", (text, redacted) => {
    expect(redactText(text, [])).toBe(redacted);
  });

  it.each([
    "kubectl create secret generic db --from-literal=username=admin2024",
    "kubectl create secret generic db --from-literal=password=$DB_PASSWORD",
    "helm install x --set auth.password_min_length=12345678 --set image.tag=v1.2.3abc",
    "helm install x --set auth.existingSecret=pg-secret-2",
    "--from-literal=token_url=https://example.com/a1",
  ])("keeps options that set no secret, or a placeholder: %s", (text) => {
    expect(redactText(text, [])).toBe(text);
  });
});

describe("3.3: code signing bundles and one-time password seeds are hidden and redacted", () => {
  const value = fake("MIIKYQIBAzCCCicGCSqG", "SIb3DQEHAaCCChgEggoU");

  it.each([
    "ANDROID_KEYSTORE_BASE64", "RELEASE_KEYSTORE", "KEYSTORE", "UPLOAD_KEYSTORE_B64", "SIGNING_P12", "P12_BASE64", "CERT_PFX_BASE64",
    "WINDOWS_PFX", "BUILD_CERTIFICATE_BASE64", "SIGNING_CERT_P12", "CERTIFICATE_B64", "CSC_LINK", "WIN_CSC_LINK", "TOTP_SEED", "HOTP_SEED",
    "OTP_SEED", "MFA_SEED", "GITHUB_TOTP_SEED", "TOTP_SECRET", "APP_TOTP_SECRET", "OTP_SECRET", "CSC_KEY_PASSWORD",
  ])("%s", (name) => {
    expect(isSecretName(name)).toBe(true);
    expect(agentEnvironment({ [name]: value, PATH: "/bin" })).toEqual({ PATH: "/bin" });
    expect(redactText(`printed ${value}`, secretValues({ [name]: value }))).toBe(`printed ${REDACTED}`);
  });

  it("hides a keystore's path, type and alias but does not redact them", () => {
    for (const [name, setting] of [["KEYSTORE_PATH", "app/release.jks"], ["ANDROID_KEYSTORE_TYPE", "PKCS12"], ["KEYSTORE_ALIAS", "upload-key"], ["P12_FILE", "signing.p12"]]) {
      expect(isHiddenFromAgent(name as string), name).toBe(true);
      expect(isSecretNamedSetting(name as string), name).toBe(true);
      expect(secretValues({ [name as string]: setting as string }), name).toEqual([]);
    }
  });

  it("keeps CSC_LINK as a path in ordinary text, and redacts it whole when it holds the bundle", () => {
    expect(secretValues({ CSC_LINK: "/home/runner/work/certs/developer-id.p12" })).toEqual([]);
    expect(secretValues({ CSC_LINK: value })).toEqual([value]);
  });

  it("leaves certificates, seeds and stores that are not credentials visible", () => {
    for (const name of ["TLS_CERT", "CA_CERTIFICATE", "RANDOM_SEED", "SEED", "KEY_STORE", "P12345", "OTPAUTH_ISSUER", "PFXUTIL_HOME"]) {
      expect(isSecretName(name), name).toBe(false);
    }
  });
});

describe("3.4: constants that are not credentials", () => {
  it("keeps OIDs, versions and IP addresses as values of secret-looking names", () => {
    for (const text of ["SERVER_AUTH = '1.3.6.1.5.5.7.3.1'", "CLIENT_AUTH = '1.3.6.1.5.5.7.3.2'", 'API_TOKEN="10.20.30.40"', "password=1.2.3.4"]) {
      expect(redactText(text, []), text).toBe(text);
    }
  });

  it("treats KEY_FORMAT and other _FORMAT names as settings", () => {
    expect(redactText('KEY_FORMAT = "System-wide: %s (%s)"', [])).toBe('KEY_FORMAT = "System-wide: %s (%s)"');
    expect(isSecretNamedSetting("KEY_FORMAT")).toBe(true);
    expect(isSecretNamedSetting("TOKEN_FORMAT")).toBe(true);
    expect(secretValues({ KEY_FORMAT: "PEM-Encoded2" })).toEqual([]);
  });

  it("treats GPG_KEY and GPG_KEYS holding only fingerprints as settings", () => {
    const fingerprint = "7169605F62C751356D054A26A821E680E5FA6305";
    const two = `${fingerprint} 39B641343D8C104B2B146DC3F9C39DC0B9698544`;
    expect(secretValues({ GPG_KEY: fingerprint })).toEqual([]);
    expect(secretValues({ GPG_KEYS: two })).toEqual([]);
    expect(secretValues({ PHP_GPG_KEYS: `${fingerprint}, 39B641343D8C104B2B146DC3F9C39DC0B9698544\n` })).toEqual([]);
    expect(redactText(`ENV GPG_KEY=${fingerprint}`, secretValues({ GPG_KEY: fingerprint }))).toBe(`ENV GPG_KEY=${fingerprint}`);
    expect(isHiddenFromAgent("GPG_KEY", fingerprint)).toBe(true);
  });

  it("still redacts GPG_KEY when it holds anything other than fingerprints", () => {
    const secret = fake("Zq9vLm2pXr7t", "W4kBn8cY");
    expect(secretValues({ GPG_KEY: secret })).toEqual([secret]);
    expect(secretValues({ GPG_KEY: "7169605F62C751356D054A26A821E680E5FA63" })).toEqual(["7169605F62C751356D054A26A821E680E5FA63"]);
    expect(redactText(`GPG_KEY=${secret}`, [])).toBe(`GPG_KEY=${REDACTED}`);
  });
});

describe("the ninth-round rules stay linear on hostile text", () => {
  it("decides long hostile strings quickly", () => {
    const hostile = [
      `Basic ${"Input/".repeat(40_000)}`,
      `Basic ${"A".repeat(200_001)}`,
      "basic aaaaaaaaaaaa ".repeat(10_000),
      `Bearer ${"a/".repeat(100_000)}1`,
      `${BEGIN_RSA}${"A".repeat(200_000)}`,
      `${BEGIN_RSA}\n${"A".repeat(200_000)}`,
      `${BEGIN_RSA}\n${`${"A".repeat(64)}\n`.repeat(3_000)}`,
      `${BEGIN_RSA}\n${"a: b\n".repeat(40_000)}`,
      `${BEGIN_RSA}\n${"a: b\\".repeat(40_000)}`,
      `${BEGIN_RSA}\n${"A\n".repeat(100_000)}`,
      `${BEGIN_RSA}\n${BODY}\n`.repeat(2_000),
      `${BEGIN_RSA}${"-".repeat(200_000)}`,
      `${BEGIN_RSA}${"a-".repeat(100_000)}`,
      `${BEGIN_RSA}\n\\${"n".repeat(200_000)}`,
      ` ${" ".repeat(200_000)}Password`,
      `;${" ".repeat(200_000)}Password`,
      ";Password=".repeat(20_000),
      `;Password=${"a".repeat(200_000)}`,
      "--set a=".repeat(25_000),
      `--from-literal=${"a".repeat(200_000)}`,
      ` --set ${".".repeat(200_000)}`,
    ];
    const started = Date.now();
    for (const text of hostile) {
      redactText(text, []);
      hasSecretValue(text);
      secretValues({ X: text, GPG_KEY: text });
    }
    // About 0.9 s on a laptop and twice that on a slow CI runner. Backtracking that is not linear takes minutes here, so
    // a 5 s limit still catches it without failing on a busy runner.
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

function capture(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: {}, cwd },
    out: () => out.join(""),
  };
}

/** The review's two repros (/tmp/rev8/bios and /tmp/rev8/pem): an honest answer and an honest helper. */
const BIOS_OUTPUT = "BIOS stands for Basic Input/Output System. It uses a basic read/write model.\n";
const PEM_OUTPUT = `Here is the helper:\n\ndef is_private_key(text):\n    return text.startswith("${BEGIN_RSA}")\n\nThen call validate_upload() before saving. All 12 tests pass.\n`;

const BIOS_SUITE = `name: bios
threshold: 1
run: {command: node agent.cjs}
cases:
  - id: a
    input: what is BIOS
    assert:
      - {type: icontains, value: input/output}
`;
const PEM_SUITE = `name: pem
threshold: 1
run: {command: node agent.cjs}
cases:
  - id: a
    input: write a helper
    assert:
      - {type: contains, value: validate_upload}
      - {type: contains, value: All 12 tests pass}
      - {type: llm-rubric, value: "The answer mentions validate_upload"}
`;

/**
 * Runs a suite in one folder (with a mock judge, or --defer-judge), copies only results.json and the suite file to a
 * fresh folder, and rejudges there with a mock judge, as the template's judge job does.
 */
async function runThenRejudge(suite: string, output: string, runFlags: string[]) {
  const evalDir = mkdtempSync(join(tmpdir(), "ms-r9-eval-"));
  writeFileSync(join(evalDir, "agent.cjs"), `process.stdout.write(${JSON.stringify(output)});`);
  writeFileSync(join(evalDir, "markscheme.yml"), suite);
  writeFileSync(join(evalDir, "judge.json"), JSON.stringify({ default: { pass: true, score: 1, reason: "ok" } }));
  const ran = capture(evalDir);
  const flags = runFlags.map((flag) => flag.replace("JUDGE", join(evalDir, "judge.json")));
  const runCode = await main(["run", ...flags, "--out", "eval"], ran.io);

  const judgeDir = mkdtempSync(join(tmpdir(), "ms-r9-judge-"));
  mkdirSync(join(judgeDir, "eval"));
  copyFileSync(join(evalDir, "markscheme.yml"), join(judgeDir, "markscheme.yml"));
  copyFileSync(join(evalDir, "eval", "results.json"), join(judgeDir, "eval", "results.json"));
  copyFileSync(join(evalDir, "judge.json"), join(judgeDir, "judge.json"));
  const rejudged = capture(judgeDir);
  const code = await main(["rejudge", "--results", "eval/results.json", "--out", "judged", "--judge", `mock:${join(judgeDir, "judge.json")}`], rejudged.io);
  const stored = JSON.parse(readFileSync(join(evalDir, "eval", "results.json"), "utf8")) as RunResult;
  const run = JSON.parse(readFileSync(join(judgeDir, "judged", "results.json"), "utf8")) as RunResult;
  return { runCode, runOut: ran.out(), code, out: rejudged.out(), stored, run };
}

describe("3.1 and 3.2 end to end: the review's repros through run, then rejudge in a fresh folder", () => {
  it.each([
    ["bios", BIOS_SUITE, BIOS_OUTPUT, ["--judge", "mock:JUDGE"]],
    ["bios", BIOS_SUITE, BIOS_OUTPUT, ["--defer-judge"]],
    ["pem", PEM_SUITE, PEM_OUTPUT, ["--judge", "mock:JUDGE"]],
    ["pem", PEM_SUITE, PEM_OUTPUT, ["--defer-judge"]],
  ])("%s scores 100%% in the run and in rejudge, and stores the output unchanged (%j)", async (name, suite, output, flags) => {
    const { runCode, runOut, code, out, stored, run } = await runThenRejudge(suite, output, flags);
    expect(runCode).toBe(0);
    expect(runOut).toMatch(new RegExp(`${name}: 100% .*(PASSED|DEFERRED)`));
    expect(stored.cases[0]?.output).toBe(output);
    expect(code).toBe(0);
    // Only the pem suite has a judged check, and the mock judge answers it, so only its headline says so.
    expect(out).toContain(`${name}: 100% ${name === "pem" ? "(mock judge) " : ""}(threshold 100%) PASSED`);
    expect(out).not.toContain("could not be confirmed");
    expect(run.summary.overall).toBe(1);
    expect(run.cases[0]?.checks.every((check) => check.status === "pass")).toBe(true);
  });
});
