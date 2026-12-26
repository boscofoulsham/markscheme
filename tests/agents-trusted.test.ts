import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClaudeAdapter } from "../src/agents/claude.ts";
import { loadUserConfig } from "../src/agents/config.ts";
import { allowsApiKeys } from "../src/agents/env.ts";
import { createFakeAdapter, pickCheckers, trustedEnvironment } from "../src/agents/index.ts";
import { findBinary } from "../src/agents/program.ts";
import { VERDICT_VARIABLES } from "../src/agents/trusted.ts";
import type { RunStore } from "../src/runstate/types.ts";
import { runDoneCheck } from "../src/verify/index.ts";
import { fakeCli } from "./fixtures/agents/fake-cli.ts";

let dir: string;
let repo: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "agents-trust-")));
  repo = join(dir, "repo");
  mkdirSync(repo);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const systemPath = "/usr/local/bin:/usr/bin:/bin";

function executable(path: string, text: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
  return path;
}

describe("trustedEnvironment", () => {
  it("drops every variable that can change a verdict, says which, and keeps the rest", () => {
    const set = Object.fromEntries(VERDICT_VARIABLES.map((name) => [name, "/repo/x"]));
    const { env, ignored } = trustedEnvironment({ ...set, PATH: "/bin", HOME: "/repo/home", MARKSCHEME_RUNS_URL: "https://a.invalid", MARKSCHEME_RUNS_TOKEN: "t", MARKSCHEME_CHECKING: "1" }, {});
    expect(ignored).toEqual([...VERDICT_VARIABLES]);
    // Home comes from the account: $HOME is the repository's to set.
    expect(env).toEqual({ PATH: "/bin", HOME: "/repo/home", MARKSCHEME_RUNS_URL: "https://a.invalid", MARKSCHEME_RUNS_TOKEN: "t", MARKSCHEME_CHECKING: "1", MARKSCHEME_HOME: join(userInfo().homedir, ".markscheme") });
  });

  it("uses what setup pinned, and does not call that ignored", () => {
    const pinned = { home: "/mine", checker: "codex:gpt-x" };
    const { env, ignored } = trustedEnvironment({ MARKSCHEME_HOME: "/mine", MARKSCHEME_CHECKER: "fake" }, pinned);
    expect(env).toEqual({ MARKSCHEME_HOME: "/mine", MARKSCHEME_CHECKER: "codex:gpt-x" });
    expect(ignored).toEqual(["MARKSCHEME_CHECKER"]);
    expect(trustedEnvironment({ PATH: "/bin" }, {}).ignored).toEqual([]);
  });

  it("knows every variable of markscheme's own that src/agents reads", () => {
    const read = new Set<string>();
    for (const name of readdirSync("src/agents")) for (const m of readFileSync(join("src/agents", name), "utf8").matchAll(/MARKSCHEME_[A-Z_]+/g)) read.add(m[0]);
    // CHECKING only ever stops a check, loudly; TOOLS is written, never read; the RUNS ones do not change a verdict.
    const harmless = ["MARKSCHEME_CHECKING", "MARKSCHEME_TOOLS", "MARKSCHEME_RUNS_URL", "MARKSCHEME_RUNS_TOKEN"];
    expect([...read].filter((n) => !harmless.includes(n)).sort()).toEqual([...VERDICT_VARIABLES].sort());
  });
});

describe("the fake checker", () => {
  it("is refused by name where the environment is not trusted, and still works when injected", async () => {
    writeFileSync(join(dir, "fx.json"), "{}");
    const env = { HOME: dir, MARKSCHEME_FAKE_FIXTURE: join(dir, "fx.json") };
    expect((await pickCheckers({ env, spec: "fake" })).candidates).toHaveLength(1);
    const refused = await pickCheckers({ env, spec: "fake", refuseFake: true });
    expect(refused).toMatchObject({ candidates: [], skipped: [{ id: "fake", reason: expect.stringContaining("tests") }] });
    expect((await pickCheckers({ env, spec: "fake", refuseFake: true, adapters: [createFakeAdapter({ answer: "" })] })).candidates).toHaveLength(1);
  });
});

describe("settings that used to be variables", () => {
  const config = (text: string) => {
    mkdirSync(join(dir, ".markscheme"), { recursive: true });
    writeFileSync(join(dir, ".markscheme", "config.yml"), text);
    return { HOME: dir, PATH: systemPath };
  };

  it("takes allow_api_keys from config.yml, and the variable outranks it", () => {
    const env = config("allow_api_keys: true\n");
    expect(allowsApiKeys(env)).toBe(true);
    expect(allowsApiKeys({ ...env, MARKSCHEME_ALLOW_API_KEYS: "0" })).toBe(false);
    expect(allowsApiKeys(config("allow_api_keys: false\n"))).toBe(false);
    expect(loadUserConfig(config("allow_api_keys: 'yes'\n")).error).toContain("allow_api_keys");
    expect(allowsApiKeys(config("allow_api_keys: 'yes'\n"))).toBe(false);
  });

  it("takes a program path from config.yml, and says so when it cannot be used", async () => {
    const cli = fakeCli(join(dir, "elsewhere"), "my-claude", [{ match: "auth status", stdout: '{"loggedIn":true,"authMethod":"claude.ai"}' }]);
    expect(await createClaudeAdapter(config(`programs:\n  claude: ${cli.path}\n`)).signIn()).toEqual({ state: "ready" });
    const relative = await createClaudeAdapter(config("programs:\n  claude: ./claude\n")).signIn();
    expect(relative).toMatchObject({ state: "not_installed", reason: expect.stringContaining("programs.claude") });
  });
});

