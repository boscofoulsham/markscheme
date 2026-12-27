import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClaudeAdapter } from "../src/agents/claude.ts";
import type { AgentRequest, AgentResult } from "../src/agents/types.ts";
import { fakeCli, recorded, type FakeCli, type Rule } from "./fixtures/agents/fake-cli.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agents-claude-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const signedIn: Rule = { match: "auth status", stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }) };
const schema = { type: "object", properties: { word: { type: "string" } }, required: ["word"], additionalProperties: false };

const success = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: '{"word":"plum"}',
    structured_output: { word: "plum" },
    usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 7 },
    modelUsage: { "small-helper": { outputTokens: 1 }, "claude-test-model": { outputTokens: 7 } },
    ...over,
  });

function setup(rules: Rule[], extra: Record<string, string> = {}): { cli: FakeCli; env: Record<string, string>; req: AgentRequest } {
  const cli = fakeCli(join(dir, "bin"), "claude", [signedIn, ...rules]);
  const env = { PATH: process.env.PATH ?? "", HOME: dir, MARKSCHEME_CLAUDE_BIN: cli.path, ...extra };
  return { cli, env, req: { prompt: "say the word", cwd: dir, tools: "run", schema, timeoutMs: 20_000 } };
}

const runCalls = (cli: FakeCli) => cli.calls().filter((c) => c.argv[0] === "-p");

async function runWith(rules: Rule[], extra: Record<string, string> = {}, req: Partial<AgentRequest> = {}): Promise<{ result: AgentResult; cli: FakeCli }> {
  const s = setup(rules, extra);
  return { result: await createClaudeAdapter(s.env).run({ ...s.req, ...req }), cli: s.cli };
}

