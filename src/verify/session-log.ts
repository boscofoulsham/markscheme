// The log of the commands the builder ran, as its app recorded them: how it is written, and what in it is evidence.
// The output of a command is, since a program printed it. Words the builder typed are not: `echo deployed` proves nothing.
//
// Limits: a script the builder wrote may print what it likes, and so may a test it wrote. What the log shows is that a
// command ran, how it ended and what it printed.

import { inertParts, typedText } from "./replay.ts";
import { segments, type Segment } from "./shell.ts";

/** The variable that holds its path. */
export const SESSION_LOG = "MARKSCHEME_SESSION_LOG";
/** Its name, beside each copy of the repository and never in one. */
export const LOG_FILE = "markscheme-session.log";

export interface SessionCommand {
  command: string;
  /** Null or left out when the app did not record it. */
  exit?: number | null;
  output: string;
  /** The folder it ran in, and when it began and ended, where the app says so. Only record.ts asks. */
  cwd?: string;
  at?: number;
  ended?: number;
}

/** Stands between what was run before the request being checked and what was run since. */
export const REQUEST_MARK = "=== The request being checked starts here ===";

/** Every line starts with a mark that says what it is, so that no output can pass for a command. `before`: how many came before the request, where that is known. */
export function formatSessionLog(commands: readonly SessionCommand[], before?: number): string {
  if (commands.length === 0) return "";
  const entries = commands.map(({ command, exit, output }) => {
    const [first = "", ...more] = command.trim().split(/\r?\n/);
    const printed = output.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
    return [`$ ${first}`, ...more.map((line) => `> ${line}`), `[exit ${exit ?? "unknown"}]`, ...(printed === "" ? [] : printed.split("\n").map((line) => `| ${line}`)), ""].join("\n");
  });
  if (before !== undefined) entries.splice(before, 0, `${REQUEST_MARK}\n`);
  return entries.join("\n");
}

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
const SPOKEN = /'[^']*\s[^']*'|"(?:\\.|[^"\\])*\s(?:\\.|[^"\\])*"/g;

/** A command line without what it holds only to print or to describe: the words of echo, of `true "..."`, of a comment and of a commit. */
function withoutPrinted(line: string, all: readonly Segment[], typed: readonly string[]): string {
  const idle = all.filter((s) => /^(?:true|false|:)\s/.test(s.text)).map((s) => s.text);
  const said = all.filter((s) => /^git\s+(?:commit|tag|merge|stash|notes)\b/.test(s.text)).flatMap((s) => s.text.match(SPOKEN) ?? []);
  return [...idle, ...said, ...typed].filter((text) => /\S\s+\S/.test(text)).reduce((rest, text) => rest.replaceAll(text, ""), line)
    .replace(/\b(echo|printf)\b[^;|&\n]*/g, "$1").replace(/(^|\s)#\s[^'"]*$/, "");
}

/**
 * The log without the words the builder typed: commands that only print are gone, with what they printed, and so is any
 * line of output that was typed before. A command that ran to its end keeps its own words, which show what was sent. One
 * with no recorded end may never have run, so it loses the sentences in its quotes. A proof has to hold on this too.
 */
export function withoutTyped(log: string): string {
  const typed = new Set<string>();
  const kept: string[] = [];
  for (const entry of log.split(/\n(?=\$ |=== )/)) {
    const lines = entry.split("\n");
    const command = lines.filter((l) => /^[$>] /.test(l)).map((l) => l.slice(2)).join("\n");
    const all = segments(command);
    for (const text of typedText(command)) for (const line of text.split("\n")) if (squash(line) !== "") typed.add(squash(line));
    if (all.length > 0 && inertParts(all).every(Boolean)) continue;
    const ended = lines.some((l) => /^\[exit \d+\]$/.test(l));
    const quiet = (line: string): string => {
      const rest = withoutPrinted(line, all, typedText(command));
      return ended || /\bgrep\b/.test(line) ? rest : rest.replace(SPOKEN, "''");
    };
    const body = command.includes("<<") ? [`$ ${quiet(command.split("\n")[0]!)}`] : lines.filter((l) => /^[$>] /.test(l)).map(quiet);
    kept.push([...body, ...lines.filter((l) => !/^[$>] /.test(l) && !(l.startsWith("| ") && typed.has(squash(l.slice(2)))))].join("\n"));
  }
  return kept.join("\n");
}
