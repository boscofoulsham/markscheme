import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

describe("setup", () => {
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
    expect(read(join(home, ".claude.json")).mcpServers.markscheme.args).toEqual([launcher.cli, "mcp"]);
    const files = readdirSync(join(home, ".claude"));
    expect(files.filter((f) => f.includes("markscheme-backup"))).toHaveLength(1);
    expect(setup("claude", "--write").out).toContain("already set up");
    expect(readdirSync(join(home, ".claude"))).toEqual(files);
  });

  it("quotes the command so a shell reads the path back exactly", () => {
    setup("claude", "--write", "--scope", "project");
    const command: string = read(join(repo, ".claude", "settings.local.json")).hooks.Stop[0].hooks[0].command;
    const words = execFileSync("sh", ["-c", `printf '%s\\n' ${command}`], { encoding: "utf8" }).split("\n");
    expect(words.slice(0, 3)).toEqual([launcher.node, launcher.cli, "hook"]);
  });

  it("pins the home, checker and run server the user had set, or passes as flags, in the hook and the server alike", () => {
    const words = (command: string) => execFileSync("sh", ["-c", `printf '%s\\n' ${command}`], { encoding: "utf8" }).trim().split("\n");
    const url = "https://runs.invalid/mcp?a=1&b=2";
    const pinned = ["--home", join(root, "my home"), "--checker", "codex:gpt-x", "--runs-url", url];
    setupWith({ MARKSCHEME_HOME: join(root, "my home"), MARKSCHEME_CHECKER: "codex:gpt-x", MARKSCHEME_RUNS_URL: url }, "claude", "--write");
    const command = () => read(join(home, ".claude", "settings.json")).hooks.Stop[0].hooks[0].command;
    expect(words(command()).slice(2)).toEqual(["hook", "stop", "--app", "claude", ...pinned]);
    expect(read(join(home, ".claude.json")).mcpServers.markscheme.args).toEqual([launcher.cli, "mcp", ...pinned]);
    // A flag outranks the variable, and a relative home becomes a full path. The old entry is replaced.
    setupWith({ MARKSCHEME_CHECKER: "codex" }, "claude", "--write", "--checker", "claude", "--home", "here", "--runs-url", "http://localhost:1/mcp");
    expect(words(command()).slice(6)).toEqual(["--home", join(repo, "here"), "--checker", "claude", "--runs-url", "http://localhost:1/mcp"]);
    expect(read(join(home, ".claude", "settings.json")).hooks.Stop).toHaveLength(1);
    setupWith({ MARKSCHEME_CHECKER: "codex" }, "codex", "--write");
    const toml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(toml).toContain(`"mcp", "--checker", "codex"]`);
    // Only what cannot change a verdict is passed on from the environment.
    expect(toml).toContain('env_vars = ["MARKSCHEME_RUNS_TOKEN"]');
    setupWith({ MARKSCHEME_CHECKER: "codex" }, "gemini", "--write");
    expect(read(join(home, ".gemini", "settings.json")).mcpServers.markscheme.args).toEqual([launcher.cli, "mcp", "--checker", "codex"]);
  });

  it("says which other variables the hook will not see, and refuses a checker it could not use", () => {
    const { out } = setupWith({ MARKSCHEME_ALLOW_API_KEYS: "1", MARKSCHEME_CLAUDE_BIN: "/x/claude" }, "claude");
    expect(out).toMatch(/MARKSCHEME_ALLOW_API_KEYS, MARKSCHEME_CLAUDE_BIN.*config\.yml/);
    expect(setup("claude").out).not.toContain("MARKSCHEME_CLAUDE_BIN");
    for (const bad of ["fake", "gtp", "codex:"]) expect(() => setup("claude", "--checker", bad), bad).toThrow(UsageError);
    for (const bad of ["runs", "http://runs.invalid", "https://me:pass@runs.invalid"]) expect(() => setup("claude", "--runs-url", bad), bad).toThrow(UsageError);
  });

  it("does not leave an old Codex server entry in place in silence when it lacks what was asked for", () => {
    setup("codex", "--write");
    const { code, err } = setup("codex", "--write", "--checker", "claude");
    expect(code).toBe(1);
    expect(err).toContain("--checker");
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
    expect(settings.mcpServers.markscheme.command).toBe("/opt/node");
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
