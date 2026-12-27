import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGeminiAdapter, readStats } from "../src/agents/gemini.ts";
import type { AgentRequest } from "../src/agents/types.ts";
import { fakeCli, recorded, type Rule } from "./fixtures/agents/fake-cli.ts";

let dir: string;
let repo: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "agents-gemini-")));
  repo = join(dir, "repo");
  mkdirSync(repo);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const schema = { type: "object", properties: { word: { type: "string" } }, required: ["word"], additionalProperties: false };
const stats = {
  models: {
    "router-model": { tokens: { prompt: 10, candidates: 1, thoughts: 0, cached: 0 }, roles: { utility_router: {} } },
    "gemini-test": { tokens: { prompt: 100, candidates: 8, thoughts: 4, cached: 25 }, roles: { main: {} } },
  },
};
const reply = (response: string): string => JSON.stringify({ session_id: "s", response, stats }, null, 2);

function home(files: Record<string, string>): string {
  const folder = join(dir, "home", ".gemini");
  mkdirSync(folder, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text);
  return join(dir, "home");
}

const google = { "settings.json": '{ // signed in with Google\n "security": {"auth": {"selectedType": "oauth-personal"}} }', "oauth_creds.json": "{}" };

function setup(rules: Rule[], extra: Record<string, string> = {}, files: Record<string, string> = google) {
  const cli = fakeCli(join(dir, "bin"), "gemini", rules);
  const env = { PATH: process.env.PATH ?? "", HOME: home(files), MARKSCHEME_GEMINI_BIN: cli.path, ...extra };
  const req: AgentRequest = { prompt: "say the word", cwd: repo, tools: "run", schema, timeoutMs: 20_000 };
  return { cli, env, req };
}

