// The project's own variables, as the checker and every proof get them: the same ones on the command line, in the hook
// and over MCP. Were they to differ, a true claim could be refuted for want of a variable, and the proof would agree.
//
// Left out: what changes how a shell, git or a runtime starts, settings of the checkers' own CLIs, and secrets. The
// person lets a secret through by naming it under pass_env in ~/.markscheme/config.yml. The names of what was withheld
// are returned, so that a claim which needed one is called unproven and not false (settle.ts).

import { createHash } from "node:crypto";
import { delimiter, isAbsolute, resolve } from "node:path";
import { loadUserConfig } from "../agents/config.ts";
import { allowsApiKeys, PAID_VARIABLES } from "../agents/env.ts";
import { isUnder } from "../agents/program.ts";
import { isHiddenFromAgent, isRunnerFileCommand } from "../secrets.ts";
import { changesStart, isSearchPath } from "../util/start-variables.ts";
import { outsideInstalls, toolVersions } from "./python.ts";
import { pathSpellings } from "./workspace.ts";

type Env = Record<string, string | undefined>;

export interface ProjectEnvironment {
  env: Env;
  /** Names of variables that are set and were not passed on, which a test could have needed. */
  withheld: string[];
  /** Worth telling whoever reads the result. */
  warnings: string[];
}

/** Settings of the checkers' CLIs. A repository could steer its own checker with them. */
const CHECKER_SETTING = /^(ANTHROPIC_|CLAUDE|CODEX_|OPENAI_|GEMINI_|AGY_|ANTIGRAVITY_|MAX_THINKING_TOKENS$)/;
/** Set by the apps themselves and by key agents: no test needs them, so nobody is told. */
const NOT_THE_PROJECTS = /^(CLAUDE|CODEX_|AGY_|GEMINI_CLI|MARKSCHEME_|SSH_AUTH_SOCK$|GPG_AGENT_INFO$)/;

/** The parts of a module search path that point into the repository. Others would load code from outside it. */
export function partsInside(value: string, repo: string): string | undefined {
  const spellings = pathSpellings(repo);
  const parts = value.split(delimiter).filter((part) => part !== "" && isUnder(spellings, isAbsolute(part) ? part : resolve(repo, part)));
  return parts.length > 0 ? parts.join(delimiter) : undefined;
}

/** `base` holds the project's variables; `settings` says where the person's config.yml is. */
export function projectEnvironment(base: Env, repo: string, settings: Env = base): ProjectEnvironment {
  const paid = allowsApiKeys(settings) ? [] : PAID_VARIABLES;
  const passed = (loadUserConfig(settings).passEnv ?? []).filter((name) => !paid.includes(name));
  const env: Env = {};
  const withheld: string[] = [];
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || isRunnerFileCommand(name)) continue;
    if (isSearchPath(name)) {
      const kept = partsInside(value, repo);
      if (kept !== undefined) env[name] = kept;
    } else if (changesStart(name)) continue;
    else if (passed.includes(name) || !(CHECKER_SETTING.test(name) || isHiddenFromAgent(name, value))) env[name] = value;
    else if (/^[A-Za-z_]\w{0,63}$/.test(name) && !NOT_THE_PROJECTS.test(name)) withheld.push(name);
  }
  const { folders, unsure } = outsideInstalls(base, repo);
  if (folders.length > 0) env.PYTHONPATH = [...(env.PYTHONPATH ? [env.PYTHONPATH] : []), ...folders].join(delimiter);
  const warnings = unsure.length === 0 ? [] : [`${unsure.join(", ")}: installed outside the repository in a way that may still load its code from the repository itself, so a proof may have run that instead of the copy, or written beside it: a virtual environment inside the repository is copied`];
  return { env, withheld: withheld.sort(), warnings };
}

const DATABASE = /^(postgres(ql)?|cockroachdb|mysql2?|mariadb|mssql|sqlserver|mongodb(\+srv)?|rediss?|amqps?)$/i;

/**
 * A value of the same shape as a secret, with nothing of it. The address of a database keeps its kind, port and name, and
 * every address gets a host that no network has, so that a proof cannot reach a real service with it.
 */
