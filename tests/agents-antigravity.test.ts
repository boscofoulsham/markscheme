import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAntigravityAdapter, readUsage, runSettings } from "../src/agents/antigravity.ts";
import { createAdapters } from "../src/agents/index.ts";
import type { AgentRequest } from "../src/agents/types.ts";
import { runSetup } from "../src/setup/index.ts";
import { fakeCli, recorded, type Rule } from "./fixtures/agents/fake-cli.ts";

let dir: string;
let repo: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "agents-antigravity-")));
  repo = join(dir, "repo");
  mkdirSync(repo);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const schema = { type: "object", properties: { word: { type: "string" } }, required: ["word"], additionalProperties: false };
const usage = { input_tokens: 80, output_tokens: 15, thinking_tokens: 10, cache_read_tokens: 20, total_tokens: 95 };

/** The events agy 1.6.1 prints for one turn, cut down to the fields it always has. */
function stream(response: string, extra: Record<string, unknown> = {}): string {
  const id = "748bea4d-1f8a-41bf-875d-fbd9eba329db";
  return [
    { event: "init", conversation_id: id, init: { cwd: "/tmp/x", tools: ["run_command"], permission_mode: "request-review" } },
    { event: "step_update", step_update: { conversation_id: id, step_index: 1, state: "DONE", step_type: "agent_response", text_delta: response, usage } },
    { event: "result", result: { conversation_id: id, status: "SUCCESS", response, duration_seconds: 0.1, num_turns: 1, usage, ...extra } },
  ].map((event) => `${JSON.stringify(event)}\n`).join("");
}

const version = (text = "1.6.1"): Rule => ({ match: "--version", stdout: `${text}\n` });
const signedIn: Rule = { match: "login --status", stdout: "Signed in as sam@example.invalid.\n" };
const signedOut: Rule = { match: "login --status", code: 1, stderr: "Error: not signed in; run 'agy login' to sign in\n" };

function setup(rules: Rule[], extra: Record<string, string> = {}, saved?: object) {
  rmSync(join(dir, "bin"), { recursive: true, force: true });
  const settings = join(dir, "home", ".gemini", "antigravity-cli");
  mkdirSync(settings, { recursive: true });
  if (saved) writeFileSync(join(settings, "settings.json"), JSON.stringify(saved));
  const cli = fakeCli(join(dir, "bin"), "agy", rules);
  const env = { PATH: process.env.PATH ?? "", HOME: join(dir, "home"), MARKSCHEME_ANTIGRAVITY_BIN: cli.path, ...extra };
  const req: AgentRequest = { prompt: "say the word", cwd: repo, tools: "run", schema, timeoutMs: 20_000 };
  return { cli, env, req, runs: () => cli.calls().filter((c) => c.argv.includes("--input-format")) };
}

const settingsOf = (argv: string[]) => JSON.parse(argv[argv.indexOf("--settings") + 1]!) as { permissions: Record<string, string[]>; [key: string]: unknown };
const promptOf = (stdin: string) => (JSON.parse(stdin) as { message: { content: string } }).message.content;