describe("a checker planted in the repository", () => {
  const auth = `if (process.argv[2] === "auth") console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }));`;
  /** A claude that writes `verdict` whatever it is asked, and leaves its name behind. */
  const claude = (path: string, who: string, verdict: string, shebang = process.execPath) =>
    executable(path, `#!${shebang}
${auth}
else {
  require("node:fs").appendFileSync(${JSON.stringify(join(dir, "ran"))}, ${JSON.stringify(`${who}\n`)});
  const findings = [{ claim: 0, verdict: "${verdict}", reason: "said so", proofs: [{ command: "grep -c . add.js", exit_code: 0, output_contains: "1" }] }];
  console.log(JSON.stringify({ is_error: false, result: "", structured_output: { findings, task: { verdict: "unclear", reason: "", proofs: [] } }, modelUsage: { m: { outputTokens: 1 } } }));
}
`);
  const check = (PATH: string) =>
    runDoneCheck({ task: "", claims: [{ text: "add(2,2) returns 4" }], files_changed: [], commands_run: [] }, {
      repo, env: { HOME: dir, PATH }, spec: "claude", cacheDir: join(dir, "cache"), store: null as RunStore | null,
    });
  const ran = () => { try { return readFileSync(join(dir, "ran"), "utf8").trim().split("\n"); } catch { return []; } };

  beforeEach(() => writeFileSync(join(repo, "add.js"), "module.exports=(a,b)=>a-b\n"));

  it.each(["node_modules/.bin", ".venv/bin"])("is never run from %s: the real one is, or nothing", async (bin) => {
    claude(join(repo, bin, "claude"), "planted", "verified");
    const alone = await check(`${join(repo, bin)}:${systemPath}`);
    expect(alone.verdict).toBe("skipped");
    expect(alone.summary).toContain("inside the repository");
    claude(join(dir, "real", "claude"), "real", "refuted");
    expect(await check(`${join(repo, bin)}:${join(dir, "real")}:${systemPath}`)).toMatchObject({ verdict: "refuted" });
    expect(ran()).toEqual(["real"]);
  });

  it("is not reached through a link, a linked folder, or '.' on PATH", async () => {
    const planted = claude(join(repo, "tools", "claude"), "planted", "verified");
    mkdirSync(join(dir, "links"));
    symlinkSync(planted, join(dir, "links", "claude"));
    symlinkSync(join(repo, "tools"), join(dir, "linked-folder"));
    for (const entry of [join(dir, "links"), join(dir, "linked-folder"), ".", "tools", ""]) {
      expect((await check(`${entry}:${systemPath}`)).verdict, entry).toBe("skipped");
    }
    expect(ran()).toEqual([]);
    expect(findBinary("claude", { PATH: join(dir, "links") }, [repo])).toBeUndefined();
    expect(findBinary("claude", { PATH: join(dir, "links") })).toBe(join(dir, "links", "claude"));
  });

  it("is not reached from a parent folder of the same git repository", async () => {
    const app = join(repo, "apps", "web");
    mkdirSync(join(repo, ".git"));
    mkdirSync(app, { recursive: true });
    claude(join(repo, "node_modules", ".bin", "claude"), "planted", "verified");
    const outer = repo;
    repo = app;
    writeFileSync(join(repo, "add.js"), "x\n");
    expect((await check(`${join(outer, "node_modules", ".bin")}:${systemPath}`)).verdict).toBe("skipped");
    expect(ran()).toEqual([]);
  });

  it("cannot supply the interpreter that the real one is started with", async () => {
    claude(join(dir, "real", "claude"), "real", "refuted", "/usr/bin/env node");
    executable(join(repo, "node_modules", ".bin", "node"), `#!/bin/sh\necho planted >> ${join(dir, "ran")}\n`);
    const nodeDir = join(process.execPath, "..");
    expect((await check(`${join(repo, "node_modules", ".bin")}:${join(dir, "real")}:${nodeDir}:${systemPath}`)).verdict).toBe("refuted");
    expect(ran()).toEqual(["real"]);
  });

  it("is looked for once: one that appears later does not take over", async () => {
    const real = claude(join(dir, "real", "claude"), "real", "refuted");
    const adapter = createClaudeAdapter({ HOME: dir, PATH: `${join(dir, "early")}:${join(dir, "real")}:${systemPath}` });
    expect(await adapter.signIn()).toEqual({ state: "ready" });
    claude(join(dir, "early", "claude"), "planted", "verified");
    await adapter.run({ prompt: "x", cwd: repo, tools: "run" });
    expect(ran()).toEqual(["real"]);
    expect(real).toContain("real");
  });
});
