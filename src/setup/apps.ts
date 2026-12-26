// What `markscheme setup` writes for each app: where the app keeps its hook and MCP settings, what to add, and what
// the person still has to do by hand. With src/hook/apps.ts, the only place outside src/agents/ that tells apps apart.

import { join } from "node:path";
import { configPath } from "../agents/config.ts";
import { SETUP_VERSION } from "../agents/trusted.ts";
import type { AppId } from "../hook/apps.ts";
import { DEFAULT_HOOK_TIMEOUT_S } from "../hook/index.ts";
import { BEFORE_NODE } from "../util/start-variables.ts";

/** The app's own limit sits above the hook's, so the hook can answer "not checked" before it is killed. */
export const APP_TIMEOUT_S = DEFAULT_HOOK_TIMEOUT_S + 60;

export interface Launcher {
  node: string;
  cli: string;
  platform: NodeJS.Platform;
}

export interface PlanInput {
  scope: "user" | "project";
  home: string;
  repo: string;
  env: Record<string, string | undefined>;
  launcher: Launcher;
  /** Flags for both commands: what the user had chosen, which the hook and the server will not read from variables. */
  pinned: string[];
}

export interface Change {
  path: string;
  /** What this adds, shown to the person. */
  snippet: string;
  /** The whole new file text, or an error saying why it will not be touched. */
  apply(current: string | undefined): string;
}