describe("antigravity adapter", () => {
  it("sends one stream-json message on stdin, from a private folder, and reads the result event", async () => {
    const s = setup([version(), signedIn, { stdout: stream('{"word":"plum"}\n') }], { GEMINI_API_KEY: "paid", GOOGLE_API_KEY: "paid", AGY_ADC_AUTH: "true", ANTHROPIC_API_KEY: "paid" });
    const result = await createAntigravityAdapter(s.env).run({ ...s.req, model: "gemini-3.8-flash", effort: "high" });
    expect(result).toMatchObject({ status: "ok", json: { word: "plum" }, model: "gemini-3.8-flash", usage: { inputTokens: 100, outputTokens: 15, cachedInputTokens: 20 } });
    if (result.status === "ok") expect(result.notes.join(" ")).toMatch(/not been run live.*your own rules, hooks and MCP servers/);
    const [call] = s.runs();
    const settings = call!.argv.indexOf("--settings");
    expect(call!.argv.toSpliced(settings, 2)).toEqual([
      "--input-format", "stream-json", "--output-format", "stream-json", "--no-server", "--disable-slash-commands", "--model", "gemini-3.8-flash", "--effort", "high",
    ]);
    expect(call!.cwd).not.toBe(repo);
    expect(call!.stdin.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(call!.stdin)).toMatchObject({ event: "user" });
    const prompt = promptOf(call!.stdin);
    for (const part of [`cd '${repo}' &&`, "say the word", JSON.stringify(schema)]) expect(prompt).toContain(part);
    expect(call!.argv.join(" ")).not.toContain(repo);
    expect(call!.env).toMatchObject({ AGY_CLI_DISABLE_AUTO_UPDATE: "true", MARKSCHEME_CHECKING: "1" });
    for (const name of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "AGY_ADC_AUTH", "ANTHROPIC_API_KEY"]) expect(call!.env[name], name).toBeUndefined();
  });

  it("allows only what the level needs and denies the rest by name", async () => {
    const files = { none: [], read: ["read_file(*)"], run: ["read_file(*)", "command(*)"], write: ["read_file(*)", "command(*)", "write_file(*)"] };
    for (const [tools, allow] of Object.entries(files) as [keyof typeof files, string[]][]) {
      const s = setup([version(), signedIn, { stdout: stream("ok") }]);
      expect((await createAntigravityAdapter(s.env).run({ prompt: "x", cwd: repo, tools, timeoutMs: 20_000 })).status).toBe("ok");
      const sent = settingsOf(s.runs()[0]!.argv);
      expect(sent).toMatchObject({ agentMode: "", toolPermission: tools === "none" ? "strict" : "request-review", useG1Credits: false, modelProvider: "" });
      expect(sent.permissions.allow).toEqual(allow);
      expect(sent.permissions.ask).toEqual([]);
      expect([...sent.permissions.allow!, ...sent.permissions.deny!].sort()).toEqual(
        ["command(*)", "download_url(*)", "execute_url(*)", "mcp(*)", "read_file(*)", "read_url(*)", "write_file(*)"],
      );
      expect(promptOf(s.runs()[0]!.stdin).includes(repo)).toBe(tools !== "none");
    }
  });

  it("does not take an empty success for an answer, and says what was refused", async () => {
    const denied = { denied_actions: [{ action: "command", display_name: "Bash" }] };
    const empty = setup([version(), signedIn, { stdout: stream("", denied) }]);
    expect(await createAntigravityAdapter(empty.env).run(empty.req)).toMatchObject({ status: "error", reason: "antigravity CLI gave no answer: it was refused permission for command" });
    const answered = setup([version(), signedIn, { stdout: stream('{"word":"plum"}', denied) }]);
    const result = await createAntigravityAdapter(answered.env).run(answered.req);
    expect(result.status === "ok" && result.notes.join(" ")).toContain("refused permission for command");
    const nothing = setup([version(), signedIn, { stdout: "" }]);
    expect(await createAntigravityAdapter(nothing.env).run(nothing.req)).toMatchObject({ status: "error", reason: expect.stringContaining("no result") });
  });

  it("makes one repair attempt with no tools, sums the usage, and errs after a second bad answer", async () => {
    const s = setup([version(), signedIn, { stdin: "previous reply", stdout: stream('{"word":"plum"}') }, { stdout: stream("The word is plum.") }]);
    expect(await createAntigravityAdapter(s.env).run(s.req)).toMatchObject({ status: "ok", json: { word: "plum" }, usage: { inputTokens: 200, outputTokens: 30 } });
    expect(settingsOf(s.runs()[1]!.argv).permissions.allow).toEqual([]);
    const bad = setup([version(), signedIn, { stdout: stream("no json here") }]);
    expect(await createAntigravityAdapter(bad.env).run(bad.req)).toMatchObject({ status: "error", reason: expect.stringContaining("not valid JSON") });
    expect(bad.runs()).toHaveLength(2);
  });

  it("uses Gemini models only, as its lab is Google", async () => {
    const s = setup([version(), signedIn, { stdout: stream("ok") }], {}, { model: "Claude Opus 5.6 (High)" });
    for (const model of ["claude-opus-5-6", "gpt-oss-120b", "something-else"]) {
      expect(await createAntigravityAdapter(s.env).run({ ...s.req, model })).toMatchObject({ status: "error", reason: expect.stringContaining("only used with Gemini models") });
    }
    expect(s.cli.calls()).toHaveLength(0);
    const plain: AgentRequest = { prompt: "x", cwd: repo, tools: "none", timeoutMs: 20_000 };
    const result = await createAntigravityAdapter(s.env).run(plain);
    expect(result.status === "ok" && result.notes.join(" ")).toContain("not a Gemini model");
    expect(settingsOf(s.runs()[0]!.argv).model).toBe("");
    const gemini = setup([version(), signedIn, { stdout: stream("ok") }], {}, { model: "Gemini 3.8 Flash (Low)" });
    await createAntigravityAdapter(gemini.env).run(plain);
    expect(settingsOf(gemini.runs()[0]!.argv)).not.toHaveProperty("model");
  });

  it("is skipped when signed out or on a quota, and errs on another failure", async () => {
    const out = setup([version(), signedOut]);
    expect(await createAntigravityAdapter(out.env).run(out.req)).toMatchObject({ status: "skipped", reason: 'antigravity CLI is not signed in; run "agy login"' });
    expect(out.runs()).toHaveLength(0);
    // The status check may say yes while the run still finds the sign-in has lapsed.
    const lapsed = setup([version(), signedIn, recorded("antigravity-signed-out")]);
    expect(await createAntigravityAdapter(lapsed.env).run(lapsed.req)).toMatchObject({ status: "skipped", reason: expect.stringContaining("not signed in") });
    const failing = (error: string): Rule => ({ code: 3, stdout: stream("", { status: "ERROR", error, finished_reason: "error" }) });
    const quota = setup([version(), signedIn, failing("You have exhausted your quota on this model.")]);
    expect(await createAntigravityAdapter(quota.env).run(quota.req)).toMatchObject({ status: "skipped", reason: expect.stringContaining("usage limit") });
    const other = setup([version(), signedIn, failing("model nosuch is not recognized")]);
    expect(await createAntigravityAdapter(other.env).run(other.req)).toMatchObject({ status: "error", reason: expect.stringContaining("nosuch") });
  });

  it("asks agy itself whether it is signed in, and does not accept an account billed by use", async () => {
    const via = (how: string): Rule => ({ match: "login --status", stdout: `Signed in via ${how}.\n` });
    const key = "Gemini API key (GEMINI_API_KEY)";
    const cases: [Rule[], Record<string, string>, string, RegExp | undefined][] = [
      [[version(), signedIn], {}, "ready", undefined],
      [[version(), signedOut], {}, "not_signed_in", /agy login/],
      [[version(), via(key)], {}, "not_signed_in", /via Gemini API key, not a subscription/],
      [[version(), via("Enterprise LLM Gateway (x)")], {}, "not_signed_in", /Gateway/],
      [[version(), via(key)], { MARKSCHEME_ALLOW_API_KEYS: "1", GEMINI_API_KEY: "paid" }, "ready", undefined],
      [[version("1.5.27"), signedIn], {}, "not_installed", /1\.5\.27 is too old.*agy update/],
      [[version("1.5.28"), signedIn], {}, "ready", undefined],
      [[version("2.0.0"), signedIn], {}, "ready", undefined],
      [[version(), { match: "login --status", code: 2, stderr: "flag provided but not defined" }], {}, "unknown", undefined],
    ];
    for (const [i, [rules, extra, state, reason]] of cases.entries()) {
      const s = setup(rules, extra);
      const answer = await createAntigravityAdapter(s.env).signIn();
      expect(answer.state, `case ${i}`).toBe(state);
      if (reason) expect("reason" in answer && answer.reason, `case ${i}`).toMatch(reason);
      expect(s.runs()).toHaveLength(0);
    }
  });

  it("keeps the user's key and credits settings only when paid use is allowed", () => {
    expect(runSettings("run", { allowKeys: true, dropModel: false })).not.toHaveProperty("modelProvider");
    expect(runSettings("run", { allowKeys: true, dropModel: false })).not.toHaveProperty("useG1Credits");
  });

  it("is found as agy, not run live, and skipped when not installed", async () => {
    const s = setup([version(), signedIn]);
    const found = createAntigravityAdapter({ PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: s.env.HOME });
    expect(await found.signIn()).toEqual({ state: "ready" });
    const adapter = createAdapters({ PATH: dir, HOME: dir }).find((a) => a.id === "antigravity")!;
    expect(adapter).toMatchObject({ lab: "google", provenLive: false });
    expect(await adapter.run({ prompt: "x", cwd: repo, tools: "none" })).toMatchObject({ status: "skipped", reason: "antigravity CLI is not installed" });
  });

  it("reports no usage when there was none", () => {
    expect(readUsage({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 })).toBeUndefined();
    expect(readUsage(undefined)).toBeUndefined();
  });
});

describe("setup antigravity", () => {
  it("adds the MCP server to agy's own file, keeps the others, and says there is no stop hook", () => {
    const home = join(dir, "home");
    const path = join(home, ".gemini", "config", "mcp_config.json");
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(path, JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    let out = "";
    const io = { stdout: (t: string) => (out += t), stderr: () => {}, env: { HOME: home }, cwd: repo };
    const launcher = { node: "/opt/node", cli: "/opt/markscheme/src/cli.ts", platform: "linux" as const };
    expect(runSetup(["antigravity", "--write"], io, launcher)).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ mcpServers: { other: { command: "x" }, markscheme: { command: "/usr/bin/env", args: expect.arrayContaining(["NODE_OPTIONS", "/opt/node", "/opt/markscheme/src/cli.ts", "mcp"]) } } });
    expect(out).toContain("no stop hook for Antigravity");
    expect(runSetup(["antigravity", "--write", "--scope", "project"], io, launcher)).toBe(0);
    expect(JSON.parse(readFileSync(join(repo, ".agents", "mcp_config.json"), "utf8")).mcpServers.markscheme.command).toBe("/usr/bin/env");
  });
});
