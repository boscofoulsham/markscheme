// Eighth round, review 3.1 to 3.3.
// 3.1: ordinary code was redacted as a credential. `password = hashlib.sha256(raw.encode())` became
// `password = ***(raw.encode())`, so an honest coding agent passed a contains check in the run and failed it on
// rejudge. The parameter, header, Authorization, assignment and config line rules now refuse a value that is code: a
// call, an index, a member path or part of a longer expression (isCodeExpression). A whole quoted string is a literal.
// 3.2: a secret with spaces or a line break around it in the environment was not redacted when printed trimmed.
// 3.3: KUBE_CONFIG_DATA, MNEMONIC and SEED_PHRASE were neither hidden nor redacted, and the path in
// GOOGLE_APPLICATION_CREDENTIALS was redacted wherever it appeared.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { agentEnvironment, hasSecretValue, hiddenVariableNames, isHiddenFromAgent, isSecretName, redactText, secretValues } from "../src/secrets.ts";
import type { RunResult } from "../src/types.ts";

/** Builds a made-up token from two parts, so no secret scanner reads a whole token in this file. */
function fake(prefix: string, rest: string): string {
  return prefix + rest;
}

/** The review's repro lines (/tmp/rev7/sec3.ts and /tmp/rev7/code). */
const REVIEW_LINES = [
  "    password = hashlib.sha256(raw.encode()).hexdigest()",
  "token = uuid.uuid4().hex",
  "secret = base64.b64encode(os.urandom(32))",
  "token = secrets.token_hex(32)",
  "  token: crypto.randomUUID()",
  "api_key = os.getenv('OPENAI_API_KEY')",
  "password = bcrypt.hashpw(pw, bcrypt.gensalt())",
  "token = Base64.encode(bytes)",
  "token = sha256Hex(body)",
  "auth = HTTPBasicAuth(user, pw)",
  "secret = Fernet.generate_key()",
  "link = build(user, token=make_token3(user))",
  "api_key = settings.API_KEY_V2",
];

