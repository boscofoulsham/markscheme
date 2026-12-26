import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAnswer, validate } from "../src/agents/answer.ts";
import { loadUserConfig, splitCommand } from "../src/agents/config.ts";
import { failure } from "../src/agents/common.ts";
import { createFakeAdapter } from "../src/agents/fake.ts";
import { createGenericAdapter, fillCommand } from "../src/agents/generic.ts";
import { createAdapters, detectHostLab, getAdapter, labOf, parseCheckerSpec, pickCheckers } from "../src/agents/index.ts";
import { findBinary } from "../src/agents/program.ts";
import { runProcess } from "../src/agents/process.ts";
import type { AdapterId, Lab, SignIn } from "../src/agents/types.ts";
import { fakeCli } from "./fixtures/agents/fake-cli.ts";

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "agents-core-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const path = process.env.PATH ?? "";

function config(text: string): string {
  mkdirSync(join(dir, ".markscheme"), { recursive: true });
  writeFileSync(join(dir, ".markscheme", "config.yml"), text);
  return dir;
}

function node(code: string, timeoutMs = 10_000, extra: Partial<Parameters<typeof runProcess>[2]> = {}) {
  return runProcess(process.execPath, ["-e", code], { cwd: dir, env: { PATH: path }, stdin: "", timeoutMs, ...extra });
}

/** True while the process is still doing something: gone and zombie both count as dead. */
function alive(pid: number): boolean {
  try {
    return !readFileSync(`/proc/${pid}/status`, "utf8").includes("State:\tZ");
  } catch {
    return false;
  }
}

async function dies(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
  return !alive(pid);
}

const SPAWN_SLEEPER = `const c=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},30000)"],{stdio:"inherit"});require("node:fs").writeFileSync("pid",String(c.pid));`;
const sleeper = (): number => Number(readFileSync(join(dir, "pid"), "utf8"));

