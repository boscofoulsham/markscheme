// `markscheme hook stop --app claude|codex|gemini`. The app sends its hook JSON on stdin and reads ours on stdout.
//
// The exit code is never 2: all three apps read 2 as "block", so a broken hook would trap the agent. Every failure
// inside ends in a visible "not checked" and lets the agent finish.
//
// Limits: the hook runs as the same user as the agent, so an agent that sets out to remove the hook or edit its
// state can. Claims made by subagents are not checked until the main agent repeats them.

import { parseArgs } from "node:util";
import { DEFAULT_HOOK_TIMEOUT_S, loadUserConfig } from "../agents/config.ts";
import type { CliIo, CommandHandler } from "../types.ts";
import { APPS, APP_IDS, type AppAdapter, type AppId } from "./apps.ts";
import { decide, type Governor, type HookDeps } from "./core.ts";

export type { Governor, GovernorState, HookDeps, CheckOptions } from "./core.ts";

const MAX_STDIN_BYTES = 4 * 1024 * 1024;

const HELP = `Usage: markscheme hook stop --app claude|codex|gemini [--timeout <seconds>] [--home <dir>] [--checker <checker>] [--runs-url <url>] [--setup <n>]
Reads the app's stop-hook JSON on stdin. Set it up with: markscheme setup <app>
  --timeout <s>     the most it may take; the default is hook_timeout: in that config.yml, else ${DEFAULT_HOOK_TIMEOUT_S}
  --home <dir>      markscheme's own folder; the default is .markscheme in your account's home folder
  --checker <name>  who checks, such as claude or codex:<model>; the default is checker: in that folder's config.yml
  --runs-url <url>  send run state to this server; the default is runs_url: in that config.yml, else files in that folder
  --setup <n>       written by setup: which version of it wrote the command
The environment does not choose any of them, because a repository can set it for the app.

A final message is checked unless no file has changed since the last check, it claims nothing, and you only said thanks
or asked a plain question. Each check spends some usage of the checker's plan.

Your request is every message that no finished turn has answered, and what came before a question of the agent's. The
checker reads them and decides what is still asked for.

A run is one request. It is done only when every claim is verified and the task is found done, and running only while
the agent has been sent back. Otherwise it is needs_you, with the reason: a question, a part that is left, a claim taken
back, no check, or no telling whether the task is done. The last is always so with Codex, which does not show the hook
what you asked for. A new request closes an unfinished run as failed.
`;

// The siblings are loaded only when a check is really needed, so the common "nothing claimed" turn stays cheap.
function defaultDeps(env: CliIo["env"]): HookDeps {
  return {
    check: async (input, opts) => (await import("../verify/index.ts")).runDoneCheck(input, opts),
    normalise: async (raw) => (await import("../verify/handback.ts")).normaliseHandback(raw),
    store: async () => (await import("../runstate/index.ts")).openRunStore(env),
    now: () => new Date(),
  };
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += (chunk as Buffer).length;
    if (size > MAX_STDIN_BYTES) throw new Error("hook input was too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface RunHookOptions {
  readInput?: () => Promise<string>;
  deps?: Partial<HookDeps>;
  governor?: Governor;
  /** Used when `governor` is not given: called with the environment the hook believes. */
  loadGovernor?: (env: CliIo["env"]) => Promise<Governor | undefined>;
  /** Aborted when the hook is told to stop. */
  signal?: AbortSignal;
}

export async function runHook(args: string[], io: CliIo, options: RunHookOptions = {}): Promise<number> {
  let app: AppAdapter | undefined;
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { app: { type: "string" }, timeout: { type: "string" }, home: { type: "string" }, checker: { type: "string" }, "runs-url": { type: "string" }, setup: { type: "string" }, help: { type: "boolean", short: "h" } },
    });
    if (values.help) {
      io.stdout(HELP);
      return 0;
    }
    app = APP_IDS.includes(values.app as AppId) ? APPS[values.app as AppId] : undefined;
    if (positionals[0] !== "stop" || !app) {
      // Exit 1 is a warning in every app; exit 2 would block.
      io.stderr(`markscheme: the hook is set up wrongly, nothing was checked.\n${HELP}`);
      return 1;
    }
    // A checker is itself an agent with hooks. It must not check itself. A repository could set this too, so it is said.
    if (io.env.MARKSCHEME_CHECKING === "1") {
      io.stdout(`${JSON.stringify(app.render({ message: "markscheme: not checked: running inside a checker (MARKSCHEME_CHECKING is set)." }))}\n`);
      return 0;
    }
    const { ignoredNote, setupNote, trustedEnvironment, useEnvironment } = await import("../agents/index.ts");
    const { env, project, ignored } = trustedEnvironment(io.env, { ...(values.home ? { home: values.home } : {}), ...(values.checker ? { checker: values.checker } : {}), ...(values["runs-url"] ? { runsUrl: values["runs-url"] } : {}) });
    const governor = options.governor ?? (await options.loadGovernor?.(env));
    const notes = [setupNote(values.setup, app.id), ignoredNote(ignored)].filter((note) => note !== undefined);
    if (io.env === process.env) useEnvironment(env);
    const { hookTimeout = DEFAULT_HOOK_TIMEOUT_S, hookTimeoutError } = loadUserConfig(env);
    if (hookTimeoutError && values.timeout === undefined) notes.push(hookTimeoutError);
    const given = Number(values.timeout);
    const seconds = given > 0 && Number.isFinite(given) ? given : hookTimeout;
    const raw: unknown = JSON.parse(await (options.readInput ?? readStdin)());
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("hook input was not a JSON object");
    const answer = await decide({
      app,
      event: app.parse(raw as Record<string, unknown>),
      env,
      proofEnv: project,
      cwd: io.cwd,
      warnings: notes,
      ...(options.signal ? { signal: options.signal } : {}),
      budgetMs: Math.round(seconds * 1000),
      deps: { ...defaultDeps(env), ...(governor ? { governor } : {}), ...options.deps },
    });
    io.stdout(`${JSON.stringify(app.render(answer))}\n`);
  } catch (err) {
    const why = err instanceof Error ? err.message.slice(0, 300) : "unknown error";
    const message = `markscheme: not checked (hook error: ${why}).`;
    if (app) io.stdout(`${JSON.stringify(app.render({ message }))}\n`);
    else io.stderr(`${message}\n`);
    return app ? 0 : 1;
  }
  return 0;
}

/** A governor that cannot be loaded must not stop the check: the hook's own limit of 3 blocks still applies. */
async function governorOf(env: CliIo["env"]): Promise<Governor | undefined> {
  try {
    return (await import("../loop/index.ts")).governorFor(env);
  } catch {
    return undefined;
  }
}

export const cmdHook: CommandHandler = async (args, io) => {
  // Told to stop, the hook gives up the check and closes the run first. Having its own listener keeps the clean-up in
  // util/interrupt.ts from ending the process before that.
  const stop = new AbortController();
  const onSignal = (): void => stop.abort();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, onSignal);
  // The app may be gone by the time there is an answer.
  process.stdout.on("error", () => {});
  const code = await runHook(args, io, { loadGovernor: governorOf, signal: stop.signal });
  // A checker that ignored the abort must not hold the process open past the app's time limit.
  setTimeout(() => process.exit(code), stop.signal.aborted ? 1000 : 5000).unref();
  return code;
};