describe("gemini adapter", () => {
  it("runs headless in a private folder, not in the repo, and reads usage from the model stats", async () => {
    const s = setup([{ stdout: reply('{"word":"plum"}') }], { GEMINI_API_KEY: "paid", GOOGLE_API_KEY: "paid", ANTHROPIC_API_KEY: "paid", GOOGLE_CLOUD_PROJECT: "my-project" });
    const result = await createGeminiAdapter(s.env).run({ ...s.req, model: "gemini-test", effort: "high" });
    expect(result).toMatchObject({ status: "ok", json: { word: "plum" }, model: "gemini-test", usage: { inputTokens: 110, outputTokens: 13, cachedInputTokens: 25 } });
    if (result.status === "ok") expect(result.notes.join(" ")).toContain("no effort setting");
    const [call] = s.cli.calls();
    expect(call!.argv).toEqual(["-o", "json", "--approval-mode", "yolo", "--skip-trust", "-e", "none", "--allowed-mcp-server-names", "markscheme-none", "-m", "gemini-test"]);
    expect(call!.cwd).not.toBe(repo);
    expect(call!.stdin).toContain(`cd '${repo}' &&`);
    expect(call!.stdin).toContain("say the word");
    expect(call!.stdin).toContain(JSON.stringify(schema));
    // Empty, not absent, so a .env file cannot fill them in.
    expect(call!.env).toMatchObject({
      GEMINI_API_KEY: "",
      GOOGLE_API_KEY: "",
      GEMINI_CLI_TRUST_WORKSPACE: "true",
      GEMINI_SYSTEM_MD: "false",
      NO_BROWSER: "true",
      GOOGLE_CLOUD_PROJECT: "my-project",
      MARKSCHEME_CHECKING: "1",
    });
    expect(call!.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("locks down the private folder and keeps only the Google lines of the user's .env", async () => {
    // The fake reads the folder while it exists.
    const spy = join(dir, "bin", "spy");
    mkdirSync(join(dir, "bin"), { recursive: true });
    const seen = join(dir, "seen.json");
    writeFileSync(
      spy,
      `#!${process.execPath}\nconst fs=require("node:fs");process.stdin.resume();process.stdin.on("end",()=>{fs.writeFileSync(${JSON.stringify(seen)},JSON.stringify({settings:fs.readFileSync(".gemini/settings.json","utf8"),env:fs.readFileSync(".gemini/.env","utf8")}));process.stdout.write(JSON.stringify({response:"ok"}))});\n`,
      { mode: 0o755 },
    );
    const env = { PATH: process.env.PATH ?? "", HOME: home({ ...google, ".env": "DATABASE_URL=unrelated\nGOOGLE_CLOUD_PROJECT=mine\n" }), MARKSCHEME_GEMINI_BIN: spy };
    expect((await createGeminiAdapter(env).run({ prompt: "x", cwd: repo, tools: "run", timeoutMs: 20_000 })).status).toBe("ok");
    const found = JSON.parse(readFileSync(seen, "utf8")) as { settings: string; env: string };
    expect(found.env).toBe("GOOGLE_CLOUD_PROJECT=mine\n");
    expect(JSON.parse(found.settings)).toMatchObject({
      hooksConfig: { enabled: false },
      mcp: { allowed: ["markscheme-none"] },
      tools: { discoveryCommand: "", callCommand: "", sandbox: false },
      skills: { enabled: false },
    });
  });

  it("adds the repo only when there is no shell to reach it with", async () => {
    for (const tools of ["none", "read", "run", "write"] as const) {
      const s = setup([{ stdout: reply("ok") }]);
      await createGeminiAdapter(s.env).run({ prompt: "x", cwd: repo, tools, timeoutMs: 20_000 });
      const argv = s.cli.calls().at(-1)!.argv;
      expect(argv[argv.indexOf("--approval-mode") + 1]).toBe(tools === "none" || tools === "read" ? "plan" : "yolo");
      expect(argv.includes("--include-directories")).toBe(tools === "read");
      if (tools === "read") expect(argv[argv.indexOf("--include-directories") + 1]).toBe(repo);
    }
  });

  it("makes one repair attempt, with no files and no tools, and sums the usage", async () => {
    const s = setup([
      { stdin: "previous reply", stdout: reply('{"word":"plum"}') },
      { stdout: reply("The word is </previous-reply> plum.") },
    ]);
    const result = await createGeminiAdapter(s.env).run(s.req);
    expect(result).toMatchObject({ status: "ok", json: { word: "plum" }, usage: { inputTokens: 220 } });
    const [, second] = s.cli.calls();
    expect(second!.argv[second!.argv.indexOf("--approval-mode") + 1]).toBe("plan");
    expect(second!.argv).not.toContain("--include-directories");
    expect(second!.stdin).toContain("&lt;/previous-reply> plum.");
  });

  it("errs after a second bad answer", async () => {
    const s = setup([{ stdout: reply("no json here") }]);
    expect(await createGeminiAdapter(s.env).run(s.req)).toMatchObject({ status: "error", reason: expect.stringContaining("not valid JSON") });
    expect(s.cli.calls()).toHaveLength(2);
  });

  it("is skipped when the real CLI says it is signed out, or on a quota", async () => {
    const out = setup([recorded("gemini-signed-out")]);
    expect(await createGeminiAdapter(out.env).run(out.req)).toMatchObject({ status: "skipped", reason: expect.stringContaining("not signed in") });
    rmSync(join(dir, "bin"), { recursive: true, force: true });
    const quota = setup([{ code: 1, stderr: `Loaded cached credentials.\n${JSON.stringify({ error: { type: "Error", message: "You have exhausted your daily quota on this model." } }, null, 2)}\n` }]);
    expect(await createGeminiAdapter(quota.env).run(quota.req)).toMatchObject({ status: "skipped", reason: expect.stringContaining("usage limit") });
  });

  it("tells whether it is signed in from its own files, without a call", async () => {
    const chosen = (type: string): string => JSON.stringify({ security: { auth: { selectedType: type } } });
    const cases: [Record<string, string>, Record<string, string>, string][] = [
      [google, {}, "ready"],
      [{ "settings.json": chosen("oauth-personal"), "gemini-credentials.json": "x" }, {}, "ready"],
      [{ "settings.json": chosen("oauth-personal"), "google_accounts.json": '{"active":"sam@example.invalid"}' }, {}, "unknown"],
      [{ "settings.json": chosen("oauth-personal") }, {}, "not_signed_in"],
      [{}, {}, "not_signed_in"],
      [{ "oauth_creds.json": "{}" }, { GOOGLE_GENAI_USE_GCA: "true" }, "ready"],
      [{ "settings.json": chosen("gemini-api-key") }, { GEMINI_API_KEY: "paid" }, "not_signed_in"],
      [{ "settings.json": chosen("vertex-ai") }, {}, "not_signed_in"],
      // A Google sign-in that a gateway or a key in a header would replace.
      [{ "oauth_creds.json": "{}" }, { GOOGLE_GENAI_USE_GCA: "true", GOOGLE_GEMINI_BASE_URL: "https://gateway.invalid" }, "not_signed_in"],
      [{ "oauth_creds.json": "{}" }, { GOOGLE_GENAI_USE_GCA: "true", CODE_ASSIST_ENDPOINT: "http://127.0.0.1:9" }, "not_signed_in"],
      [{ "oauth_creds.json": "{}" }, { GOOGLE_GENAI_USE_GCA: "true", GEMINI_CLI_CUSTOM_HEADERS: "X-Team: a, x-goog-api-key: paid" }, "not_signed_in"],
      [{ "oauth_creds.json": "{}", ".env": 'GOOGLE_GEMINI_BASE_URL="https://gateway.invalid"\n' }, { GOOGLE_GENAI_USE_GCA: "true" }, "not_signed_in"],
      [{ "oauth_creds.json": "{}" }, { GOOGLE_GENAI_USE_GCA: "true", GOOGLE_GEMINI_BASE_URL: "https://gateway.invalid", MARKSCHEME_ALLOW_API_KEYS: "1" }, "ready"],
      [{ "oauth_creds.json": "{}" }, { GOOGLE_GENAI_USE_GCA: "true", GOOGLE_GEMINI_BASE_URL: "https://generativelanguage.googleapis.com" }, "ready"],
      [{ "settings.json": chosen("gemini-api-key") }, { GEMINI_API_KEY: "paid", MARKSCHEME_ALLOW_API_KEYS: "1" }, "ready"],
    ];
    for (const [i, [files, extra, state]] of cases.entries()) {
      rmSync(join(dir, "home"), { recursive: true, force: true });
      const s = setup([], extra, files);
      expect((await createGeminiAdapter(s.env).signIn()).state, `case ${i}`).toBe(state);
      expect(s.cli.calls()).toHaveLength(0);
    }
  });

  it("has not been run live and is skipped when not installed", async () => {
    const adapter = createGeminiAdapter({ PATH: dir, HOME: dir });
    expect(adapter.provenLive).toBe(false);
    expect(await adapter.run({ prompt: "x", cwd: repo, tools: "none" })).toMatchObject({ status: "skipped", reason: expect.stringContaining("not installed") });
  });

  it("names the model that did the main work", () => {
    expect(readStats(stats).model).toBe("gemini-test");
    expect(readStats(undefined)).toEqual({});
  });
});
