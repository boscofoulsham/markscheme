import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dropNulls, toStrictSchema } from "../src/agents/answer.ts";
import { createCodexAdapter } from "../src/agents/codex.ts";
import type { AgentRequest } from "../src/agents/types.ts";
import { fakeCli, recorded, type Rule } from "./fixtures/agents/fake-cli.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agents-codex-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const signedIn: Rule = { match: "login status", stderr: "Logged in using ChatGPT\n" };
const schema = {
  type: "object",
  properties: { word: { type: "string" }, note: { type: "string" }, list: { type: "array", items: { type: "object", properties: { n: { type: "integer" }, why: { type: "string" } }, required: ["n"] } } },
  required: ["word"],
};
const events = (...list: object[]): string => `${list.map((e) => JSON.stringify(e)).join("\n")}\n`;
const done: Rule = {
  match: "exec ",
  stdout: events(
    { type: "thread.started" },
    { type: "error", message: "Reconnecting... rate limit" },
    { type: "item.completed", item: { type: "agent_message", text: "ignored in favour of -o" } },
    { type: "turn.completed", usage: { input_tokens: 90, cached_input_tokens: 30, output_tokens: 12, reasoning_output_tokens: 4 } },
  ),
  lastMessage: '{"word":"plum","note":null,"list":[{"n":1,"why":null}]}',
};

function setup(rules: Rule[], extra: Record<string, string> = {}) {
  const cli = fakeCli(join(dir, "bin"), "codex", [...rules, signedIn]);
  const env = { PATH: process.env.PATH ?? "", HOME: dir, MARKSCHEME_CODEX_BIN: cli.path, ...extra };
  const req: AgentRequest = { prompt: "say the word", cwd: dir, tools: "run", schema, timeoutMs: 20_000 };
  return { cli, env, req, execCalls: () => cli.calls().filter((c) => c.argv[0] === "exec") };
}