describe("running a CLI", () => {
  it.runIf(process.platform === "linux")("kills the whole process group on a timeout", async () => {
    expect((await node(`${SPAWN_SLEEPER}setTimeout(()=>{},30000)`, 1500)).kind).toBe("timeout");
    expect(await dies(sleeper())).toBe(true);
  });

  it.runIf(process.platform === "linux")("does not wait for, or leave behind, what the agent left running", async () => {
    const started = Date.now();
    expect(await node(`${SPAWN_SLEEPER}c.unref();process.stdout.write("done")`)).toMatchObject({ kind: "exited", code: 0, stdout: "done" });
    expect(Date.now() - started).toBeLessThan(8000);
    expect(await dies(sleeper())).toBe(true);
  });

  // Claude Code runs every shell command in a session of its own, so a signal to its process group never gets there.
  it.runIf(process.platform === "linux")("also stops what started a session of its own, on a timeout and on an abort", async () => {
    const own = `require("node:child_process").spawn("setsid",["sh","-c","echo $$ > shell; sleep 60 & echo $! > inner; wait"],{stdio:"ignore"});setTimeout(()=>{},60000)`;
    const pidIn = (name: string) => Number(readFileSync(join(dir, name), "utf8"));
    for (const how of ["timeout", "aborted"]) {
      const stop = new AbortController();
      if (how === "aborted") setTimeout(() => stop.abort(), 1200);
      expect((await node(own, how === "timeout" ? 1200 : 20_000, { signal: stop.signal })).kind).toBe(how);
      // Dead by the time the call returns, as the caller then removes the folder they work in.
      expect([alive(pidIn("shell")), alive(pidIn("inner"))], how).toEqual([false, false]);
    }
  });

  it.runIf(process.platform === "linux")("gives the CLI a moment to stop by itself, but no longer", async () => {
    const polite = `process.on("SIGTERM",()=>{require("node:fs").writeFileSync("tidied","yes");process.exit(0)});setTimeout(()=>{},60000)`;
    expect((await node(polite, 800)).kind).toBe("timeout");
    expect(readFileSync(join(dir, "tidied"), "utf8")).toBe("yes");
    const started = Date.now();
    expect((await node(`process.on("SIGTERM",()=>{});require("node:fs").writeFileSync("pid",String(process.pid));setTimeout(()=>{},60000)`, 800)).kind).toBe("timeout");
    expect(alive(sleeper())).toBe(false);
    expect(Date.now() - started).toBeLessThan(6000);
  });

  it.runIf(process.platform === "linux")("leaves nothing running, and no folder, when markscheme itself is interrupted", async () => {
    const temp = join(dir, "temp");
    mkdirSync(temp);
    const cli = join(dir, "slow-agent");
    writeFileSync(cli, `#!/bin/sh\nsetsid sh -c 'echo $$ > ${join(dir, "shell")}; exec sleep 60' &\nwait\n`, { mode: 0o755 });
    const script = `
      import { createGenericAdapter } from ${JSON.stringify(new URL("../src/agents/generic.ts", import.meta.url).href)};
      await createGenericAdapter(process.env).run({ prompt: "x", cwd: ${JSON.stringify(dir)}, tools: "run" });`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { PATH: path, HOME: dir, TMPDIR: temp, MARKSCHEME_GENERIC_COMMAND: cli }, stdio: "ignore" });
    while (!existsSync(join(dir, "shell")) || !readFileSync(join(dir, "shell"), "utf8").trim()) await new Promise((r) => setTimeout(r, 20));
    child.kill("SIGINT");
    await new Promise((r) => child.on("exit", r));
    expect(await dies(Number(readFileSync(join(dir, "shell"), "utf8")))).toBe(true);
    expect(readdirSync(temp)).toEqual([]);
  });

  it("stops on abort, caps output, and can keep just the end of it", async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    expect((await node("setTimeout(()=>{},30000)", 10_000, { signal: stop.signal })).kind).toBe("aborted");
    const flood = `process.stdout.write("x".repeat(200000)+"END")`;
    expect(await node(flood, 10_000, { maxStdoutBytes: 1000 })).toMatchObject({ kind: "failed", reason: "output was too large" });
    const tail = await node(flood, 10_000, { maxStdoutBytes: 1000, overflow: "tail" });
    expect(tail.kind === "exited" && tail.stdout.length === 1000 && tail.stdout.endsWith("END")).toBe(true);
  });

  it("never finds a program through a relative PATH entry, where a repo could plant one", () => {
    const cli = fakeCli(join(dir, "planted"), "claude", []);
    expect(findBinary("claude", { PATH: "planted:." })).toBeUndefined();
    expect(findBinary("claude", { PATH: join(dir, "planted") })).toBe(cli.path);
    expect(existsSync(cli.path)).toBe(true);
  });
});

describe("answers", () => {
  const schema = { type: "object", properties: { v: { type: "string", enum: ["yes"] }, n: { type: "array", items: { type: "integer" } } }, required: ["v"], additionalProperties: false };
  it("is strict", () => {
    expect(parseAnswer('```json\n{"v":"yes","n":[1]}\n```', schema).ok).toBe(true);
    for (const bad of ['Sure! {"v":"yes"}', '{"v":"no"}', '{"v":"yes","x":1}', '{"v":"yes","n":[1.5]}', "{}"]) expect(parseAnswer(bad, schema).ok, bad).toBe(false);
    expect(validate(null, { anyOf: [{ type: "string" }, { type: "null" }] }).ok).toBe(true);
  });
});