describe("claude adapter", () => {
  it("passes the prompt on stdin with no settings, MCP servers, session or edit tools", async () => {
    const { result, cli } = await runWith([{ stdout: success() }], {}, { model: "claude-test-model", effort: "low" });
    expect(result).toMatchObject({
      status: "ok",
      json: { word: "plum" },
      model: "claude-test-model",
      usage: { inputTokens: 142, outputTokens: 7, cachedInputTokens: 40 },
    });
    const [call] = runCalls(cli);
    expect(call!.stdin).toBe("say the word");
    expect(call!.cwd).toBe(dir);
    expect(call!.argv).toEqual([
      "-p", "--output-format", "json", "--setting-sources", "", "--strict-mcp-config", "--safe-mode",
      "--disable-slash-commands", "--no-session-persistence", "--permission-mode", "dontAsk",
      "--tools", "Bash,Read,Grep,Glob", "--allowedTools", "Bash,Read,Grep,Glob",
      "--json-schema", JSON.stringify(schema), "--model", "claude-test-model", "--effort", "low",
    ]);
    expect(call!.argv.join(" ")).not.toContain("say the word");
  });

  it("passes on the CLI's warning that a setting was not used", async () => {
    const warning = "Warning: Unknown --effort value 'minimal' \u2014 ignoring it and using the default effort.";
    const { result } = await runWith([{ stdout: success(), stderr: `(node:1) some notice\n${warning}\n` }], {}, { effort: "minimal" });
    expect(result).toMatchObject({ status: "ok", notApplied: [warning] });
    expect((await runWith([{ stdout: success(), stderr: "(node:1) some notice" }])).result).not.toHaveProperty("notApplied");
  });

  it("maps each tool level", async () => {
    const expected = { none: "", read: "Read,Grep,Glob", write: "Bash,Read,Grep,Glob,Edit,Write" } as const;
    for (const [level, tools] of Object.entries(expected)) {
      const { cli } = await runWith([{ stdout: success() }], {}, { tools: level as AgentRequest["tools"] });
      const argv = runCalls(cli).at(-1)!.argv;
      expect(argv[argv.indexOf("--tools") + 1]).toBe(tools);
      // Reading is allowed in the working folder only; the CLI holds Grep and Glob to the same rule. A shell has no limit.
      const allowed = { none: undefined, read: "Read(./**)", write: tools }[level];
      expect(argv.includes("--allowedTools") ? argv[argv.indexOf("--allowedTools") + 1] : undefined).toBe(allowed);
    }
  });

  it("starts the shell's commands with the guard it is given, and denies the plainest pushes by name", async () => {
    const run = runCalls((await runWith([{ stdout: success() }], { CLAUDE_CODE_SHELL_PREFIX: "/theirs" }, { tools: "run", shellGuard: "/x/shell" })).cli).at(-1)!;
    expect(run.env.CLAUDE_CODE_SHELL_PREFIX).toBe("/x/shell");
    expect(run.argv[run.argv.indexOf("--disallowedTools") + 1]!.split(",")).toEqual(expect.arrayContaining(["Bash(git push:*)", "Bash(npm publish:*)"]));
    expect(runCalls((await runWith([{ stdout: success() }], {}, { tools: "run" })).cli).at(-1)!.argv).not.toContain("--disallowedTools");
  });

  it("gives the child its sign-in variables but no paid keys, other secrets or parent session", async () => {
    const extra = {
      ANTHROPIC_API_KEY: "paid-one",
      OPENAI_API_KEY: "paid-two",
      GEMINI_API_KEY: "paid-three",
      GOOGLE_API_KEY: "paid-four",
      CLAUDE_CODE_USE_BEDROCK: "1",
      DEPLOY_PASSWORD: "not for the checker",
      CLAUDE_CODE_OAUTH_TOKEN: "sign-in-token",
      CLAUDE_SESSION_INGRESS_TOKEN_FILE: "/run/token",
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      CLAUDE_CODE_REMOTE: "true",
      CLAUDE_CODE_SESSION_ID: "parent",
      CLAUDE_CODE_REMOTE_SESSION_ID: "parent-remote",
      CLAUDECODE: "1",
      CLAUDE_ADDITIONAL_DIRECTORIES: "/mnt/more",
      CLAUDE_CODE_EFFORT_LEVEL: "max",
      HTTPS_PROXY: "http://user:pw@proxy.invalid:3128",
    };
    const { cli } = await runWith([{ stdout: success() }], extra, { effort: "low" });
    for (const call of cli.calls()) {
      expect(call.env).toMatchObject({
        MARKSCHEME_CHECKING: "1",
        CLAUDE_CODE_OAUTH_TOKEN: "sign-in-token",
        CLAUDE_SESSION_INGRESS_TOKEN_FILE: "/run/token",
        ANTHROPIC_BASE_URL: "https://api.anthropic.com",
        CLAUDE_CODE_REMOTE: "true",
        HTTPS_PROXY: extra.HTTPS_PROXY,
      });
      for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "DEPLOY_PASSWORD", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_REMOTE_SESSION_ID", "CLAUDECODE", "CLAUDE_ADDITIONAL_DIRECTORIES"]) {
        expect(call.env[name], name).toBeUndefined();
      }
    }
    expect(runCalls(cli)[0]!.env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
  });

  it("keeps the paid keys only when the user says so", async () => {
    const { cli } = await runWith([{ stdout: success() }], { ANTHROPIC_API_KEY: "paid-one", MARKSCHEME_ALLOW_API_KEYS: "1" });
    expect(runCalls(cli)[0]!.env.ANTHROPIC_API_KEY).toBe("paid-one");
  });

  it("does not use a gateway, a gateway's token or a key in a header without the same opt-in as an API key", async () => {
    const token = ["sk", "or", "v1", "paidgatewaykey"].join("-");
    const billed: Record<string, string>[] = [
      { ANTHROPIC_AUTH_TOKEN: token },
      { ANTHROPIC_BASE_URL: "http://127.0.0.1:8911" },
      { ANTHROPIC_BASE_URL: "https://anthropic.com.gateway.invalid" },
      { ANTHROPIC_BASE_URL: "http://api.anthropic.com" },
      { ANTHROPIC_CUSTOM_HEADERS: `X-Team: a\nX-Api-Key: ${token}` },
      { ANTHROPIC_CUSTOM_HEADERS: `Authorization: Bearer ${token}` },
    ];
    for (const extra of billed) {
      const name = Object.keys(extra)[0]!;
      const s = setup([{ stdout: success() }], extra);
      const result = await createClaudeAdapter(s.env).run(s.req);
      expect(result, name).toMatchObject({ status: "skipped", reason: expect.stringContaining(name) });
      expect(JSON.stringify(result)).not.toContain(token);
      expect(JSON.stringify(result)).toContain("allow_api_keys");
      // Not even "auth status": the token goes nowhere.
      expect(s.cli.calls()).toHaveLength(0);
      const allowed = await runWith([{ stdout: success() }], { ...extra, MARKSCHEME_ALLOW_API_KEYS: "1" });
      expect(allowed.result.status, name).toBe("ok");
      expect(runCalls(allowed.cli)[0]!.env[name]).toBe(extra[name]);
      rmSync(join(dir, "bin"), { recursive: true, force: true });
    }
    const fine = await runWith([{ stdout: success() }], { ANTHROPIC_BASE_URL: "https://api.anthropic.com/", ANTHROPIC_CUSTOM_HEADERS: "X-Team: a" });
    expect(fine.result.status).toBe("ok");
  });

  it("is skipped, not failed, when signed out (recorded from the real CLI)", async () => {
    const out = await runWith([recorded("claude-signed-out")]);
    expect(out.result).toMatchObject({ status: "skipped", reason: expect.stringContaining("not signed in") });
    const bad = await runWith([recorded("claude-bad-token")]);
    expect(bad.result).toMatchObject({ status: "skipped", reason: expect.stringContaining("not signed in") });
  });

  it("does not spend a call when auth status says signed out or billed by use", async () => {
    for (const [answer, words] of [
      [recorded("claude-auth-status-signed-out", "auth status"), "not signed in"],
      [{ match: "auth status", stdout: JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" }) }, "billed by use"],
    ] as const) {
      const cli = fakeCli(join(dir, "bin2"), "claude", [answer, { stdout: success() }]);
      const env = { PATH: process.env.PATH ?? "", HOME: dir, MARKSCHEME_CLAUDE_BIN: cli.path };
      const adapter = createClaudeAdapter(env);
      expect(await adapter.signIn()).toMatchObject({ state: "not_signed_in" });
      expect(await adapter.run({ prompt: "x", cwd: dir, tools: "none" })).toMatchObject({ status: "skipped", reason: expect.stringContaining(words) });
      expect(runCalls(cli)).toHaveLength(0);
      rmSync(join(dir, "bin2"), { recursive: true, force: true });
    }
  });

  it("is skipped on a usage limit and errs on other API errors", async () => {
    const limit = await runWith([{ code: 1, stdout: success({ is_error: true, result: "You've hit your weekly limit · resets Monday" }) }]);
    expect(limit.result).toMatchObject({ status: "skipped", reason: expect.stringContaining("usage limit") });
    const status = await runWith([{ code: 1, stdout: success({ is_error: true, result: "API Error", api_error_status: 429 }) }]);
    expect(status.result.status).toBe("skipped");
    const other = await runWith([{ code: 1, stdout: success({ is_error: true, result: "API Error: 500 something broke" }) }]);
    expect(other.result.status).toBe("error");
  });

  it("is not fooled by an answer that talks about rate limits", async () => {
    const text = "the rate limit and login tests pass";
    const { result } = await runWith([{ stdout: success({ result: text, structured_output: { word: text } }) }]);
    expect(result).toMatchObject({ status: "ok", json: { word: text } });
  });

  it("errs when the answer does not fit the schema", async () => {
    const { result } = await runWith([{ stdout: success({ result: "no", structured_output: { colour: "plum" } }) }]);
    expect(result).toMatchObject({ status: "error", reason: expect.stringContaining("missing") });
  });

  it("keeps secrets out of error reasons", async () => {
    const secret = ["hunter", "2", "hunter", "2"].join("");
    const { result } = await runWith([{ code: 1, stderr: `boom while using ${secret}` }], { DEPLOY_PASSWORD: secret });
    expect(result.status).toBe("error");
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("refuses a model or effort that could be read as a flag", async () => {
    const { result, cli } = await runWith([{ stdout: success() }], {}, { model: "--dangerously-skip-permissions" });
    expect(result.status).toBe("error");
    expect(cli.calls()).toHaveLength(0);
  });

  it("is skipped when the CLI is not installed", async () => {
    const adapter = createClaudeAdapter({ PATH: dir, HOME: dir });
    expect(await adapter.signIn()).toMatchObject({ state: "not_installed" });
    expect(await adapter.run({ prompt: "x", cwd: dir, tools: "none" })).toMatchObject({ status: "skipped" });
    expect(adapter.provenLive).toBe(true);
  });
});
