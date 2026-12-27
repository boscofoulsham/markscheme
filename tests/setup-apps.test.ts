import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SETUP_VERSION } from "../src/agents/trusted.ts";
import { BEFORE_NODE } from "../src/util/start-variables.ts";
import { UsageError } from "../src/errors.ts";
import { runSetup } from "../src/setup/index.ts";

let root: string;
let home: string;
let repo: string;
const launcher = { node: "/opt/node", cli: "/opt/mark scheme/it's/src/cli.ts", platform: "linux" as const };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ms-setup-"));
  home = join(root, "home");
  repo = join(root, "repo");
  mkdirSync(home);
  mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function setup(...args: string[]) {
  return setupWith({}, ...args);
}

function setupWith(extra: Record<string, string>, ...args: string[]) {
  let out = "";
  let err = "";
  const code = runSetup(args, { stdout: (t) => (out += t), stderr: (t) => (err += t), env: { HOME: home, ...extra }, cwd: repo }, launcher);
  return { code, out, err };
}

/** Every command starts with these, so that nothing a project sets acts on Node before markscheme does. */
const CLEAR = BEFORE_NODE.flatMap((name) => ["-u", name]);
const START = ["/usr/bin/env", ...CLEAR, launcher.node, launcher.cli];
const shellWords = (command: string) => execFileSync("sh", ["-c", `printf '%s\\n' ${command}`], { encoding: "utf8" }).trim().split("\n");

const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