describe("generic command", () => {
  const schema = { type: "object", properties: { word: { type: "string" } }, required: ["word"] };

  it("is not there until configured", async () => {
    const env = { HOME: dir, PATH: path };
    const adapter = createGenericAdapter(env);
    expect(await adapter.signIn()).toMatchObject({ state: "not_installed" });
    expect(await adapter.run({ prompt: "x", cwd: dir, tools: "none" })).toMatchObject({ status: "skipped" });
    expect(createAdapters(env).map((a) => a.id)).toEqual(["claude", "codex", "gemini", "antigravity"]);
  });

  it("fills the template, sends the prompt on stdin and passes only what is named", async () => {
    const cli = fakeCli(join(dir, "bin"), "my-agent", [{ stdout: '\u001b[32m{"word":"plum"}\u001b[0m\n' }]);
    const HOME = config(`generic:\n  command: ${cli.path} --print "--model={model}" --effort={effort} --level {tools}\n  lab: other\n  pass_env: [MY_AGENT_TOKEN]\n`);
    const env = { HOME, PATH: path, MY_AGENT_TOKEN: "sign-in", OTHER_TOKEN: "no", GEMINI_API_KEY: "paid" };
    expect(createAdapters(env).map((a) => a.id)).toContain("generic");
    const adapter = createGenericAdapter(env);
    expect(await adapter.signIn()).toEqual({ state: "ready" });
    const result = await adapter.run({ prompt: "say it", cwd: dir, tools: "run", model: "m1", schema });
    expect(result).toMatchObject({ status: "ok", json: { word: "plum" }, model: "m1" });
    const [call] = cli.calls();
    expect(call!.argv).toEqual(["--print", "--model=m1", "--level", "run"]);
    expect(call!.stdin).toContain("say it");
    expect(call!.env).toMatchObject({ MY_AGENT_TOKEN: "sign-in", MARKSCHEME_TOOLS: "run", MARKSCHEME_CHECKING: "1" });
    expect(call!.env.OTHER_TOKEN).toBeUndefined();
    expect(call!.env.GEMINI_API_KEY).toBeUndefined();
  });

  it("takes the command from the environment, repairs once, and sorts failures", async () => {
    const cli = fakeCli(join(dir, "bin"), "agent", [{ stdin: "previous reply", stdout: '{"word":"plum"}' }, { match: "limit", code: 1, stderr: "429 Too Many Requests" }, { stdout: "plum, I think" }]);
    const env = { HOME: dir, PATH: path, MARKSCHEME_GENERIC_COMMAND: cli.path };
    expect(await createGenericAdapter(env).run({ prompt: "x", cwd: dir, tools: "none", schema })).toMatchObject({ status: "ok", json: { word: "plum" } });
    expect(cli.calls()).toHaveLength(2);
    const limited = createGenericAdapter({ ...env, MARKSCHEME_GENERIC_COMMAND: `${cli.path} limit` });
    // Nobody knows what its words mean, so a command that fails has failed.
    expect((await limited.run({ prompt: "x", cwd: dir, tools: "none" })).status).toBe("error");
  });

  it("takes a failure for a usage limit or a lost sign-in only when the app says so in its own words", () => {
    const status = (message: string, code?: number) => failure("claude", message, {}, 1, code).status;
    for (const message of [
      "You've hit your weekly limit · resets Monday", "You've hit your usage limit. Try again later.", "You’ve hit your limit", "Claude AI usage limit reached|1798300000", "5-hour limit reached ∙ resets 3pm",
      "You're out of extra usage · resets 3pm", "You are out of usage credits", "Out of usage credits", "Your org is out of usage", "Credit balance is too low", "Your credit balance is too low to access the Anthropic API.", "You have exhausted your daily quota on this model.", "Error: You have exhausted your quota on this model.", "[API Error: You have exhausted your capacity on this model. Your quota will reset after 3h.]", "Quota exceeded. Check your plan and billing details.",
      "exceeded retry limit, last status: 429 Too Many Requests, request id: x", "API Error: 429 Too Many Requests", "RESOURCE_EXHAUSTED: try later",
      "Not logged in · Please run /login", "Failed to authenticate. API Error: 401 Invalid bearer token", "Error: Not logged in. Run `codex login` or set CODEX_API_KEY.", "authentication failed or timed out",
      "Your refresh token was revoked. Please log out and sign in again.", "Invalid API key · Please run /login", "OAuth token has expired", "unexpected status 401 Unauthorized: no token",
    ]) expect(status(message), message).toBe("skipped");
    for (const message of [
      "TypeError: Cannot read properties of undefined (reading 'text')\n    at render (/opt/agent/dist/cli.js:429:17)", "at x (cli.js:401:3)", "Context limit reached", "Context limit reached · /compact or /clear to continue",
      "You've hit your context limit", "You have exceeded your output token limit", "Error: the test for the rate limit failed", "Cannot find module './usage-limit'", "wrote 429 files", "TypeError: quota is not a function", "the page says: not logged in",
      "API Error: 500 something broke", "output token limit reached", "tool call limit reached", "SyntaxError: refresh token",
    ]) expect(status(message), message).toBe("error");
    expect([429, 401, 500].map((code) => status("API Error", code))).toEqual(["skipped", "skipped", "error"]);
  });

  it("uses no shell", async () => {
    expect(splitCommand(`a "b c" 'd $HOME' e\\ f ; rm`)).toEqual(["a", "b c", "d $HOME", "e f", ";", "rm"]);
    expect(splitCommand('a "b')).toBeUndefined();
    expect(fillCommand(["a", "{model}", "{cwd}/x"], { cwd: "/tmp/$(id)" })).toEqual(["/tmp/$(id)/x"]);
  });

  it("reports a config it cannot use", () => {
    expect(loadUserConfig({ HOME: config("checker: [") }).error).toContain("not valid YAML");
    expect(loadUserConfig({ HOME: config("generic:\n  command: x\n  lab: acme\n") }).error).toContain("generic.lab");
    expect(loadUserConfig({ HOME: config("") })).toEqual({});
  });
});