export interface Plan {
  changes: Change[];
  notes: string[];
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

function objectAt(parent: Json, key: string): Json {
  const value = parent[key] ?? {};
  if (!isObject(value)) throw new Error(`"${key}" is not an object`);
  parent[key] = value;
  return value;
}

/** Parses, edits and prints a JSON settings file, keeping everything it does not own. */
function editJson(edit: (root: Json) => void): Change["apply"] {
  return (current) => {
    let root: unknown;
    try {
      root = current === undefined || current.trim() === "" ? {} : JSON.parse(current);
    } catch {
      throw new Error("it is not plain JSON (comments or a typo); add the snippet by hand");
    }
    if (!isObject(root)) throw new Error("it does not hold a JSON object");
    const before = JSON.stringify(root);
    edit(root);
    // Unchanged settings keep their own formatting.
    return current !== undefined && JSON.stringify(root) === before ? current : `${JSON.stringify(root, null, 2)}\n`;
  };
}

function quote(part: string, platform: NodeJS.Platform): string {
  if (platform === "win32") return `"${part.replace(/"/g, "")}"`;
  return `'${part.replace(/'/g, `'\\''`)}'`;
}

/** The program and its arguments up to markscheme's own. A project's settings can set variables that run code in Node. */
function start({ node, cli, platform }: Launcher): [string, ...string[]] {
  // Windows has no env program.
  if (platform === "win32") return [node, cli];
  return ["/usr/bin/env", ...BEFORE_NODE.flatMap((name) => ["-u", name]), node, cli];
}

/** What starts the MCP server. */
function server(launcher: Launcher, pinned: readonly string[]): { command: string; args: string[] } {
  const [command, ...rest] = start(launcher);
  return { command, args: [...rest, "mcp", "--setup", SETUP_VERSION, ...pinned] };
}

export function hookCommand(app: AppId, launcher: Launcher, pinned: readonly string[] = []): string {
  const word = (part: string): string => (/^[\w@%+=:,./-]+$/.test(part) && !/^(--)?$/.test(part) ? part : quote(part, launcher.platform));
  const flags = pinned.map((part) => ` ${part.startsWith("--") ? part : quote(part, launcher.platform)}`).join("");
  return `${start(launcher).map(word).join(" ")} hook stop --app ${app} --setup ${SETUP_VERSION}${flags}`;
}

function isOurs(app: AppId, hook: unknown): boolean {
  if (!isObject(hook) || typeof hook.command !== "string") return false;
  return hook.command.includes(`hook stop --app ${app}`) && /markscheme|cli\.ts/.test(hook.command);
}

/** The words of a command as `quote` and `hookCommand` wrote them. */
const wordsOf = (command: string): string[] =>
  [...command.matchAll(/(?:'[^']*'|"[^"]*"|\\.|[^\s'"\\])+/g)].map(([word]) => word.replace(/'([^']*)'|"([^"]*)"|\\(.)/g, (_all, one?: string, two?: string, three?: string) => one ?? two ?? three ?? ""));

const PINNED = ["--home", "--checker", "--runs-url"];

/** The flags in what an earlier setup wrote, by name. `texts` are the app's files as they are now. */
export function earlierFlags(app: SetupApp, texts: readonly string[]): Record<string, string> {
  const found: string[][] = [];
  const look = (value: unknown, key?: string): void => {
    if (app !== "antigravity" && isOurs(app, value)) found.push(wordsOf((value as { command: string }).command));
    else if (key === "markscheme" && isObject(value) && Array.isArray(value.args)) found.push(value.args.map(String));
    if (value !== null && typeof value === "object") for (const [name, inner] of Object.entries(value)) look(inner, name);
  };
  for (const text of texts) {
    try {
      look(JSON.parse(text));
    } catch {
      const args = /^args = (\[.*\])[ \t]*$/m.exec(TOML_ENTRY.exec(text)?.[0] ?? "")?.[1];
      try {
        if (args) found.push((JSON.parse(args) as unknown[]).map(String));
      } catch {
        // Laid out by hand: setup says so when it comes to change it.
      }
    }
  }
  const flags: Record<string, string> = {};
  for (const words of found) for (const name of PINNED) {
    const value = words[words.indexOf(name) + 1];
    if (words.includes(name) && value && !(name in flags)) flags[name] = value;
  }
  return flags;
}

/** Replaces our command under hooks.<event>, or adds it. Other hooks, and what the person changed in ours, stay. */
function addHook(root: Json, event: string, app: AppId, group: Json): void {
  const hooks = objectAt(root, "hooks");
  const list = hooks[event] ?? [];
  if (!Array.isArray(list)) throw new Error(`"hooks.${event}" is not a list`);
  const [ours] = group.hooks as [Json];
  let found = false;
  const next = list.flatMap((g: unknown) => {
    if (!isObject(g) || !Array.isArray(g.hooks) || !g.hooks.some((h) => isOurs(app, h))) return [g];
    const kept = g.hooks.flatMap((h: unknown) => {
      if (!isOurs(app, h)) return [h];
      if (found) return [];
      found = true;
      return [{ ...(h as Json), ...ours, timeout: (h as Json).timeout ?? ours.timeout }];
    });
    return kept.length ? [{ ...g, hooks: kept }] : [];
  });
  hooks[event] = found ? next : [...list, group];
}

const json = (value: unknown): string => JSON.stringify(value, null, 2);

function hookChange(path: string, event: string, app: AppId, group: Json): Change {
  return { path, snippet: json({ hooks: { [event]: [group] } }), apply: editJson((root) => addHook(root, event, app, group)) };
}

function mcpChange(path: string, server: Json): Change {
  return {
    path,
    snippet: json({ mcpServers: { markscheme: server } }),
    apply: editJson((root) => {
      const servers = objectAt(root, "mcpServers");
      const old = isObject(servers.markscheme) ? servers.markscheme : {};
      servers.markscheme = { ...old, ...server, ...(old.timeout === undefined ? {} : { timeout: old.timeout }) };
    }),
  };
}

/** Who checks, and where that is changed. */
function checkerNote(pinned: readonly string[]): string {
  const given = (flag: string): string | undefined => (pinned.includes(flag) ? pinned[pinned.indexOf(flag) + 1] : undefined);
  const checker = given("--checker");
  if (checker) return `The checker is ${checker}. To change it, run setup again with --checker.`;
  return `The checker is chosen from the CLIs you are signed in to. To fix it, write checker: in ${configPath({ MARKSCHEME_HOME: given("--home") })}, or run setup again with --checker. The hook and the MCP server ignore the MARKSCHEME_CHECKER variable, because a repository can set it.`;
}

const commonNotes = (pinned: readonly string[]): string[] => [
  checkerNote(pinned),
  "The hook runs as you, so an agent that sets out to edit these settings can turn it off.",
];

function claudePlan({ scope, home, repo, env, launcher, pinned }: PlanInput): Plan {
  const custom = env.CLAUDE_CONFIG_DIR;
  const dir = custom || join(home, ".claude");
  const user = scope === "user";
  const group: Json = { hooks: [{ type: "command", command: hookCommand("claude", launcher, pinned), timeout: APP_TIMEOUT_S }] };
  return {
    changes: [
      // settings.local.json, not settings.json: the command holds a path that only exists on this machine.
      hookChange(user ? join(dir, "settings.json") : join(repo, ".claude", "settings.local.json"), "Stop", "claude", group),
      mcpChange(user ? (custom ? join(custom, ".claude.json") : join(home, ".claude.json")) : join(repo, ".mcp.json"), {
        type: "stdio",
        ...server(launcher, pinned),
      }),
    ],
    notes: [
      "Restart Claude Code, then check with /hooks and /mcp.",
      ...(user ? ["Close Claude Code first: it rewrites .claude.json while running."] : ["Claude Code asks you to approve a project's .mcp.json server. It holds a local path, so think before committing it."]),
      ...commonNotes(pinned),
    ],
  };
}

const TOML_NAME = /^\s*\[?\s*["']?mcp_servers["']?\s*\.\s*["']?markscheme\b/m;
/** markscheme as a key inside [mcp_servers]. A table of the same name after it would make the file invalid. */
const TOML_INLINE = /^\s*\[\s*["']?mcp_servers["']?\s*\][^\n]*\n(?:(?!\s*\[)[^\n]*\n)*?\s*["']?markscheme["']?\s*[.=]/m;

const TOML_ENTRY = /^\[mcp_servers\.markscheme\][ \t]*\n(?:(?!\s*\[)[^\n]*(?:\n|$))*/m;

/** Brings an entry laid out as setup writes it up to date. Undefined when a person laid it out another way. */
function updateToml(text: string, lines: { command: string; args: string; envVars: string }): string | undefined {
  const entry = TOML_ENTRY.exec(text);
  if (!entry) return undefined;
  const command = /^command = "(?:[^"\\]|\\.)*"[ \t]*$/gm;
  const args = /^args = \[(?:\s*"(?:[^"\\]|\\.)*"\s*,?)*\][ \t]*$/gm;
  const one = (pattern: RegExp): string | undefined => {
    const all = entry[0].match(pattern) ?? [];
    return all.length === 1 && !all[0].includes("\n") ? all[0] : undefined;
  };
  if (one(command) === undefined || !/"[^"]*cli\.ts", "mcp"/.test(one(args) ?? "")) return undefined;
  const next = entry[0]
    .replace(command, () => lines.command)
    .replace(args, () => lines.args)
    // The address of the run server is a flag now.
    .replace(/^env_vars = \["MARKSCHEME_[A-Z_", ]*\][ \t]*$/m, () => lines.envVars);
  return text.slice(0, entry.index) + next + text.slice(entry.index + entry[0].length);
}

function codexPlan({ scope, home, repo, env, launcher, pinned }: PlanInput): Plan {
  const user = scope === "user";
  const dir = user ? env.CODEX_HOME || join(home, ".codex") : join(repo, ".codex");
  const group: Json = { hooks: [{ type: "command", command: hookCommand("codex", launcher, pinned), timeout: APP_TIMEOUT_S }] };
  const run = server(launcher, pinned);
  // A JSON string is also a valid TOML basic string.
  const command = `command = ${JSON.stringify(run.command)}`;
  const args = `args = [${run.args.map((a) => JSON.stringify(a)).join(", ")}]`;
  const envVars = 'env_vars = ["MARKSCHEME_RUNS_TOKEN"]';
  const block = [
    "[mcp_servers.markscheme]",
    command,
    args,
    envVars,
    "tool_timeout_sec = 120",
  ].join("\n");
  return {
    changes: [
      hookChange(join(dir, "hooks.json"), "Stop", "codex", group),
      {
        path: join(dir, "config.toml"),
        snippet: block,
        // There is no TOML library here, so a new entry is only appended, and an old one is changed only when it is as setup wrote it.
        apply(current = "") {
          if (TOML_NAME.test(current)) {
            const updated = updateToml(current, { command, args, envVars });
            if (updated !== undefined) return updated;
            throw new Error("it has a markscheme entry that starts the server another way; replace that entry with the snippet by hand");
          }
          if (TOML_INLINE.test(current)) throw new Error("[mcp_servers] holds a markscheme entry on one line there, and a second one would make the file invalid; replace it with the snippet by hand");
          if (/^\s*["']?mcp_servers["']?\s*=/m.test(current)) throw new Error("mcp_servers is written inline there; add the snippet by hand");
          return `${current}${current && !current.endsWith("\n") ? "\n" : ""}${current ? "\n" : ""}${block}\n`;
        },
      },
    ],
    notes: [
      "Codex will not run a new or changed hook until you trust it, and skips it without saying so. Start codex, type /hooks, and trust the markscheme Stop hook. Do this again if the command changes.",
      ...(user ? [] : ["Project settings load only after you have told Codex you trust this project."]),
      "In an existing [mcp_servers.markscheme] entry only the lines that setup wrote are changed. If it is laid out another way, setup says so and leaves it to you.",
      ...commonNotes(pinned),
    ],
  };
}

function geminiPlan({ scope, home, repo, env, launcher, pinned }: PlanInput): Plan {
  const path = join(scope === "user" ? env.GEMINI_CLI_HOME || home : repo, ".gemini", "settings.json");
  const group: Json = {
    hooks: [{ name: "markscheme", type: "command", command: hookCommand("gemini", launcher, pinned), timeout: APP_TIMEOUT_S * 1000 }],
  };
  return {
    changes: [
      hookChange(path, "AfterAgent", "gemini", group),
      mcpChange(path, { ...server(launcher, pinned), timeout: 120_000 }),
    ],
    notes: [
      "Restart Gemini CLI, then check with /hooks panel. Hooks are on by default; hooksConfig.enabled: false turns them off.",
      "In a folder Gemini does not trust it turns MCP servers off, user ones too: trust the folder (/permissions) before expecting the tools.",
      "Gemini asks before running a project hook it has not seen, and hides variables that look like secrets from hooks, so run-state posting to a remote store may not work from the hook.",
      "Set up one scope only, or each turn is checked twice.",
      ...commonNotes(pinned),
    ],
  };
}

/** agy's Stop hook does not carry the agent's last message, so only the MCP server is set up. */
function antigravityPlan({ scope, home, repo, launcher, pinned }: PlanInput): Plan {
  const path = scope === "user" ? join(home, ".gemini", "config", "mcp_config.json") : join(repo, ".agents", "mcp_config.json");
  return {
    changes: [mcpChange(path, server(launcher, pinned))],
    notes: [
      "There is no stop hook for Antigravity yet, so nothing is checked by itself: ask the agent to call verify_done before it says it is done.",
      "Restart Antigravity, then check with /mcp. It asks before it calls an MCP tool.",
      ...(scope === "user" ? [] : ["The file holds a local path, so think before committing it."]),
      checkerNote(pinned),
    ],
  };
}

/** Apps setup knows. Not all of them have a stop hook. */
export type SetupApp = AppId | "antigravity";

export const PLANS: Record<SetupApp, (input: PlanInput) => Plan> = { claude: claudePlan, codex: codexPlan, gemini: geminiPlan, antigravity: antigravityPlan };
