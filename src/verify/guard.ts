// Stands in front of the checker's shell. A command that would act on the outside is not run, and the rest get no way to
// the web but the ones that ignore proxy settings. `shellGuard` writes the program that a CLI is told to start its
// commands with (Claude Code's CLAUDE_CODE_SHELL_PREFIX); the rest of this file is what that program asks.
//
// Limits: those of outside.ts. The checker's own words cannot switch it off, but a checker that set out to could.

import { chmodSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { actsOutside } from "./outside.ts";

/** Nothing listens there, and the port names itself in the error. */
export const DEAD_PROXY = "http://127.0.0.1:9";
const PROXIES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "FTP_PROXY"];

/** Variables that send web requests nowhere, this machine excepted. */
export function noWeb(): Record<string, string> {
  const here = ["localhost", "127.0.0.1", "::1", "0.0.0.0", hostname()].join(",");
  return Object.fromEntries([...PROXIES.map((name) => [name, DEAD_PROXY]), ["NO_PROXY", here]].flatMap(([name, value]) => [[name!, value!], [name!.toLowerCase(), value!]]));
}

export const whyRefused = (why: string): string => `this would act on the outside (${why}), and a check may not push, publish, deploy or send`;

const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** Writes the program to `path`. It takes one argument, the command line. */
export function shellGuard(path: string, bash: string): string {
  const exports = Object.entries(noWeb()).map(([name, value]) => `export ${name}=${quoted(value)}`).join("\n");
  writeFileSync(path, `#!${bash}\nwhy=$(${quoted(process.execPath)} ${quoted(fileURLToPath(import.meta.url))} "$1" 2>/dev/null)\nif [ $? -eq 3 ]; then printf '%s\\n' "$why" >&2; exit 126; fi\n${exports}\nexec ${quoted(bash)} -c "$1"\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

/** The command itself: Claude Code wraps it as `... && eval '<command>' < /dev/null && pwd ...`. */
const inner = (line: string): string => {
  const at = line.lastIndexOf("&& eval ");
  return at < 0 ? line : line.slice(at + 3);
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const why = actsOutside(inner(process.argv[2] ?? ""), process.cwd(), { env: process.env, also: [tmpdir()] });
  if (why !== undefined) {
    process.stdout.write(`markscheme did not run it: ${whyRefused(why)}. Read the script instead${process.env.MARKSCHEME_SESSION_LOG ? ", or the log at $MARKSCHEME_SESSION_LOG" : ""}.\n`);
    process.exitCode = 3;
  }
}