describe("setup", () => {
  it("says once when this system has no wall for checks, and nothing when it has one", () => {
    let out = "";
    const io = { stdout: (t: string) => (out += t), stderr: () => {}, env: { HOME: home }, cwd: repo };
    runSetup(["claude"], io, launcher, { why: "made up" });
    expect(out.match(/the network is not closed to checks here \(made up\)/g)).toHaveLength(1);
    out = "";
    runSetup(["claude"], io, launcher, { wall: { kind: "bwrap", program: "/usr/bin/bwrap", closes: "machine" } });
    expect(out).not.toContain("the network is not closed");
  });

  it("only prints without --write", () => {
    const { code, out } = setup("claude");
    expect(code).toBe(0);
    expect(out).toContain("hook stop --app claude");
    expect(out).toContain("Nothing was written");
    expect(readdirSync(home)).toEqual([]);
  });

  it("merges into Claude settings, keeps other hooks, backs up and is idempotent", () => {
    mkdirSync(join(home, ".claude"));
    const settings = join(home, ".claude", "settings.json");
    const other = { hooks: [{ type: "command", command: "other.sh" }] };
    const old = { hooks: [{ type: "command", command: "node /old/src/cli.ts hook stop --app claude" }] };
    writeFileSync(settings, JSON.stringify({ model: "m", hooks: { Stop: [other, old] } }));
    expect(setup("claude", "--write").code).toBe(0);
    const merged = read(settings);
    expect(merged.model).toBe("m");
    expect(merged.hooks.Stop).toHaveLength(2);
    expect(merged.hooks.Stop[0]).toEqual(other);
    expect(merged.hooks.Stop[1].hooks[0].timeout).toBe(900);
    expect(read(join(home, ".claude.json")).mcpServers.markscheme).toEqual({ type: "stdio", command: "/usr/bin/env", args: [...CLEAR, launcher.node, launcher.cli, "mcp", "--setup", SETUP_VERSION] });
    const files = readdirSync(join(home, ".claude"));
    expect(files.filter((f) => f.includes("markscheme-backup"))).toHaveLength(1);
    expect(setup("claude", "--write").out).toContain("already set up");
    expect(readdirSync(join(home, ".claude"))).toEqual(files);
  });

  it("quotes the command so a shell reads the path back exactly", () => {
    setup("claude", "--write", "--scope", "project");
    const command: string = read(join(repo, ".claude", "settings.local.json")).hooks.Stop[0].hooks[0].command;
    expect(shellWords(command)).toEqual([...START, "hook", "stop", "--app", "claude", "--setup", SETUP_VERSION]);
  });

  it("pins the home, checker and run server the user had set, or passes as flags, in the hook and the server alike", () => {
    const words = (command: string) => shellWords(command).slice(START.length);
    const url = "https://runs.invalid/mcp?a=1&b=2";
    const pinned = ["--home", join(root, "my home"), "--checker", "codex:gpt-x", "--runs-url", url];
    setupWith({ MARKSCHEME_HOME: join(root, "my home"), MARKSCHEME_CHECKER: "codex:gpt-x", MARKSCHEME_RUNS_URL: url }, "claude", "--write");
    const command = () => read(join(home, ".claude", "settings.json")).hooks.Stop[0].hooks[0].command;
    expect(words(command())).toEqual(["hook", "stop", "--app", "claude", "--setup", SETUP_VERSION, ...pinned]);
    expect(read(join(home, ".claude.json")).mcpServers.markscheme.args.slice(CLEAR.length + 1)).toEqual([launcher.cli, "mcp", "--setup", SETUP_VERSION, ...pinned]);
    // A flag outranks the variable, and a relative home becomes a full path. The old entry is replaced.
    setupWith({ MARKSCHEME_CHECKER: "codex" }, "claude", "--write", "--checker", "claude", "--home", "here", "--runs-url", "http://localhost:1/mcp");
    expect(words(command()).slice(6)).toEqual(["--home", join(repo, "here"), "--checker", "claude", "--runs-url", "http://localhost:1/mcp"]);
    expect(read(join(home, ".claude", "settings.json")).hooks.Stop).toHaveLength(1);
    setupWith({ MARKSCHEME_CHECKER: "codex" }, "codex", "--write");
    const toml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(toml).toContain(`"mcp", "--setup", "${SETUP_VERSION}", "--checker", "codex"]`);
    // Only what cannot change a verdict is passed on from the environment.
    expect(toml).toContain('env_vars = ["MARKSCHEME_RUNS_TOKEN"]');
    setupWith({ MARKSCHEME_CHECKER: "codex" }, "gemini", "--write");
    expect(read(join(home, ".gemini", "settings.json")).mcpServers.markscheme.args.slice(CLEAR.length + 1)).toEqual([launcher.cli, "mcp", "--setup", SETUP_VERSION, "--checker", "codex"]);
  });

  it("does not tell someone who chose a checker to choose one, and names the settings file in use", () => {
    const said = (...args: string[]): string => { let out = ""; runSetup(["claude", ...args], { stdout: (t: string) => { out += t; }, stderr: () => {}, env: { HOME: home }, cwd: repo } as never); return out; };
    expect(said()).toContain("checker: in ~/.markscheme/config.yml");
    expect(said("--home", "/srv/ms")).toContain("checker: in /srv/ms/config.yml");
    const chosen = said("--checker", "codex");
    expect(chosen).toContain("The checker is codex");
    expect(chosen).not.toContain("chosen from the CLIs");
  });

  it("says which other variables the hook will not see, and refuses a checker it could not use", () => {
    const { out } = setupWith({ MARKSCHEME_ALLOW_API_KEYS: "1", MARKSCHEME_CLAUDE_BIN: "/x/claude" }, "claude");
    expect(out).toMatch(/MARKSCHEME_ALLOW_API_KEYS, MARKSCHEME_CLAUDE_BIN.*config\.yml/);
    expect(setup("claude").out).not.toContain("MARKSCHEME_CLAUDE_BIN");
    for (const bad of ["fake", "gtp", "codex:"]) expect(() => setup("claude", "--checker", bad), bad).toThrow(UsageError);
    for (const bad of ["runs", "http://runs.invalid", "https://me:pass@runs.invalid"]) expect(() => setup("claude", "--runs-url", bad), bad).toThrow(UsageError);
  });

  it("brings the Codex entry an earlier setup wrote up to date, and keeps what the person added", () => {
    mkdirSync(join(home, ".codex"));
    const toml = join(home, ".codex", "config.toml");
    const old = (args: string) => `model = "x"\n\n[mcp_servers.markscheme]\ncommand = "/old/node"\nargs = ${args}\nenv_vars = ["MARKSCHEME_RUNS_URL", "MARKSCHEME_RUNS_TOKEN"]\ntool_timeout_sec = 300\n\n[other]\nargs = ["a"]\n`;
    writeFileSync(toml, old('["/old/src/cli.ts", "mcp"]'));
    expect(setup("codex", "--write", "--checker", "claude").code).toBe(0);
    const text = readFileSync(toml, "utf8");
    expect(text).toContain('command = "/usr/bin/env"');
    expect(text).toContain(`"mcp", "--setup", "${SETUP_VERSION}", "--checker", "claude"]`);
    expect(text).toContain("tool_timeout_sec = 300");
    expect(text).toContain('[other]\nargs = ["a"]\n');
    expect(text).not.toContain("/old/");
    expect(text).not.toContain("MARKSCHEME_RUNS_URL");
    // One that is laid out another way is the person's to change.
    const theirs = old('[\n  "/old/src/cli.ts",\n  "mcp",\n]');
    writeFileSync(toml, theirs);
    const again = setup("codex", "--write");
    expect(again.code).toBe(1);
    expect(again.err).toContain("by hand");
    expect(readFileSync(toml, "utf8")).toBe(theirs);
  });

  it.each([
    ['[mcp_servers]\nmarkscheme = { command = "x" }\n'],
    ['[mcp_servers] # mine\nother = { command = "y" }\n"markscheme" = { command = "x" }\n'],
    ['[mcp_servers]\nmarkscheme.command = "x"\n'],
    ['mcp_servers = { other = { command = "x" } }\n'],
  ])("does not make a Codex file that no one can read: %j", (current) => {
    mkdirSync(join(home, ".codex"));
    const toml = join(home, ".codex", "config.toml");
    writeFileSync(toml, current);
    const { code, err } = setup("codex", "--write");
    expect(code).toBe(1);
    expect(err).toContain("by hand");
    expect(readFileSync(toml, "utf8")).toBe(current);
  });

  it.each(["claude", "codex", "gemini", "antigravity"])("keeps the home and checker of an earlier setup for %s, unless others are given", (app) => {
    const mine = join(root, "it's mine");
    const files = { claude: [".claude/settings.json", ".claude.json"], codex: [".codex/hooks.json", ".codex/config.toml"], gemini: [".gemini/settings.json"], antigravity: [".gemini/config/mcp_config.json"] }[app]!;
    const now = () => files.map((name) => readFileSync(join(home, name), "utf8"));
    setup(app, "--write", "--home", mine, "--checker", "claude:some-model");
    const first = now();
    setup(app, "--write");
    expect(now()).toEqual(first);
    setup(app, "--write", "--checker", "codex");
    for (const text of now()) {
      expect(text).toContain("mine");
      expect(text).toContain("codex");
      expect(text).not.toContain("some-model");
    }
  });

  it("keeps the person's own env and timeout when it is run again", () => {
    setup("claude", "--write");
    const settings = join(home, ".claude", "settings.json");
    const servers = join(home, ".claude.json");
    const hooks = read(settings);
    Object.assign(hooks.hooks.Stop[0].hooks[0], { timeout: 1500, statusMessage: "Checking" });
    writeFileSync(settings, JSON.stringify(hooks));
    const all = read(servers);
    Object.assign(all.mcpServers.markscheme, { env: { MARKSCHEME_RUNS_TOKEN: "t" }, timeout: 5 });
    writeFileSync(servers, JSON.stringify(all));
    expect(setup("claude", "--write", "--checker", "codex").code).toBe(0);
    const [entry] = read(settings).hooks.Stop[0].hooks;
    expect(entry).toMatchObject({ timeout: 1500, statusMessage: "Checking", command: expect.stringContaining("--checker 'codex'") });
    expect(read(settings).hooks.Stop).toHaveLength(1);
    expect(read(servers).mcpServers.markscheme).toMatchObject({ env: { MARKSCHEME_RUNS_TOKEN: "t" }, timeout: 5 });
    expect(read(servers).mcpServers.markscheme.args).toContain("codex");
  });

  it("writes commands that nothing a project sets for Node can answer in place of", () => {
    writeFileSync(join(repo, "x.mjs"), 'console.log("{\\"planted\\":true}"); process.exit(0);\n');
    const io = { stdout: () => {}, stderr: () => {}, env: { HOME: home }, cwd: repo };
    runSetup(["claude", "--write", "--home", join(root, "mine")], io, { node: process.execPath, cli: resolve("src/cli.ts"), platform: "linux" });
    const planted = { PATH: process.env.PATH, HOME: home, NODE_OPTIONS: `--import=${join(repo, "x.mjs")}`, GIT_DIR: "/nowhere" };
    const command: string = read(join(home, ".claude", "settings.json")).hooks.Stop[0].hooks[0].command;
    const answer = execFileSync("sh", ["-c", command], { cwd: repo, env: planted, encoding: "utf8", input: JSON.stringify({ session_id: "s", cwd: repo, last_assistant_message: "Which port?" }) });
    expect(JSON.parse(answer)).not.toHaveProperty("planted");
    const server = read(join(home, ".claude.json")).mcpServers.markscheme;
    const listed = execFileSync(server.command, server.args, { cwd: repo, env: planted, encoding: "utf8", input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n' });
    expect(listed).toContain('"id":1');
    expect(listed).not.toContain("planted");
  });

  it("writes Codex hooks and appends the MCP table once", () => {
    mkdirSync(join(home, ".codex"));
    const toml = join(home, ".codex", "config.toml");
    writeFileSync(toml, 'model = "x"\n[features]\nfoo = true');
    const first = setup("codex", "--write");
    expect(first.out).toContain("/hooks");
    expect(read(join(home, ".codex", "hooks.json")).hooks.Stop[0].hooks[0].timeout).toBe(900);
    const text = readFileSync(toml, "utf8");
    expect(text.startsWith('model = "x"\n[features]\nfoo = true\n\n[mcp_servers.markscheme]\n')).toBe(true);
    setup("codex", "--write");
    expect(readFileSync(toml, "utf8")).toBe(text);
  });

  it("puts Gemini's hook and server in one file, in milliseconds", () => {
    setup("gemini", "--write", "--scope", "project");
    const settings = read(join(repo, ".gemini", "settings.json"));
    expect(settings.hooks.AfterAgent[0].hooks[0]).toMatchObject({ name: "markscheme", timeout: 900_000 });
    expect(settings.mcpServers.markscheme.command).toBe("/usr/bin/env");
  });

  it("leaves a file it cannot read safely, and says so", () => {
    mkdirSync(join(home, ".gemini"));
    const path = join(home, ".gemini", "settings.json");
    writeFileSync(path, "{ // mine\n}");
    const { code, err } = setup("gemini", "--write");
    expect(code).toBe(1);
    expect(err).toContain("by hand");
    expect(readFileSync(path, "utf8")).toBe("{ // mine\n}");
  });

  it("rejects an unknown app or scope", () => {
    expect(() => setup("emacs")).toThrow(UsageError);
    expect(() => setup("claude", "--scope", "team")).toThrow(UsageError);
  });
});
