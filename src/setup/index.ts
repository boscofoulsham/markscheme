// `markscheme setup <claude|codex|gemini|antigravity> [--write] [--scope user|project] [--home] [--checker] [--runs-url]`: prints the hook and MCP settings for an
// app, or merges them in. Nothing is written without --write, and a file is backed up before it is changed.

import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseCheckerSpec } from "../agents/index.ts";
import { VERDICT_VARIABLES } from "../agents/trusted.ts";
import { UsageError } from "../errors.ts";
import { homeOf } from "../hook/state.ts";
import { parseRunsUrl } from "../runstate/remote.ts";
import type { CommandHandler } from "../types.ts";
import { findRepository } from "../util/git.ts";
import { earlierFlags, PLANS, type Change, type Launcher, type SetupApp } from "./apps.ts";
import { findWall, missingNote, type FoundWall } from "../verify/wall.ts";

const HELP = `Usage: markscheme setup <claude|codex|gemini|antigravity> [--write] [--scope user|project] [--home <dir>] [--checker <spec>]
                        [--runs-url <url>]

Prints the settings that add the markscheme stop hook and MCP server to an app. Antigravity gets the MCP server only.
  --write           merge them into the app's files (each changed file is backed up first)
  --scope project   this repository only; the default is your user settings
  --home <dir>      where markscheme keeps its settings and runs; default ~/.markscheme
  --checker <spec>  who checks, for example codex or claude:claude-haiku-5-5
  --runs-url <url>  send run state to this server; its token stays in MARKSCHEME_RUNS_TOKEN

These three are written into the commands, because the hook and the MCP server do not trust variables: a
repository can set them. The commands also clear NODE_OPTIONS and others that would act before markscheme does.
Left out, MARKSCHEME_HOME, MARKSCHEME_CHECKER and MARKSCHEME_RUNS_URL are used if you have them set now, and
otherwise what an earlier setup wrote is kept.
Run setup again when the hook asks for it. Your own env and timeout in the entries are kept.
`;

export function defaultLauncher(): Launcher {
  return { node: process.execPath, cli: fileURLToPath(new URL("../cli.ts", import.meta.url)), platform: process.platform };
}

function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Applies one file's changes and returns a line saying what happened. */
function write(path: string, changes: Change[], now: Date): string {
  const current = readIfPresent(path);
  const next = changes.reduce<string | undefined>((text, change) => change.apply(text), current) as string;
  if (next === current) return `${path}: already set up, left as it is`;
  // A dotfile manager may have made this a link; write through it rather than replacing it.
  const target = current === undefined ? path : realpathSync(path);
  mkdirSync(dirname(target), { recursive: true });
  const mode = current === undefined ? 0o600 : statSync(target).mode & 0o777;
  let backup = "";
  if (current !== undefined) {
    backup = `${target}.markscheme-backup-${now.toISOString().replace(/[:.]/g, "-")}`;
    copyFileSync(target, backup);
  }
  const temp = `${target}.markscheme-tmp-${process.pid}`;
  writeFileSync(temp, next, { mode, flag: "wx" });
  chmodSync(temp, mode);
  renameSync(temp, target);
  return backup ? `${path}: updated (backup ${backup})` : `${path}: created`;
}

function pinnedFlags(values: { home?: string; checker?: string; "runs-url"?: string }, io: Parameters<CommandHandler>[1], earlier: Record<string, string>): string[] {
  const home = values.home?.trim() || io.env.MARKSCHEME_HOME?.trim() || earlier["--home"];
  const checker = values.checker?.trim() || io.env.MARKSCHEME_CHECKER?.trim() || earlier["--checker"];
  // A typing error is better found now than in a hook that then checks nothing.
  if (checker && checker !== "auto" && checker !== "none" && parseCheckerSpec(checker).id === "fake") {
    throw new UsageError("the fake checker is for tests: the hook and the MCP server refuse it");
  }
  const runsUrl = values["runs-url"]?.trim() || io.env.MARKSCHEME_RUNS_URL?.trim() || earlier["--runs-url"];
  const usable = runsUrl ? parseRunsUrl(runsUrl) : undefined;
  if (typeof usable === "string") throw new UsageError(usable);
  return [...(home ? ["--home", resolve(io.cwd, home)] : []), ...(checker ? ["--checker", checker] : []), ...(runsUrl ? ["--runs-url", runsUrl] : [])];
}

export function runSetup(args: string[], io: Parameters<CommandHandler>[1], launcher: Launcher = defaultLauncher(), wall?: FoundWall): number {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { write: { type: "boolean" }, scope: { type: "string" }, home: { type: "string" }, checker: { type: "string" }, "runs-url": { type: "string" }, help: { type: "boolean", short: "h" } },
    });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout(HELP);
    return 0;
  }
  const app = positionals[0] as SetupApp;
  if (positionals.length !== 1 || !Object.hasOwn(PLANS, app)) throw new UsageError(`setup needs one app: ${Object.keys(PLANS).join(", ")}`);
  const scope = values.scope ?? "user";
  if (scope !== "user" && scope !== "project") throw new UsageError("--scope must be user or project");

  const planWith = (pinned: string[]): ReturnType<(typeof PLANS)[SetupApp]> => PLANS[app]({ scope, home: homeOf(io.env), repo: findRepository(io.cwd) ?? resolve(io.cwd), env: io.env, launcher, pinned });
  // What an earlier setup wrote stays unless something else is given now.
  const now = [...new Set(planWith([]).changes.map((c) => c.path))].map((path) => readIfPresent(path) ?? "");
  const plan = planWith(pinnedFlags(values, io, earlierFlags(app, now)));
  const files = new Map<string, Change[]>();
  for (const change of plan.changes) files.set(change.path, [...(files.get(change.path) ?? []), change]);

  let failed = 0;
  for (const [path, changes] of files) {
    if (!values.write) {
      for (const change of changes) io.stdout(`Add to ${path}:\n${change.snippet}\n\n`);
      continue;
    }
    try {
      io.stdout(`${write(path, changes, new Date())}\n`);
    } catch (err) {
      failed += 1;
      io.stderr(`${path}: not changed, ${(err as Error).message}\n${changes.map((c) => c.snippet).join("\n")}\n`);
    }
  }
  if (!values.write) io.stdout("Nothing was written. Run again with --write to merge these in.\n\n");
  const unseen = VERDICT_VARIABLES.filter((name) => name !== "MARKSCHEME_HOME" && name !== "MARKSCHEME_CHECKER" && io.env[name]?.trim());
  if (unseen.length) io.stdout(`- You have ${unseen.join(", ")} set. The hook and the MCP server ignore that: use allow_api_keys, programs or generic in config.yml instead.\n`);
  for (const note of plan.notes) io.stdout(`- ${note}\n`);
  const missing = wall && missingNote(wall);
  if (missing) io.stdout(`- On this system ${missing}. The guide says how to change that.\n`);
  return failed ? 1 : 0;
}

export const cmdSetup: CommandHandler = async (args, io) => runSetup(args, io, undefined, await findWall(io.env));
