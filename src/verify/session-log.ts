// The log of the commands the builder ran, as its app recorded them: how it is written, and what in it is evidence.
// The output of a command is, since a program printed it. Words the builder typed are not: `echo deployed` proves nothing.
//
// Limits: a script the builder wrote may print what it likes, and so may a test it wrote. What the log shows is that a
// command ran, how it ended and what it printed.

import { inertParts, typedText } from "./replay.ts";
import { segments } from "./shell.ts";

/** The variable that holds its path. */
export const SESSION_LOG = "MARKSCHEME_SESSION_LOG";
/** Its name, beside each copy of the repository and never in one. */
export const LOG_FILE = "markscheme-session.log";

export interface SessionCommand {
  command: string;
  /** Null or left out when the app did not record it. */
  exit?: number | null;
  output: string;
}

/** Every line starts with a mark that says what it is, so that no output can pass for a command. */
export function formatSessionLog(commands: readonly SessionCommand[]): string {
  return commands.map(({ command, exit, output }) => {
    const [first = "", ...more] = command.trim().split(/\r?\n/);
    const printed = output.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
    return [`$ ${first}`, ...more.map((line) => `> ${line}`), `[exit ${exit ?? "unknown"}]`, ...(printed === "" ? [] : printed.split("\n").map((line) => `| ${line}`)), ""].join("\n");
  }).join("\n");
}

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
const SPOKEN = /'[^']*\s[^']*'|"(?:\\.|[^"\\])*\s(?:\\.|[^"\\])*"/g;

/**
 * The log without the words the builder typed: commands that only print are gone, with what they printed, and so are
 * sentences in the quotes of a command and any line of output that was typed before. A proof has to hold on this too.
 */
export function withoutTyped(log: string): string {
  const typed = new Set<string>();
  const kept: string[] = [];
  for (const entry of log.split(/\n(?=\$ )/)) {
    const lines = entry.split("\n");
    const command = lines.filter((l) => /^[$>] /.test(l)).map((l) => l.slice(2)).join("\n");
    const all = segments(command);
    for (const text of typedText(command)) for (const line of text.split("\n")) if (squash(line) !== "") typed.add(squash(line));
    if (all.length > 0 && inertParts(all).every(Boolean)) continue;
    const quiet = (line: string): string => (/\bgrep\b/.test(line) ? line : line.replace(/\b(echo|printf)\b[^;|&\n]*/g, "$1").replace(SPOKEN, "''"));
    const body = command.includes("<<") ? [`$ ${quiet(command.split("\n")[0]!)}`] : lines.filter((l) => /^[$>] /.test(l)).map(quiet);
    kept.push([...body, ...lines.filter((l) => !/^[$>] /.test(l) && !(l.startsWith("| ") && typed.has(squash(l.slice(2)))))].join("\n"));
  }
  return kept.join("\n");
}