describe("codex adapter", () => {
  it("sends the prompt on stdin with user config, rules, repo instructions and helpers left out", async () => {
    const s = setup([done], { OPENAI_API_KEY: "paid", CODEX_API_KEY: "paid", CODEX_ACCESS_TOKEN: "sign-in" });
    const result = await createCodexAdapter(s.env).run({ ...s.req, model: "gpt-test", effort: "high" });
    expect(result).toMatchObject({
      status: "ok",
      json: { word: "plum", list: [{ n: 1 }] },
      model: "gpt-test",
      usage: { inputTokens: 90, outputTokens: 12, cachedInputTokens: 30 },
    });
    const [call] = s.execCalls();
    expect(call!.stdin).toBe("say the word");
    const argv = call!.argv;
    expect(argv.slice(0, 5)).toEqual(["exec", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--ignore-rules"]);
    expect(argv).toEqual(expect.arrayContaining(["-c", "project_doc_max_bytes=0", "--no-subagents", "--web-search", "disabled", "--json"]));
    expect(argv[argv.indexOf("-C") + 1]).toBe(dir);
    expect(argv[argv.indexOf("-s") + 1]).toBe("workspace-write");
    expect(argv[argv.indexOf("-m") + 1]).toBe("gpt-test");
    expect(argv[argv.indexOf("--effort") + 1]).toBe("high");
    expect(argv.at(-1)).toBe("-");
    expect(argv.join(" ")).not.toContain("say the word");
    expect(call!.env).toMatchObject({ MARKSCHEME_CHECKING: "1", CODEX_ACCESS_TOKEN: "sign-in" });
    expect(call!.env.OPENAI_API_KEY).toBeUndefined();
    expect(call!.env.CODEX_API_KEY).toBeUndefined();
    expect(JSON.parse(call!.schemaFile!)).toEqual(toStrictSchema(schema));
  });

  it("does not use a gateway without the same opt-in as an API key", async () => {
    const s = setup([done], { OPENAI_BASE_URL: "https://gateway.invalid/v1" });
    expect(await createCodexAdapter(s.env).run(s.req)).toMatchObject({ status: "skipped", reason: expect.stringContaining("OPENAI_BASE_URL") });
    expect(s.cli.calls()).toHaveLength(0);
    expect((await createCodexAdapter({ ...s.env, MARKSCHEME_ALLOW_API_KEYS: "1" }).run(s.req)).status).toBe("ok");
    expect((await createCodexAdapter({ ...s.env, OPENAI_BASE_URL: "https://api.openai.com/v1" }).run(s.req)).status).toBe("ok");
  });

  it("runs read-only unless it may run commands", async () => {
    for (const tools of ["none", "read"] as const) {
      const s = setup([done]);
      const result = await createCodexAdapter(s.env).run({ ...s.req, tools });
      const argv = s.execCalls().at(-1)!.argv;
      expect(argv[argv.indexOf("-s") + 1]).toBe("read-only");
      if (tools === "none" && result.status === "ok") expect(result.notes.join()).toContain("cannot turn its tools off");
    }
  });

  it("asks in the prompt when the schema cannot be made strict", async () => {
    const map = { type: "object", properties: { counts: { type: "object", additionalProperties: { type: "integer" } } } };
    const s = setup([{ match: "exec ", lastMessage: '```json\n{"counts":{"a":1}}\n```' }]);
    const result = await createCodexAdapter(s.env).run({ ...s.req, schema: map });
    expect(result).toMatchObject({ status: "ok", json: { counts: { a: 1 } } });
    const [call] = s.execCalls();
    expect(call!.argv).not.toContain("--output-schema");
    expect(call!.stdin).toContain('"additionalProperties":{"type":"integer"}');
  });

  it("errs on an answer that does not fit", async () => {
    const s = setup([{ match: "exec ", lastMessage: '{"word":3,"note":null,"list":null}' }]);
    expect(await createCodexAdapter(s.env).run(s.req)).toMatchObject({ status: "error", reason: expect.stringContaining("not of type string") });
  });

  it("is skipped on a usage limit or an expired sign-in, and errs on other failures", async () => {
    for (const [message, status] of [
      ["You've hit your usage limit. Try again later.", "skipped"],
      ["Your refresh token was revoked. Please log out and sign in again.", "skipped"],
      ["stream disconnected before completion", "error"],
    ] as const) {
      const s = setup([{ match: "exec ", code: 1, stdout: events({ type: "turn.failed", error: { message } }) }]);
      expect((await createCodexAdapter(s.env).run(s.req)).status).toBe(status);
      rmSync(join(dir, "bin"), { recursive: true, force: true });
    }
  });

  it("is skipped when signed out (recorded from the real CLI)", async () => {
    const status = setup([recorded("codex-login-status-signed-out", "login status")]);
    const adapter = createCodexAdapter(status.env);
    expect(await adapter.signIn()).toMatchObject({ state: "not_signed_in" });
    expect(await adapter.run(status.req)).toMatchObject({ status: "skipped", reason: expect.stringContaining("not signed in") });
    expect(status.execCalls()).toHaveLength(0);
    rmSync(join(dir, "bin"), { recursive: true, force: true });
    const exec = setup([recorded("codex-exec-signed-out", "exec ")]);
    expect(await createCodexAdapter(exec.env).run(exec.req)).toMatchObject({ status: "skipped", reason: expect.stringContaining("not signed in") });
  });

  it("does not bill an API key account unless allowed", async () => {
    const apiKey: Rule = { match: "login status", stderr: `Logged in using an API key - ${["abc", "***", "xyz"].join("")}\n` };
    const s = setup([done, apiKey]);
    expect(await createCodexAdapter(s.env).run(s.req)).toMatchObject({ status: "skipped", reason: expect.stringContaining("API key") });
    expect(s.execCalls()).toHaveLength(0);
    const allowed = await createCodexAdapter({ ...s.env, MARKSCHEME_ALLOW_API_KEYS: "1" }).run(s.req);
    expect(allowed.status).toBe("ok");
  });

  it("has not been run live and is skipped when not installed", async () => {
    const adapter = createCodexAdapter({ PATH: dir, HOME: dir });
    expect(adapter.provenLive).toBe(false);
    expect(await adapter.signIn()).toMatchObject({ state: "not_installed" });
  });
});

describe("strict schema", () => {
  it("makes every property required and lets the optional ones be null", () => {
    const strict = toStrictSchema(schema) as { required: string[]; additionalProperties: boolean; properties: Record<string, { type: unknown }> };
    expect(strict.required).toEqual(["word", "note", "list"]);
    expect(strict.additionalProperties).toBe(false);
    expect(strict.properties.word!.type).toBe("string");
    expect(strict.properties.note!.type).toEqual(["string", "null"]);
  });

  it("removes only the nulls it asked for", () => {
    const own = { type: "object", properties: { a: { type: ["string", "null"] }, b: { type: "string" }, c: { type: "string" } }, required: ["c"] };
    expect(dropNulls({ a: null, b: null, c: null }, own)).toEqual({ a: null, c: null });
  });

  it("refuses what strict mode cannot express", () => {
    expect(toStrictSchema({ type: "array", items: { type: "string" } })).toBeUndefined();
    expect(toStrictSchema({ type: "object", properties: { m: { type: "object" } } })).toBeUndefined();
  });
});