/** Real code and docs that read a secret from the environment or a setting, or make or hash one. None holds a secret. */
const CODE = {
  python: [
    'api_key = os.environ["OPENAI_API_KEY"]',
    'api_key = os.environ.get("OPENAI_API_KEY2")',
    'password = os.getenv("DB_PASSWORD_2")',
    "secret_key = settings.SECRET_KEY",
    'token = config.get("auth", "token2")',
    'token = request.headers["X-Auth-Token2"]',
    'password = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt, 100000)',
    "secret = secrets.token_urlsafe(32)",
    'token = jwt.encode(payload, key, algorithm="HS256")',
    "password = bcrypt.hashpw(pw.encode(), bcrypt.gensalt(12))",
    "token = self.token2",
    "api_key = cfg.openai.api_key2",
    "password = make_password2(raw) + salt",
    "secret = hmac.new(key2, msg, hashlib.sha256).hexdigest()",
    "password: str = hashlib.sha256(raw).hexdigest()",
    "    token = Token2.objects.create(user=user)",
    'client = OpenAI(api_key=os.environ["OPENAI_API_KEY"])',
    "client = Anthropic(api_key=settings.ANTHROPIC_KEY_2)",
    'resp = requests.get(url, params={"token": tok}, headers={"Authorization": f"Bearer {tok}"})',
    'session = boto3.Session(aws_secret_access_key=os.environ["AWS_SECRET_ACCESS_KEY"])',
    'url = f"{base}?token={token}"',
    "token = make_token3(user) if user else None",
    "token = cache2 or fetch_token()",
    "secret = key2 % params",
    'API_KEY = os.environ["API_KEY"]',
    'SECRET_KEY = os.environ.get("DJANGO_SECRET_KEY2", "")',
    "SECRET_KEY = get_random_secret_key2()",
    'DB_PASSWORD = env.str("DB_PASSWORD2")',
  ],
  javascript: [
    "const apiKey = process.env.OPENAI_API_KEY;",
    "  apiKey: process.env.OPENAI_API_KEY_2,",
    '  token: crypto.randomBytes(32).toString("hex"),',
    "  password: await bcrypt.hash(password, 10),",
    '  secret: crypto.createHmac("sha256", key2).digest("hex"),',
    "  token: jwt.sign({ sub: user.id }, process.env.JWT_SECRET2),",
    "  token: uuidv4(),",
    "  api_key: config.apiKey2,",
    "  api_key: config?.openai?.apiKey2,",
    "  token: session!.token2,",
    'headers: { "x-api-key": config.apiKey2 }',
    "headers: { 'x-api-key': getKey2() }",
    "headers: { Authorization: `Bearer ${token}` }",
    "headers.Authorization = makeAuth2(user);",
    "export const API_KEY = process.env.API_KEY_2!;",
    'const TOKEN = process.env.GITHUB_TOKEN ?? "";',
    "  password: hashSync2(raw, salt),",
    "  token: tokens2[0],",
    "token = getToken2() || fallback",
    "  token: cached2 ?? (await refresh())",
    "  token: ready2 ? current : null,",
    '  token: Buffer.from(raw2).toString("base64"),',
  ],
  go: [
    '\tToken: os.Getenv("API_TOKEN2"),',
    "\tPassword: hex.EncodeToString(sum2[:]),",
    "token := uuid.New().String()",
    'password := os.Getenv("DB_PASSWORD")',
    "\tSecret: base64.StdEncoding.EncodeToString(key),",
    "\tAPIKey: cfg.APIKey2,",
  ],
  ruby: [
    "token = SecureRandom.hex(32)",
    "token = SecureRandom.urlsafe_base64",
    "password = Digest::SHA256.hexdigest(raw)",
    "secret = Rails.application.credentials.secret_key_base",
    "api_key = ENV['OPENAI_API_KEY']",
    "api_key = ENV.fetch('STRIPE_KEY2')",
    "  password: BCrypt::Password.create(raw2),",
  ],
  java: [
    'String password = System.getenv("DB_PASSWORD");',
    'private static final String API_KEY = System.getenv("API_KEY_2");',
    "static final String SECRET_KEY = Base64.getEncoder().encodeToString(key2);",
    "val token = UUID.randomUUID().toString()",
    'var apiKey = Configuration["ApiKey2"];',
    "    password = passwordEncoder.encode(rawPassword2);",
    "    token = Jwts.builder().setSubject(user2).compact();",
  ],
  shell: [
    "export API_KEY=$(cat /run/secrets/api_key)",
    "TOKEN=$(openssl rand -hex 32)",
    'PASSWORD="$(echo -n "$RAW" | sha256sum)"',
    "export GITHUB_TOKEN=${{ secrets.GITHUB_TOKEN }}",
    "API_KEY=${API_KEY:-}",
    "DB_PASSWORD=`cat ~/.pgpass2`",
  ],
  yaml: [
    "  password: ${DB_PASSWORD}",
    "  token: ${{ secrets.NPM_TOKEN }}",
    '  token: "{{ vault_token }}"',
    "  password: {{ .Values.db.password2 }}",
    "  api_key: !ENV ${API_KEY}",
    "POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-postgres}",
    "    secret: settings.webhook_secret2",
  ],
  dotenv: ["API_KEY=your-api-key-here", `OPENAI_API_KEY=${fake("sk", "-...")}`, "DB_PASSWORD=", "SECRET_KEY=changeme", `STRIPE_SECRET_KEY=${fake("sk_test", "_xxxxxxxxxxxxxxxxxxxx")}`],
  docs: [
    "Set `password = os.environ['DB_PASSWORD']` in settings.py.",
    "Use `token = secrets.token_hex(32)` to make a token.",
    "The token = uuid.uuid4().hex line makes a new id.",
    'Read it with `api_key = os.getenv("API_KEY_2")`.',
    "In Ruby, `token = SecureRandom.urlsafe_base64` gives a URL-safe token.",
  ],
};