describe("labs", () => {
  it("reads a lab from an agent or model name, or says it does not know", () => {
    const cases: [string | undefined, Lab | undefined][] = [
      ["claude-code", "anthropic"], ["Opus 5.6", "anthropic"], ["codex", "openai"], ["gpt-6.3-astra", "openai"],
      ["gemini-cli", "google"], ["qwen3-coder", "other"], ["my-agent", undefined], [undefined, undefined],
    ];
    for (const [text, lab] of cases) expect(labOf(text), text).toBe(lab);
  });

  it("detects the host app only when exactly one has marked the environment", () => {
    expect(detectHostLab({ CLAUDECODE: "1" })).toBe("anthropic");
    expect(detectHostLab({ CODEX_THREAD_ID: "t" })).toBe("openai");
    expect(detectHostLab({ GEMINI_CLI: "1" })).toBe("google");
    expect(detectHostLab({ CLAUDECODE: "1", GEMINI_CLI: "1" })).toBeUndefined();
    expect(detectHostLab({ CODEX_HOME: "/x" })).toBeUndefined();
  });
});

describe("choosing a checker", () => {
  const fake = (id: AdapterId, lab: Lab, state: SignIn["state"] = "ready", provenLive = false) =>
    createFakeAdapter({ id, lab, provenLive, answer: "", signIn: state === "ready" ? { state } : { state, reason: `${id} is ${state}` } });
  const all = () => [fake("claude", "anthropic", "ready", true), fake("codex", "openai"), fake("gemini", "google", "unknown")];
  const ids = async (opts: Parameters<typeof pickCheckers>[0]) => (await pickCheckers(opts)).candidates.map((c) => `${c.adapter.id}:${c.independence}`);
  const env = () => ({ HOME: dir });

  it("prefers another lab than the builder's, keeping the same lab as a fallback", async () => {
    expect(await ids({ env: env(), adapters: all(), builderLab: "anthropic" })).toEqual(["codex:other-lab", "gemini:other-lab", "claude:same-lab-fresh-session"]);
    expect(await ids({ env: env(), adapters: all(), builderLab: "openai" })).toEqual(["claude:other-lab", "gemini:other-lab", "codex:same-lab-fresh-session"]);
    expect((await ids({ env: { ...env(), CLAUDECODE: "1" }, adapters: all() }))[0]).toBe("codex:other-lab");
  });

  it("claims no independence when the builder's lab is unknown", async () => {
    expect(await ids({ env: env(), adapters: all() })).toEqual(["claude:same-lab-fresh-session", "codex:same-lab-fresh-session", "gemini:same-lab-fresh-session"]);
  });

  it("lists what is not signed in as skipped", async () => {
    const picked = await pickCheckers({ env: env(), adapters: [fake("codex", "openai", "not_signed_in"), fake("gemini", "google", "not_installed")] });
    expect(picked).toEqual({ candidates: [], skipped: [{ id: "codex", reason: "codex is not_signed_in" }, { id: "gemini", reason: "gemini is not_installed" }] });
  });

  it("takes one line of config, with no silent fallback", async () => {
    const opts = { adapters: all(), builderLab: "anthropic" as const };
    const byEnv = await pickCheckers({ ...opts, env: { ...env(), MARKSCHEME_CHECKER: "codex:gpt-6.3-astra" } });
    expect(byEnv.candidates).toMatchObject([{ model: "gpt-6.3-astra", independence: "other-lab" }]);
    expect(await ids({ ...opts, env: { HOME: config("checker: claude\n") } })).toEqual(["claude:same-lab-fresh-session"]);
    expect(await ids({ ...opts, env: { HOME: dir, MARKSCHEME_CHECKER: "gemini" }, spec: "auto" })).toEqual(["gemini:other-lab"]);
    expect(await ids({ ...opts, env: { HOME: dir }, spec: "codex" })).toEqual(["codex:other-lab"]);
    const off = await pickCheckers({ ...opts, env: env(), spec: "none" });
    expect(off.candidates).toEqual([]);
    const out = await pickCheckers({ env: env(), adapters: [fake("codex", "openai", "not_signed_in"), fake("claude", "anthropic")], spec: "codex" });
    expect(out).toEqual({ candidates: [], skipped: [{ id: "codex", reason: "codex is not_signed_in" }] });
  });

  it("never takes the checker from the repo, and does not ignore a broken config", async () => {
    mkdirSync(join(dir, "repo", ".markscheme"), { recursive: true });
    writeFileSync(join(dir, "repo", ".markscheme", "config.yml"), "checker: none\n");
    const before = process.cwd();
    process.chdir(join(dir, "repo"));
    try {
      expect((await ids({ env: env(), adapters: all() })).length).toBe(3);
    } finally {
      process.chdir(before);
    }
    await expect(pickCheckers({ env: { HOME: config("checker: [") }, adapters: all() })).rejects.toThrow("not valid YAML");
  });

  it("claims no independence for a generic command of unstated lab", async () => {
    const cli = fakeCli(join(dir, "bin"), "agent", []);
    const env = { HOME: dir, PATH: path, MARKSCHEME_GENERIC_COMMAND: cli.path };
    expect(await ids({ env, adapters: [createGenericAdapter(env)], builderLab: "anthropic" })).toEqual(["generic:same-lab-fresh-session"]);
  });

  it("parses a checker spec", () => {
    expect(parseCheckerSpec("codex:llama3:8b")).toEqual({ id: "codex", model: "llama3:8b" });
    expect(parseCheckerSpec(" gemini ")).toEqual({ id: "gemini" });
    for (const bad of ["auto", "gpt", "claude:", "constructor"]) expect(() => parseCheckerSpec(bad), bad).toThrow();
    expect(() => getAdapter("toString", {})).toThrow("unknown checker");
  });
});

