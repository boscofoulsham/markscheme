// "markscheme mcp": the done check as an MCP server on stdio. Stdout carries protocol messages and nothing
// else, so anything another module prints is sent to stderr while the server runs.

import { parseArgs } from "node:util";
import type { Readable } from "node:stream";
import { UsageError } from "../errors.ts";
import type { CliIo, CommandHandler } from "../types.ts";
import { ignoredNote, setupNote, trustedEnvironment, useEnvironment } from "../agents/trusted.ts";
import { loopTools } from "../loop/index.ts";
import { HARNESS_VERSION } from "../version.ts";
import { serve } from "./server.ts";
import { registeredTools, ToolTable } from "./tools.ts";
import { createVerifyTools, type VerifyDeps, type VerifyToolOptions } from "./verify-tools.ts";

export { registerTool, ToolTable } from "./tools.ts";
export type { McpTool, ToolContext, ToolOutput } from "./tools.ts";
export { serve } from "./server.ts";
export { createVerifyTools } from "./verify-tools.ts";

const HELP = `Usage: markscheme mcp [--repo <dir>] [--checker <spec>] [--model <m>] [--effort <e>] [--timeout <seconds>]
                      [--home <dir>] [--runs-url <url>] [--setup <n>]

A Model Context Protocol server on stdin and stdout with the tools verify_done, verify_result, verify_brief and
verify_submit. An MCP client starts it; it is not meant to be typed at. The options are for the person who sets
up the client: the agent calling the tools cannot choose its own checker. "markscheme setup" writes them.

The app that starts the server can pass on variables that a repository set, so only those that a sign-in, a proxy or
the locale needs are kept. Settings come from config.yml in --home, which is ~/.markscheme of your account unless you say otherwise.
`;

export async function loadVerifyDeps(): Promise<VerifyDeps> {
  const [handback, verify, brief, settle, runstate, agents] = await Promise.all([
    import("../verify/handback.ts"),
    import("../verify/index.ts"),
    import("../verify/brief.ts"),
    import("../verify/settle.ts"),
    import("../runstate/index.ts"),
    import("../agents/index.ts"),
  ]);
  return {
    normaliseHandback: handback.normaliseHandback,
    runDoneCheck: verify.runDoneCheck,
    repoFingerprint: verify.repoFingerprint,
    buildBrief: brief.buildBrief,
    settleFindings: settle.settleFindings,
    openRunStore: runstate.openRunStore,
    postVerdict: runstate.postVerdict,
    finalStatus: runstate.finalStatus,
    runsUrl: runstate.runsUrl,
    labOf: agents.labOf,
    detectHostLab: agents.detectHostLab,
  };
}

export function toolTable(deps: VerifyDeps, options: VerifyToolOptions = {}): ToolTable {
  const table = new ToolTable();
  for (const tool of [...createVerifyTools(deps, options), ...loopTools, ...registeredTools()]) table.register(tool);
  return table;
}

/** Runs the server until the client closes the input or the process is told to stop. */
export async function runServer(io: CliIo, table: ToolTable, input: Readable = process.stdin): Promise<void> {
  const stop = new AbortController();
  const onSignal = (): void => stop.abort();
  const realWrite = process.stdout.write;
  const realError = process.stderr.write;
  let speaking = false;
  // console.log and friends write through this, so one stray print in any module cannot break the protocol.
  process.stdout.write = function (this: NodeJS.WriteStream, ...args: Parameters<typeof realWrite>): boolean {
    return (speaking ? realWrite : realError).apply(speaking ? process.stdout : process.stderr, args);
  } as typeof realWrite;
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await serve({
      input,
      send: (line) => {
        speaking = true;
        try {
          io.stdout(line);
        } finally {
          speaking = false;
        }
      },
      log: io.stderr,
      tools: table,
      env: io.env,
      cwd: io.cwd,
      version: HARNESS_VERSION,
      signal: stop.signal,
    });
  } finally {
    process.stdout.write = realWrite;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

export const cmdMcp: CommandHandler = async (args, io) => {
  const { values } = parseArgs({
    args,
    options: {
      repo: { type: "string" },
      checker: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      timeout: { type: "string" },
      home: { type: "string" },
      "runs-url": { type: "string" },
      setup: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    io.stdout(HELP);
    return 0;
  }
  const seconds = values.timeout === undefined ? undefined : Number(values.timeout);
  if (seconds !== undefined && !(seconds > 0 && seconds <= 86_400)) throw new UsageError("--timeout must be a number of seconds");
  const { env, project, ignored } = trustedEnvironment(io.env, { ...(values.home ? { home: values.home } : {}), ...(values.checker ? { checker: values.checker } : {}), ...(values["runs-url"] ? { runsUrl: values["runs-url"] } : {}) });
  if (io.env === process.env) useEnvironment(env);
  const notes = [setupNote(values.setup), ignoredNote(ignored)].filter((note) => note !== undefined);
  for (const note of notes) io.stderr(`markscheme mcp: ${note}\n`);
  const options: VerifyToolOptions = {
    refuseFake: true,
    proofEnv: project,
    ...(notes.length ? { warnings: notes } : {}),
    ...(values.repo ? { repo: values.repo } : {}),
    ...(values.checker ? { checker: values.checker } : {}),
    ...(values.model ? { model: values.model } : {}),
    ...(values.effort ? { effort: values.effort } : {}),
    ...(seconds ? { timeoutMs: seconds * 1000 } : {}),
  };
  await runServer({ ...io, env }, toolTable(await loadVerifyDeps(), options));
  return 0;
};