/** Literal secrets in assignments, config lines, parameters and headers. Each must still be redacted. */
const LITERALS = [
  'password = "hunter2hunter2"',
  "password = 'Zq9vLm2pXr7t'",
  "password = Zq9vLm2pXr7t",
  "password: Zq9vLm2pXr7t",
  "token: a1b2c3d4e5f6g7h8",
  'api_key = "9f8e7d6c5b4a39281706"',
  "API_KEY=9f8e7d6c5b4a39281706",
  "export API_KEY=9f8e7d6c5b4a39281706 && npm start",
  "DB_PASSWORD=Zq9vLm2pXr7t ./run.sh",
  "PGPASSWORD=Zq9vLm2pXr7t psql -h db",
  "  - password: Zq9vLm2pXr7t # prod",
  `aws_secret_access_key = ${fake("wJalrXUtnFEMI/K7MDENG", "/bPxRfiCYEXAMPLEKEY")}`,
  'client_secret: "Abc123Def456Ghi"',
  "https://x.test/cb?token=a1b2c3d4e5f6g7h8&x=1",
  "Authorization: Bearer abc123def456ghi789",
  '"Authorization": "Bearer abc123def456ghi789"',
  "x-api-key: 9f8e7d6c5b4a39281706",
  '{"password": "Zq9vLm2pXr7t"}',
  // A quoted string is a literal, even when it is written like a dotted name.
  `token: "${fake("ya29", ".a0AfH6SMBx3jdk_ab12")}"`,
  `token: ${fake("ya29", ".a0AfH6SMBx3jdk_ab12")}`,
  'password = "abc.def123"',
  'password = "Summer2024.Winter"',
  'SECRET_KEY = "django-insecure-9f8e7d6c5b4a3928"',
  "secret = 'Zq9vLm2pXr7t'  # rotate monthly",
  "password=Zq9vLm2pXr7t; user=bob",
  'token = "a1b2c3d4e5f6" + suffix',
  "token = 'a1b2c3d4e5f6'.strip()",
];