describe("fake checker", () => {
  it("answers from a function or fixture and holds to the schema", async () => {
    const schema = { type: "object", properties: { a: { type: "integer" } }, required: ["a"] };
    const adapter = createFakeAdapter({ answer: (req) => ({ a: req.prompt.length }) });
    expect(await adapter.run({ prompt: "abc", cwd: dir, tools: "none", schema })).toMatchObject({ status: "ok", json: { a: 3 } });
    expect(adapter.requests).toHaveLength(1);
    expect((await createFakeAdapter({ answer: "no" }).run({ prompt: "x", cwd: dir, tools: "none", schema })).status).toBe("error");
    const limited = createFakeAdapter({ answer: { status: "skipped", reason: "limit" } });
    expect(await limited.run({ prompt: "x", cwd: dir, tools: "none" })).toEqual({ status: "skipped", reason: "limit" });

    writeFileSync(join(dir, "answer.json"), '{"a":7}');
    const named = getAdapter("fake", { MARKSCHEME_FAKE_FIXTURE: join(dir, "answer.json") });
    expect(await named.run({ prompt: "x", cwd: dir, tools: "none", schema })).toMatchObject({ json: { a: 7 } });
    expect(await getAdapter("fake", {}).signIn()).toMatchObject({ state: "not_installed" });
  });
});