export function standIn(value: string): string {
  const url = /^([a-z][\w+.-]*):\/\/(?:[^/?#]*@)?[^/?#]*?(:\d+)?(\/[^?#@]*)?(?:[?#].*)?$/is.exec(value);
  if (url && DATABASE.test(url[1]!)) return `${url[1]}://dummy:dummy@dummy.invalid${url[2] ?? ""}${url[3] ?? ""}`;
  // The path of a web address can be the secret itself.
  const scheme = /^([a-z][\w+.-]*):\/\//i.exec(value)?.[1];
  return scheme ? `${scheme}://dummy.invalid/` : value.replace(/\p{L}/gu, "x").replace(/\d/g, "0");
}

/** What the checker's CLI is started with: the project's variables, and its own settings and sign-in from `own`. */
export function checkerEnvironment(own: Env, project: ProjectEnvironment): Env {
  return { ...Object.fromEntries(Object.entries(own).filter(([name]) => !changesStart(name))), ...project.env };
}

/** The names from `withheld` that appear in any of the texts. */
export function namesIn(withheld: readonly string[], ...texts: string[]): string[] {
  return withheld.filter((name) => texts.some((text) => new RegExp(`(?<!\\w)${name}(?!\\w)`).test(text)));
}

/** The variable of the project that a command takes away before it runs anything, or undefined. */
export function takesAway(command: string, env: Env): string | undefined {
  const names = [...command.matchAll(/(?:\benv\s+(?:-\S+\s+)*?(?:-u\s*|--unset[=\s])|\bunset\s+(?:-v\s+)?|(?:^|[\s;&|(])(?=[A-Za-z_]\w*=(?:''|"")?(?:\s|$)))([A-Za-z_]\w*)/g)].map((m) => m[1]!);
  const gone = names.find((name) => env[name]);
  return gone ?? (/\benv\s+(?:-i|--ignore-environment|-)\s/.test(command) ? "every variable" : undefined);
}

export const withheldNote = (names: readonly string[]): string => `not checked here: ${names.join(", ")} ${names.length === 1 ? "was" : "were"} withheld`;

/** Differ between two terminals, or between a terminal and an app, and say nothing about the project. */
const OF_THE_SESSION =
  /^(PATH|PWD|OLDPWD|SHLVL|_|SHELL|TERM.*|COLORTERM|COLUMNS|LINES|LS_COLORS|LESS.*|PAGER|MANPATH|INFOPATH|EDITOR|VISUAL|PS\d|PROMPT.*|HIST.*|MAIL|HOSTNAME|HOSTTYPE|LOGNAME|USERNAME|DISPLAY|WAYLAND_DISPLAY|WINDOWID|XAUTHORITY|DBUS_.*|XDG_.*|SSH_.*|GPG_.*|TMUX.*|STY|WINDOW|TMPDIR|TMP|TEMP|NO_COLOR|FORCE_COLOR|COLOR|LC_TERMINAL.*|ITERM.*|KITTY_.*|WT_.*|WEZTERM_.*|ALACRITTY_.*|GHOSTTY_.*|KONSOLE_.*|VTE_.*|GNOME_.*|DESKTOP_.*|VSCODE_.*|ELECTRON_.*|__.*|FNM_.*|NVM_.*|PYENV_.*|DIRENV_.*|VIRTUAL_ENV_PROMPT|CONDA_PROMPT_MODIFIER|INVOCATION_ID|JOURNAL_STREAM|MANAGERPID|SYSTEMD_.*|Apple_.*|LaunchInstanceID|SECURITYSESSIONID|INIT_CWD|NODE|npm_.*|(HTTPS?|ALL|NO)_PROXY|MARKSCHEME_.*|CLAUDE.*|AI_AGENT|COREPACK_.*|NIX_.*|NODE_EXTRA_CA_CERTS|SSL_CERT_.*|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|CODEX_CA_CERTIFICATE|GIT_.*|SUDO_.*)$/i;
const SESSION_ID = /(^|_)(SESSION|SESSION_?ID|PID|PPID|SOCK|SOCKET|TTY)$/i;

/** Changes when a variable that a test could read changes, or the version of node or python, and not from one terminal to the next. */
export function environmentKey({ env }: ProjectEnvironment, base: Env): string {
  const told = Object.entries(env).filter(([name]) => !OF_THE_SESSION.test(name) && !SESSION_ID.test(name)).sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256").update(JSON.stringify([told, toolVersions(base)])).digest("hex");
}