describe("3.1: code where a credential would go is not a credential", () => {
  it.each(REVIEW_LINES)("keeps the review's line %j", (line) => {
    expect(redactText(line, [])).toBe(line);
    expect(hasSecretValue(line)).toBe(false);
  });

  for (const [language, lines] of Object.entries(CODE)) {
    it.each(lines)(`keeps ${language} %j`, (line) => {
      expect(redactText(line, [])).toBe(line);
      expect(hasSecretValue(line)).toBe(false);
    });
  }

  it("keeps a whole program that hashes a password and reads keys from the environment", () => {
    const program = Object.values(CODE).flat().join("\n");
    expect(redactText(program, [])).toBe(program);
  });

  it.each(LITERALS)("still redacts the literal secret in %j", (line) => {
    const out = redactText(line, []);
    expect(out).toContain("***");
    expect(hasSecretValue(line)).toBe(true);
  });

  it("redacts the literal and keeps the code around it", () => {
    expect(redactText('token = "a1b2c3d4e5f6" + suffix', [])).toBe('token = "***" + suffix');
    expect(redactText("export API_KEY=9f8e7d6c5b4a39281706 && npm start", [])).toBe("export API_KEY=*** && npm start");
    expect(redactText("password = Zq9vLm2pXr7t", [])).toBe("password = ***");
  });

  it("refuses a value followed by a call or an index, but not one followed by a space and a word", () => {
    expect(redactText("password = Zq9vLm2pXr7t(raw)", [])).toBe("password = Zq9vLm2pXr7t(raw)");
    expect(redactText("password = Zq9vLm2pXr7t[0]", [])).toBe("password = Zq9vLm2pXr7t[0]");
    expect(redactText("password = Zq9vLm2pXr7t for the admin user", [])).toBe("password = *** for the admin user");
  });

  it("a token in a known format is redacted whatever code is around it", () => {
    const token = fake("ghp", "_aB3dE5fG7hJ9kL1mN0pQ2rS4tU6vW8xY0zA2");
    expect(redactText(`token = ${token}.strip()`, [])).toBe("token = ***.strip()");
    expect(redactText(`Authorization: Bearer ${fake("ya29", ".a0AfH6SMBx3jdk_ab12")}`, [])).toBe("Authorization: Bearer ***");
  });

  it("an environment secret is still redacted wherever it appears in code", () => {
    expect(redactText("password = hashlib.sha256(Zq9vLm2pXr7t)", ["Zq9vLm2pXr7t"])).toBe("password = hashlib.sha256(***)");
  });

  it("decides long hostile code quickly", () => {
    const hostile = [
      `password = ${"a.".repeat(100_000)}b(`,
      `token = ${"Ab1".repeat(70_000)}(`,
      `${"password = x(\n".repeat(20_000)}`,
      `API_KEY=${"9".repeat(200_000)} ${"+ ".repeat(50_000)}`,
      `token: ${"a::".repeat(70_000)}`,
      `Authorization: Bearer "${"a1".repeat(100_000)}`,
    ];
    const started = Date.now();
    for (const text of hostile) {
      redactText(text, []);
      hasSecretValue(text);
      secretValues({ X: text });
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("3.2: a secret with spaces or a line break around it", () => {
  it("redacts the value as printed trimmed, as well as the exact value", () => {
    const secrets = secretValues({ DB_PASSWORD: "Zq9vLm2pXr7t\n", API_KEY: "  9f8e7d6c5b4a\t" });
    expect(secrets).toEqual(expect.arrayContaining(["Zq9vLm2pXr7t\n", "Zq9vLm2pXr7t", "  9f8e7d6c5b4a\t", "9f8e7d6c5b4a"]));
    expect(redactText("connecting with Zq9vLm2pXr7t.\n", secrets)).toBe("connecting with ***.\n");
  });

  it("adds no trimmed form shorter than 8 characters, and no duplicate", () => {
    // The escaped copies of the line break are 8 characters or more, so they count (eleventh round, review 3.1).
    expect(secretValues({ DB_PASSWORD: "abc1234\n" })).toEqual(["abc1234%0A", "abc1234\\n", "abc1234\n"]);
    expect(secretValues({ DB_PASSWORD: "Zq9vLm2pXr7t" })).toEqual(["Zq9vLm2pXr7t"]);
  });

  it("does not redact a published default password with a line break after it", () => {
    expect(secretValues({ POSTGRES_PASSWORD: "postgres\n" })).toEqual([]);
  });

  it("does not trim the values of variables whose whole value is not redacted", () => {
    expect(secretValues({ TOKEN_URL: "  https://auth.example.com/token\n", PLAIN: " ordinary-value-here " })).toEqual([]);
  });
});

describe("3.3: kubeconfigs, wallet phrases and credential file paths", () => {
  const NEW_SECRET_NAMES = [
    "KUBE_CONFIG_DATA", "KUBE_CONFIG", "PROD_KUBE_CONFIG_DATA", "KUBECONFIG_DATA", "STAGING_KUBECONFIG_DATA", "MNEMONIC",
    "WALLET_MNEMONIC", "DEPLOYER_MNEMONIC_1", "SEED_PHRASE", "SEEDPHRASE", "WALLET_SEED_PHRASE", "RECOVERY_PHRASE",
    "WALLET_SEED", "mnemonic",
  ];
  const STILL_VISIBLE = ["KUBECONFIG", "SEED", "RANDOM_SEED", "PYTHONHASHSEED", "KUBE_NAMESPACE", "KUBE_CONTEXT"];
  const PHRASE = "abandon ability able about above absent absorb abstract absurd abuse access accident";

  it.each(NEW_SECRET_NAMES)("hides %s and redacts its whole value", (name) => {
    expect(isSecretName(name)).toBe(true);
    expect(isHiddenFromAgent(name, PHRASE)).toBe(true);
    expect(agentEnvironment({ [name]: PHRASE, PATH: "/bin" })).toEqual({ PATH: "/bin" });
    expect(secretValues({ [name]: PHRASE })).toEqual([PHRASE.replaceAll(" ", "%20"), PHRASE, PHRASE.replaceAll(" ", "+")]);
  });

  it.each(STILL_VISIBLE)("leaves %s visible", (name) => {
    expect(isSecretName(name)).toBe(false);
    expect(isHiddenFromAgent(name, "42")).toBe(false);
  });

  it("hides GOOGLE_APPLICATION_CREDENTIALS but keeps the path it holds in ordinary text", () => {
    const path = "/home/runner/work/_temp/gha-creds-1a2b3c4d5e.json";
    const env = { GOOGLE_APPLICATION_CREDENTIALS: path };
    expect(isHiddenFromAgent("GOOGLE_APPLICATION_CREDENTIALS", path)).toBe(true);
    expect(hiddenVariableNames(env)).toEqual(["GOOGLE_APPLICATION_CREDENTIALS"]);
    expect(secretValues(env)).toEqual([]);
    const line = `export GOOGLE_APPLICATION_CREDENTIALS=${path}`;
    expect(redactText(line, secretValues(env))).toBe(line);
  });

  it.each([
    ["a Windows path", "C:\\Users\\runneradmin\\keys\\sa.json"],
    ["a relative file name", "service-account-2.json"],
    ["a path with a line break after it", "/tmp/creds/key.json\n"],
  ])("treats %s in a credential file variable as a setting", (_label, path) => {
    for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CREDENTIALS", "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"]) {
      expect(isHiddenFromAgent(name, path), name).toBe(true);
      expect(secretValues({ [name]: path }), name).toEqual([]);
    }
  });

  it("redacts the whole value when the variable holds the JSON key itself, or anything that is not a path", () => {
    const json = '{"type": "service_account", "project_id": "demo", "client_email": "sa@demo.iam.gserviceaccount.com"}';
    expect(secretValues({ GOOGLE_APPLICATION_CREDENTIALS: json })).toContain(json);
    expect(secretValues({ GOOGLE_CREDENTIALS: `\n${json}\n` })).toContain(json);
    const base64 = Buffer.from(json).toString("base64");
    expect(secretValues({ GOOGLE_CREDENTIALS: base64 })).toContain(base64);
  });

  it("other credential names still redact a path whole, as before", () => {
    expect(secretValues({ DOCKER_CREDENTIALS: "/home/someone/creds.json" })).toEqual([
      "%2Fhome%2Fsomeone%2Fcreds.json",
      "\\/home\\/someone\\/creds.json",
      "/home/someone/creds.json",
    ]);
  });
});

function capture(cwd: string, env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env, cwd },
    out: () => out.join(""),
  };
}

/** The review's code-writing agent (/tmp/rev7/code), with more of the review's lines and a credential file path. */
const CREDENTIAL_PATH = "/tmp/gha-creds-1a2b3c4d5e.json";
const AGENT_OUTPUT = [
  "def hash_password(raw):",
  "    password = hashlib.sha256(raw.encode()).hexdigest()",
  "    return password",
  "",
  ...REVIEW_LINES,
  `export GOOGLE_APPLICATION_CREDENTIALS=${CREDENTIAL_PATH}`,
  "",
].join("\n");

const CONTAINS = ["hashlib.sha256(", "password = hashlib.sha256(raw.encode()).hexdigest()", "token = uuid.uuid4().hex", "token=make_token3(user)", "settings.API_KEY_V2", CREDENTIAL_PATH];

const SUITE = `name: code-agent
threshold: 1
run:
  command: node agent.cjs
cases:
  - id: hash
    input: write a password hasher
    assert:
${CONTAINS.map((value) => `      - { type: contains, value: ${JSON.stringify(value)} }`).join("\n")}
      - { type: exit-code, value: 0 }
      - { type: llm-rubric, value: The code hashes the password with SHA-256. }
`;

/**
 * Runs SUITE in one folder (with a mock judge, or --defer-judge), copies only results.json and the suite file to a
 * fresh folder, and rejudges there with a mock judge, as the template's judge job does.
 */
async function runThenRejudge(runFlags: string[]) {
  const evalDir = mkdtempSync(join(tmpdir(), "ms-r8-eval-"));
  writeFileSync(join(evalDir, "agent.cjs"), `process.stdout.write(${JSON.stringify(AGENT_OUTPUT)});`);
  writeFileSync(join(evalDir, "markscheme.yml"), SUITE);
  writeFileSync(join(evalDir, "judge.json"), JSON.stringify({ default: { pass: true, score: 1, reason: "ok" } }));
  const env = { GOOGLE_APPLICATION_CREDENTIALS: CREDENTIAL_PATH };
  const ran = capture(evalDir, env);
  const flags = runFlags.map((flag) => flag.replace("JUDGE", join(evalDir, "judge.json")));
  const runCode = await main(["run", ...flags, "--out", "eval"], ran.io);

  const judgeDir = mkdtempSync(join(tmpdir(), "ms-r8-judge-"));
  mkdirSync(join(judgeDir, "eval"));
  copyFileSync(join(evalDir, "markscheme.yml"), join(judgeDir, "markscheme.yml"));
  copyFileSync(join(evalDir, "eval", "results.json"), join(judgeDir, "eval", "results.json"));
  copyFileSync(join(evalDir, "judge.json"), join(judgeDir, "judge.json"));
  const rejudged = capture(judgeDir, env);
  const code = await main(["rejudge", "--results", "eval/results.json", "--out", "judged", "--judge", `mock:${join(judgeDir, "judge.json")}`], rejudged.io);
  const stored = JSON.parse(readFileSync(join(evalDir, "eval", "results.json"), "utf8")) as RunResult;
  const run = JSON.parse(readFileSync(join(judgeDir, "judged", "results.json"), "utf8")) as RunResult;
  return { runCode, runOut: ran.out(), code, out: rejudged.out(), stored, run };
}

describe("3.1 end to end: a code-writing agent through run, then rejudge in a fresh folder", () => {
  it("scores 100% in a judged run and in rejudge, and stores the code unchanged", async () => {
    const { runCode, runOut, code, out, stored, run } = await runThenRejudge(["--judge", "mock:JUDGE"]);
    expect(runCode).toBe(0);
    expect(runOut).toContain("code-agent: 100% (mock judge) (threshold 100%) PASSED");
    expect(stored.cases[0]?.output).toBe(AGENT_OUTPUT);
    expect(code).toBe(0);
    expect(out).toContain("code-agent: 100% (mock judge) (threshold 100%) PASSED");
    expect(out).not.toContain("fails on stored outputs that hide text");
    expect(run.summary.overall).toBe(1);
    expect(run.cases[0]?.checks.every((check) => check.status === "pass")).toBe(true);
  });

  it("scores 100% after run --defer-judge, as in the three-job template", async () => {
    const { runCode, code, out, stored, run } = await runThenRejudge(["--defer-judge"]);
    expect(runCode).toBe(0);
    expect(stored.cases[0]?.output).toBe(AGENT_OUTPUT);
    expect(code).toBe(0);
    expect(out).toContain("code-agent: 100% (mock judge) (threshold 100%) PASSED");
    expect(run.summary.overall).toBe(1);
  });
});
