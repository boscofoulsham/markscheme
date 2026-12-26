// What `markscheme setup` writes for each app: where the app keeps its hook and MCP settings, what to add, and what
// the person still has to do by hand. With src/hook/apps.ts, the only place outside src/agents/ that tells apps apart.

import { join } from "node:path";
import type { AppId } from "../hook/apps.ts";
import { DEFAULT_HOOK_TIMEOUT_S } from "../hook/index.ts";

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

export function hookCommand(app: AppId, launcher: Launcher, pinned: readonly string[] = []): string {
  const flags = pinned.map((part) => ` ${part.startsWith("--") ? part : quote(part, launcher.platform)}`).join("");
  return `${quote(launcher.node, launcher.platform)} ${quote(launcher.cli, launcher.platform)} hook stop --app ${app}${flags}`;
}

function isOurs(app: AppId, hook: unknown): boolean {
  if (!isObject(hook) || typeof hook.command !== "string") return false;
  return hook.command.includes(`hook stop --app ${app}`) && /markscheme|cli\.ts/.test(hook.command);
}

/** Replaces our entry under hooks.<event>, or adds it, leaving other people's hooks where they are. */
function addHook(root: Json, event: string, app: AppId, group: Json): void {
  const hooks = objectAt(root, "hooks");
  const list = hooks[event] ?? [];
  if (!Array.isArray(list)) throw new Error(`"hooks.${event}" is not a list`);
  const wanted = JSON.stringify(group);
  if (list.some((g) => JSON.stringify(g) === wanted)) return;
  const others = list.flatMap((g: unknown) => {
    if (!isObject(g) || !Array.isArray(g.hooks)) return [g];
    const kept = g.hooks.filter((h) => !isOurs(app, h));
    if (kept.length === g.hooks.length) return [g];
    return kept.length ? [{ ...g, hooks: kept }] : [];
  });
  hooks[event] = [...others, group];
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
      objectAt(root, "mcpServers").markscheme = server;
    }),
  };
}

const COMMON_NOTES = [
  "The checker is chosen from the CLIs you are signed in to. To fix it, write checker: in ~/.markscheme/config.yml, or run setup again with --checker. The hook and the MCP server ignore the MARKSCHEME_CHECKER variable, because a repository can set it.",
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
        command: launcher.node,
        args: [launcher.cli, "mcp", ...pinned],
      }),
    ],
    notes: [
      "Restart Claude Code, then check with /hooks and /mcp.",
      ...(user ? ["Close Claude Code first: it rewrites .claude.json while running."] : ["Claude Code asks you to approve a project's .mcp.json server. It holds a local path, so think before committing it."]),
      ...COMMON_NOTES,
    ],
  };
}

const TOML_NAME = /mcp_servers\s*\.\s*["']?markscheme\b/;

function codexPlan({ scope, home, repo, env, launcher, pinned }: PlanInput): Plan {
  const user = scope === "user";
  const dir = user ? env.CODEX_HOME || join(home, ".codex") : join(repo, ".codex");
  const group: Json = { hooks: [{ type: "command", command: hookCommand("codex", launcher, pinned), timeout: APP_TIMEOUT_S }] };
  const args = `args = [${[launcher.cli, "mcp", ...pinned].map((a) => JSON.stringify(a)).join(", ")}]`;
  const block = [
    "[mcp_servers.markscheme]",
    // A JSON string is also a valid TOML basic string.
    `command = ${JSON.stringify(launcher.node)}`,
    args,
    'env_vars = ["MARKSCHEME_RUNS_URL", "MARKSCHEME_RUNS_TOKEN"]',
    "tool_timeout_sec = 120",
  ].join("\n");
  return {
    changes: [
      hookChange(join(dir, "hooks.json"), "Stop", "codex", group),
      {
        path: join(dir, "config.toml"),
        snippet: block,
        // There is no TOML library here, so an existing entry is left exactly as it is and a new one is only appended.
        apply(current = "") {
          if (TOML_NAME.test(current)) {
            if (current.includes(args)) return current;
            throw new Error("it has a markscheme entry that starts the server another way; replace that entry with the snippet by hand");
          }
          if (/^\s*mcp_servers\s*=/m.test(current)) throw new Error("mcp_servers is written inline there; add the snippet by hand");
          return `${current}${current && !current.endsWith("\n") ? "\n" : ""}${current ? "\n" : ""}${block}\n`;
        },
      },
    ],
    notes: [
      "Codex will not run a new or changed hook until you trust it, and skips it without saying so. Start codex, type /hooks, and trust the markscheme Stop hook. Do this again if the command changes.",
      ...(user ? [] : ["Project settings load only after you have told Codex you trust this project."]),
      "An existing [mcp_servers.markscheme] entry is never changed: setup says so when it needs to be.",
      ...COMMON_NOTES,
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
      mcpChange(path, { command: launcher.node, args: [launcher.cli, "mcp", ...pinned], timeout: 120_000 }),
    ],
    notes: [
      "Restart Gemini CLI, then check with /hooks panel. Hooks are on by default; hooksConfig.enabled: false turns them off.",
      "In a folder Gemini does not trust it turns MCP servers off, user ones too: trust the folder (/permissions) before expecting the tools.",
      "Gemini asks before running a project hook it has not seen, and hides variables that look like secrets from hooks, so run-state posting to a remote store may not work from the hook.",
      "Set up one scope only, or each turn is checked twice.",
      ...COMMON_NOTES,
    ],
  };
}

/** agy's Stop hook does not carry the agent's last message, so only the MCP server is set up. */
function antigravityPlan({ scope, home, repo, launcher, pinned }: PlanInput): Plan {
  const path = scope === "user" ? join(home, ".gemini", "config", "mcp_config.json") : join(repo, ".agents", "mcp_config.json");
  return {
    changes: [mcpChange(path, { command: launcher.node, args: [launcher.cli, "mcp", ...pinned] })],
    notes: [
      "There is no stop hook for Antigravity yet, so nothing is checked by itself: ask the agent to call verify_done before it says it is done.",
      "Restart Antigravity, then check with /mcp. It asks before it calls an MCP tool.",
      ...(scope === "user" ? [] : ["The file holds a local path, so think before committing it."]),
      COMMON_NOTES[0]!,
    ],
  };
}

/** Apps setup knows. Not all of them have a stop hook. */
export type SetupApp = AppId | "antigravity";

export const PLANS: Record<SetupApp, (input: PlanInput) => Plan> = { claude: claudePlan, codex: codexPlan, gemini: geminiPlan, antigravity: antigravityPlan };
