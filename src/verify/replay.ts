// Runs a checker's proof command again and decides whether it shows what the checker said it shows. No model is
// involved: a proof counts only when markscheme sees the same exit code and the same words itself.
//
// Limits: the rules that reject empty proofs (true, echo of the answer, a forced exit code) catch a checker that is
// careless, not one that is set on cheating: a command can hide what it prints in many ways. The rules for "the copy
// lacks a tool" go by the wording of common error messages. A proof command runs as the user, in a copy of the
// repository, with secret-looking variables removed: it is not sandboxed. A helper that starts its own session
// (setsid) is stopped when the command runs out of time, but not when the command ends first. bash is needed.
//
// The repository keeps its own folders on PATH, first, as an honest proof needs its vitest or its virtual environment's
// python. Those can lie, but so can the tests they run: that is the repository under check. It may not supply the
// neutral programs, which a proof uses to look at it from outside: see NEUTRAL.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve as resolvePath } from "node:path";
import { currentRepositories, findBinary, isExecutableFile, isUnder } from "../agents/program.ts";
import { onInterrupt } from "../util/interrupt.ts";
import { STOP_GRACE_MS, stopProcessGroup } from "../util/process-group.ts";
import { killTree, stopTree } from "../util/process-tree.ts";
import { changesStart, isSearchPath } from "../util/start-variables.ts";
import { partsInside } from "./environment.ts";
import type { Proof, ReplayedProof } from "./types.ts";

type Env = Record<string, string | undefined>;

// ---------------------------------------------------------------------------
// Proofs that prove nothing
// ---------------------------------------------------------------------------

interface Segment {
  text: string;
  /** The operator before this segment: "" for the first. */
  op: "" | "&&" | "||" | ";" | "|" | "&";
  heredoc: string;
}

/** Splits a command line at the operators outside quotes and $( ), with heredoc bodies set aside. */
function segments(command: string): Segment[] {
  const bodies: string[] = [];
  const kept: string[] = [];
  const lines = command.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    kept.push(line);
    for (const match of line.matchAll(/(?<!<)<<(?!<)-?\s*(['"]?)\\?([A-Za-z_]\w*)\1/g)) {
      const body: string[] = [];
      while (++i < lines.length && (lines[i] as string).trim() !== match[2]) body.push(lines[i] as string);
      bodies.push(body.join("\n"));
    }
  }
  const text = kept.join("\n");
  const out: Segment[] = [];
  let current = "";
  let op: Segment["op"] = "";
  let quote = "";
  let depth = 0;
  const push = (next: Segment["op"]): void => {
    const trimmed = current.trim();
    if (trimmed !== "") out.push({ text: trimmed, op, heredoc: /(?<!<)<<(?!<)/.test(trimmed) ? (bodies.shift() ?? "") : "" });
    if (trimmed !== "" || next !== ";") op = next;
    current = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    const next = text[i + 1] ?? "";
    if (c === "\\" && quote !== "'") {
      if (next !== "\n") current += c + next;
      i++;
    } else if (quote !== "") {
      if (c === quote) quote = "";
      else if (quote === '"' && c === "$" && next === "(") depth++;
      else if (quote === '"' && c === ")" && depth > 0) depth--;
      current += c;
    } else if (c === "'" || c === '"' || c === "`") {
      quote = c;
      current += c;
    } else if (c === "(") {
      depth++;
      current += c;
    } else if (c === ")") {
      if (depth > 0) depth--;
      current += c;
    } else if (depth > 0) current += c;
    else if (c === "#" && /(^|\s)$/.test(current)) {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (c === "&" && next === "&") { push("&&"); i++; }
    else if (c === "|" && next === "|") { push("||"); i++; }
    else if (c === "|" && !current.endsWith(">")) { push("|"); if (next === "&") i++; }
    else if (c === "&" && next !== ">" && !/[<>]$/.test(current)) push("&");
    else if (c === ";" || c === "\n") push(";");
    else current += c;
  }
  push(";");
  return out;
}

interface Parsed {
  name: string;
  args: string[];
  /** Run only if something before it succeeded or failed, or inside an if or a loop. */
  conditional: boolean;
  redirected: boolean;
  /** Its output is thrown away. */
  silent: boolean;
}

function words(text: string): Array<{ value: string; quoted: boolean }> {
  const out: Array<{ value: string; quoted: boolean }> = [];
  for (const match of text.matchAll(/(?:'[^']*'?|"(?:\\.|[^"\\])*"?|\$\((?:[^()]|\([^()]*\))*\)|\\.|[^\s'"])+/g)) {
    const raw = match[0];
    out.push({ value: raw.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_m, single: string | undefined, double: string | undefined) => single ?? (double ?? "").replace(/\\(["\\$`])/g, "$1")), quoted: /^['"]/.test(raw) });
  }
  return out;
}

function parse(segment: Segment): Parsed {
  let conditional = segment.op === "&&" || segment.op === "||";
  const list = words(segment.text.replace(/^[({\s]+/, ""));
  while (list.length > 0 && !list[0]?.quoted) {
    const word = (list[0] as { value: string }).value;
    if (/^(then|else|elif|do|if|while|until)$/.test(word)) conditional = true;
    else if (!/^(!|\{|time|[A-Za-z_]\w*=.*)$/.test(word)) break;
    list.shift();
  }
  const args: string[] = [];
  let redirected = false;
  let silent = false;
  for (let i = 1; i < list.length; i++) {
    const { value, quoted } = list[i] as { value: string; quoted: boolean };
    const redirect = quoted ? null : /^(\d*|&)(>>?|<<-?|<<<|<)(&?)(.*)$/.exec(value);
    if (!redirect) args.push(value);
    else {
      if (redirect[2]?.startsWith(">") && redirect[1] !== "2" && redirect[3] !== "&") {
        if ((redirect[4] || list[i + 1]?.value) === "/dev/null") silent = true;
        else redirected = true;
      }
      if (redirect[4] === "") i++;
    }
  }
  return { name: (list[0]?.value ?? "").replace(/^.*\//, ""), args, conditional, redirected, silent };
}

const DOES_NOTHING = new Set(["", "true", "false", ":", "echo", "printf", "exit", "sleep", "cd", "pwd", "export", "set", "unset", "wait", "date", "whoami", "hostname", "uname", "id", "uptime", "fi", "done", "esac", "}", ")"]);
const FILTERS = new Set(["grep", "egrep", "fgrep", "head", "tail", "sed", "awk", "tr", "sort", "uniq", "wc", "cut", "rev", "tee", "cat"]);
const LITERAL_PRINT = /^\s*(?:(?:print|console\.log|console\.error|puts)\s*\(?\s*(?:(['"])(?:(?!\1).)*\1|\d+)\s*\)?)?\s*$/;

/** The text an interpreter call prints, when all its code does is print literals. */
function literalScript(p: Parsed, heredoc: string): string | undefined {
  if (!/^(python\d?(\.\d+)?|node|ruby|perl)$/.test(p.name)) return undefined;
  const at = p.args.findIndex((a) => a === "-c" || a === "-e" || a === "--eval");
  const code = at >= 0 ? (p.args[at + 1] ?? "") : p.args.every((a) => a === "-") ? heredoc : "";
  const lines = code.split(/[;\n]/);
  return code.trim() !== "" && lines.every((l) => LITERAL_PRINT.test(l)) ? code : undefined;
}

interface Script {
  text: string;
  /** Options given to the shell itself: stop at the first failure, and count a failure inside a pipe. */
  strict: boolean;
  pipefail: boolean;
}

/** What `sh -c '...'` runs. */
function shellScript(p: Parsed): Script | undefined {
  if (!/^(?:ba|da|z|k)?sh$/.test(p.name)) return undefined;
  const at = p.args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
  if (at < 0) return undefined;
  const options = p.args.slice(0, at + 1);
  return { text: p.args[at + 1] ?? "", strict: options.some((a) => /^-[a-z]*e/.test(a)), pipefail: options.includes("pipefail") };
}

function doesNothing(segment: Segment): boolean {
  const p = parse(segment);
  const script = shellScript(p);
  if (script) return segments(script.text).every(doesNothing);
  const inner = [...segment.text.matchAll(/\$\(((?:[^()]|\([^()]*\))*)\)|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? "");
  if (inner.some((code) => !segments(code).every(doesNothing))) return false;
  if (DOES_NOTHING.has(p.name)) return true;
  if (p.name === "test" || p.name === "[") return !p.args.some((a) => /^-([bcdefghkprstuwxLOGSN]|nt|ot|ef)$/.test(a)) && !/\$/.test(segment.text);
  if (p.name === "cat") return p.args.every((a) => a.startsWith("-"));
  return literalScript(p, segment.heredoc) !== undefined;
}

/** A filter that reads only what is piped into it. */
function isPureFilter(segment: Segment): boolean {
  const p = parse(segment);
  if (segment.op !== "|" || !FILTERS.has(p.name)) return false;
  if (p.name === "tr" || p.name === "tee") return true;
  const operands = p.args.filter((a) => !a.startsWith("-") && !/^\+?\d+$/.test(a));
  return operands.length <= (/grep|sed|awk/.test(p.name) ? 1 : 0);
}

/** True when an earlier step that depends on the repository could have ended the script before this one. */
function guarded(before: readonly Segment[], inert: readonly boolean[]): boolean {
  let strict = false;
  let worked = false;
  for (const [i, segment] of before.entries()) {
    const p = parse(segment);
    if (p.name === "set" && p.args.some((a) => /^-[a-z]*e/.test(a) || a === "errexit")) strict = true;
    else if (!inert[i]) worked = true;
    if (worked && (strict || (p.conditional && /\bexit\s+[1-9]/.test(segment.text)))) return true;
  }
  return false;
}

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

const inertParts = (all: readonly Segment[]): boolean[] => {
  const inert: boolean[] = [];
  all.forEach((segment, i) => inert.push(doesNothing(segment) || (inert[i - 1] === true && isPureFilter(segment))));
  return inert;
};

/** True when the command itself prints the quoted words, whatever the repository holds. */
function typesQuote(command: string, quote: string): boolean {
  const all = segments(command);
  const inert = inertParts(all);
  return all.some((segment, i) => {
    const p = parse(segment);
    if (p.conditional || p.redirected || p.silent || guarded(all.slice(0, i), inert)) return false;
    let after = i + 1;
    while (all[after]?.op === "|" && isPureFilter(all[after] as Segment)) after++;
    if (all[after]?.op === "|") return false;
    const script = shellScript(p);
    if (script) return typesQuote(script.strict ? `set -e; ${script.text}` : script.text, quote);
    const printed = p.name === "echo" || p.name === "printf" ? p.args.join(" ").replace(/\\[nt]/g, " ") : p.name === "cat" && doesNothing(segment) ? segment.heredoc : (literalScript(p, segment.heredoc) ?? "");
    return squash(printed).includes(quote);
  });
}

/** Commands that succeed whatever state the work is in. */
function onlyLooks(p: Parsed): boolean {
  if (p.name === "ls") return p.args.every((a) => a.startsWith("-") || a === "." || a === "./");
  if (p.name !== "git") return DOES_NOTHING.has(p.name) && /^(?:pwd|date|whoami|hostname|uname|id|uptime|wait)$/.test(p.name);
  return p.args[0] === "status" || (p.args[0] === "diff" && !p.args.some((a) => /^--(?:exit-code|quiet|check)$/.test(a)));
}

/** A run whose exit code is the whole point of it. */
const TEST_RUN =
  /^(?:[A-Za-z_]\w*=\S*\s+)*(?:(?:npx|pnpm exec|yarn|poetry run|uv run|bundle exec|python[\d.]* -m)\s+)*(?:(?:npm|pnpm|yarn|bun|deno|go|cargo|make|dotnet|mvn|gradle|\.\/gradlew)\s+(?:run\s+)?(?:test|lint|check|typecheck|vet|clippy)\b|node\s+--test\b|(?:pytest|unittest|vitest|jest|mocha|tox|rspec|phpunit|tsc|eslint|ruff|mypy)\b)/;

/** Why the exit code, the only thing a proof with nothing quoted has, says nothing. */
function exitCodeDecidesNothing(command: string, shell: Pick<Script, "strict" | "pipefail">): string | undefined {
  const all = segments(command);
  const last = all[all.length - 1];
  if (!last) return undefined;
  const p = parse(last);
  const inner = shellScript(p);
  const why = inner && exitCodeDecidesNothing(inner.text, inner);
  if (why) return why;

  const inert = inertParts(all);
  const stopsOnError = shell.strict || all.some((s) => /^set\s+-\w*e/.test(s.text));
  const separate = last.op === ";" || last.op === "&";
  const alwaysSucceeds = p.name === "true" || p.name === ":" || p.name === "echo" || p.name === "printf" || (p.name === "exit" && p.args[0] === "0") || (p.name === "cat" && doesNothing(last));
  if (alwaysSucceeds && (last.op === "||" || (separate && !stopsOnError && all.length > 1))) return "the exit code is forced to succeed and nothing is quoted, so it decides nothing";
  if (onlyLooks(p) && (last.op === "||" || ((separate || last.op === "") && !(stopsOnError && inert.slice(0, -1).includes(false))))) {
    return "the exit code is that of a command that always succeeds and nothing is quoted, so it decides nothing";
  }
  if (last.op === "|" && /^(head|tail|cat|wc|sort|uniq|tee|tr|cut|sed)$/.test(p.name) && !shell.pipefail && !/pipefail/.test(command)) {
    return "the exit code is that of the last command in the pipe and nothing is quoted, so it decides nothing";
  }
  const lost = !stopsOnError && all.some((segment, i) => {
    const rest = all.slice(i + 1);
    // Its result may still be used: written to a file, read from $?, or turned into an exit.
    return TEST_RUN.test(segment.text) && !parse(segment).redirected && rest.some((s) => s.op === ";" || s.op === "&")
      && !rest.some((s) => /\$\?|\bexit\s+[1-9]/.test(s.text) || parse(s).redirected || parse(s).name === "tee");
  });
  if (lost) return "the exit code is that of the last command, so the test run before it decides nothing, and nothing is quoted";
  return undefined;
}

/** Why a proof proves nothing, or undefined when it may prove something. */
export function fakeProofReason(proof: Proof): string | undefined {
  const all = segments(proof.command);
  if (all.length === 0) return "the command is empty";
  if (inertParts(all).every(Boolean)) return "the command only prints text or does nothing: it runs nothing that depends on the repository";
  const quote = squash(proof.output_contains);
  if (quote === "") return exitCodeDecidesNothing(proof.command, { strict: false, pipefail: false });
  return typesQuote(proof.command, quote) ? "the quoted text is typed into the command itself, so seeing it proves nothing" : undefined;
}

// ---------------------------------------------------------------------------
// Matching output
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;
const normalise = (text: string): string => squash(text.replace(ANSI, ""));

/** Values that differ between runs of the same command. Only used when the exact words are not found. */
function maskTimings(text: string): string {
  return text
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<time>")
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>")
    .replace(/(\b(?:in|took|after|real|duration(?:_ms)?|time|elapsed)\s*[:=]?\s+)\d+(?:\.\d+)?\s?(?:ms|µs|us|ns|s|secs?|seconds?|m|min)?\b/gi, "$1<t>")
    .replace(/\(\s*\d+(?:\.\d+)?\s?(?:ms|s)\s*\)/g, "(<t>)")
    .replace(/\b\d+\.\d+\s?(?:ms|µs|s|secs?|seconds?)\b/g, "<t>")
    .replace(/\b0x[0-9a-f]{4,}\b/gi, "<address>");
}

/** A quoted number must not be found inside a longer one: "3 passed" is not in "13 passed". */
function found(output: string, quote: string): boolean {
  for (let at = output.indexOf(quote); at >= 0; at = output.indexOf(quote, at + 1)) {
    const before = output.slice(Math.max(0, at - 2), at);
    const after = output.slice(at + quote.length, at + quote.length + 2);
    if (/^\d/.test(quote) && /(\d|\d\.)$/.test(before)) continue;
    if (/\d$/.test(quote) && /^(\d|\.\d)/.test(after)) continue;
    return true;
  }
  return false;
}

/** True when the quoted words are in the output, allowing for spacing, colour codes and measured times. */
export function outputContains(output: string, quote: string): boolean {
  const want = normalise(quote);
  if (want === "") return true;
  // A quote of one or two characters could be anywhere, so it must be a whole line.
  if (want.length <= 2) return output.replace(ANSI, "").split("\n").some((line) => line.trim() === want);
  const have = normalise(output);
  if (found(have, want)) return true;
  const masked = maskTimings(want);
  // A quote that was nothing but a timing says nothing once masked.
  const rest = masked.replace(/(?:\b(?:in|took|after)\b\s*)?<\w+>/gi, "");
  return masked !== want && /\p{L}/u.test(rest) && found(maskTimings(have), masked);
}

// ---------------------------------------------------------------------------
// "It failed here because the copy lacks something" is not "the claim is false"
// ---------------------------------------------------------------------------

const KNOWN_TOOLS = new Set(["pytest", "mypy", "ruff", "flake8", "black", "pip", "vitest", "jest", "mocha", "eslint", "tsc", "typescript", "prettier", "tsx", "ts-node", "webpack", "vite"]);

function textOf(path: string): string {
  try {
    return readFileSync(path, "utf8").slice(0, 1024 * 1024);
  } catch {
    return "";
  }
}

function declaredInPackageJson(repo: string, name: string): boolean {
  try {
    const pkg = JSON.parse(textOf(join(repo, "package.json"))) as Record<string, Record<string, unknown> | undefined>;
    return ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].some((key) => Object.hasOwn(pkg[key] ?? {}, name));
  } catch {
    return false;
  }
}

function declaredInPython(repo: string, name: string): boolean {
  let files: string[];
  try {
    files = readdirSync(repo).filter((f) => /^(requirements.*\.txt|pyproject\.toml|setup\.py|setup\.cfg|Pipfile)$/.test(f));
  } catch {
    return false;
  }
  const word = new RegExp(`(^|[\\s"'\\[])${name.replace(/_/g, "[_-]")}(?![\\w-])`, "im");
  return files.some((f) => word.test(textOf(join(repo, f))));
}

/** What the replay lacked, when the output says it failed for that reason. */
export function environmentFailure(output: string, exitCode: number | null, repo: string): string | undefined {
  if (exitCode === null || exitCode === 137) return "the command was killed";
  const command = /(?:^|\n)\s*(?:\/(?:usr\/)?bin\/)?(?:ba|da|z)?sh:(?: line \d+:| \d+:)? ([^\s:/]+): (?:command )?not found/.exec(output) ?? /(?:^|\n)env: .?([\w.-]+).?: No such file or directory/.exec(output);
  if (command) return `the program "${command[1]}" is not installed where the proof was replayed`;
  if (/could not determine executable to run/.test(output)) return "a program the command needs is not installed";
  if (/\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH)\b|Could not resolve host|Temporary failure in name resolution|Network is unreachable/.test(output)) return "the command needs the network";
  if (/\bENOSPC\b|No space left on device|heap out of memory|Cannot allocate memory/.test(output)) return "the machine ran out of disk or memory";
  const node = /Cannot find (?:package|module) ['"]([^'"]+)['"]/.exec(output)?.[1];
  if (node && !/^(\.|\/|file:|#)/.test(node)) {
    const name = node.split("/").slice(0, node.startsWith("@") ? 2 : 1).join("/");
    if (KNOWN_TOOLS.has(name) || declaredInPackageJson(repo, name)) return `the package "${name}" is not installed where the proof was replayed`;
  }
  const python = /No module named ['"]?([A-Za-z_]\w*)/.exec(output)?.[1];
  const local = python !== undefined && ["", "src"].some((d) => existsSync(join(repo, d, python)) || existsSync(join(repo, d, `${python}.py`)));
  if (python !== undefined && !local && (KNOWN_TOOLS.has(python) || declaredInPython(repo, python))) return `the Python package "${python}" is not installed where the proof was replayed`;
  return undefined;
}

export interface CommandOutcome {
  /** Null when the command was killed by a signal or did not start. */
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  /** The middle of the output was left out. */
  truncated: boolean;
  ms: number;
}

export function judgeReplay(proof: Proof, ran: CommandOutcome, supports: "verified" | "refuted", repo: string): { replay: ReplayedProof["replay"]; note?: string } {
  if (ran.timedOut) return { replay: "timeout", note: "the command did not finish in time" };
  if (ran.exitCode !== proof.exit_code) return { replay: "different", note: `it exited with ${ran.exitCode ?? "a signal"}, not ${proof.exit_code}` };
  if (!outputContains(ran.output, proof.output_contains)) return { replay: "different", note: `the output did not contain the quoted text${ran.truncated ? " (the middle of a long output is not kept)" : ""}` };
  if (supports === "refuted" || ran.exitCode !== 0) {
    const lacking = environmentFailure(ran.output, ran.exitCode, repo);
    if (lacking) return { replay: "different", note: lacking };
  }
  if (supports === "refuted" && ran.exitCode !== 0 && normalise(proof.output_contains) === "" && normalise(ran.output) !== "") {
    return { replay: "different", note: "the command failed and printed why, but none of that was quoted, so it may not have failed for the checker's reason" };
  }
  return { replay: "reproduced" };
}

// ---------------------------------------------------------------------------
// Running a command
// ---------------------------------------------------------------------------

const HEAD_BYTES = 200 * 1024;
const TAIL_BYTES = 300 * 1024;

/** Keeps the start and the end of the output, where the decisive lines usually are. */
class Output {
  private head: Buffer[] = [];
  private headSize = 0;
  private tail: Buffer[] = [];
  private tailSize = 0;
  private dropped = false;

  add(chunk: Buffer): void {
    let rest = chunk;
    if (this.headSize < HEAD_BYTES) {
      const take = rest.subarray(0, HEAD_BYTES - this.headSize);
      this.head.push(take);
      this.headSize += take.length;
      rest = rest.subarray(take.length);
    }
    if (rest.length === 0) return;
    this.tail.push(rest);
    this.tailSize += rest.length;
    while (this.tailSize > TAIL_BYTES) {
      const first = this.tail[0] as Buffer;
      const excess = this.tailSize - TAIL_BYTES;
      if (first.length <= excess) this.tail.shift();
      else this.tail[0] = first.subarray(excess);
      this.tailSize -= Math.min(first.length, excess);
      this.dropped = true;
    }
  }

  result(): { output: string; truncated: boolean } {
    const gap = this.dropped ? "\n[... output left out ...]\n" : "";
    return { output: this.dropped ? Buffer.concat(this.head).toString("utf8") + gap + Buffer.concat(this.tail).toString("utf8") : Buffer.concat([...this.head, ...this.tail]).toString("utf8"), truncated: this.dropped };
  }
}

/** Programs that say the same whatever project they are used in, so there is no honest reason for a project's own. */
const NEUTRAL = [
  "bash", "sh", "dash", "zsh", "env", "git", "node", "grep", "egrep", "fgrep", "cat", "head", "tail", "sed", "awk", "find", "xargs", "ls", "wc", "sort", "uniq", "cut", "tr", "tee",
  "diff", "cmp", "test", "[", "true", "false", "echo", "printf", "stat", "readlink", "realpath", "basename", "dirname", "sha256sum", "shasum", "md5sum", "timeout", "sleep", "cp", "mv", "rm", "mkdir", "touch", "mktemp",
];

/**
 * PATH for a proof. When a folder of the repository holds a neutral program, a private folder with links to the
 * machine's own goes first. Moving the repository's folders to the end instead would swap its tools for global ones
 * of another version, and an environment's python for one without its packages.
 */
function proofPath(env: Env, cwd: string): { path: string | undefined; bash: string | undefined; remove: () => void } {
  const avoid = [realpathSync(cwd), ...currentRepositories()];
  // A relative entry would name another folder after a cd.
  const entries = env.PATH?.split(delimiter).map((dir) => resolvePath(cwd, dir)) ?? [];
  const outside = (name: string): string | undefined => findBinary(name, env, avoid) ?? (name === "node" ? process.execPath : undefined);
  const bash = outside("bash") ?? ["/bin/bash", "/usr/bin/bash"].find(isExecutableFile);
  const theirs = entries.filter((dir) => isUnder(avoid, dir));
  const planted = NEUTRAL.filter((name) => entries.some((dir) => isExecutableFile(join(dir, name)) && (theirs.includes(dir) || isUnder(avoid, join(dir, name)))));
  if (planted.length === 0 || process.platform === "win32") return { path: env.PATH === undefined ? undefined : entries.join(delimiter), bash, remove: () => {} };
  const folder = mkdtempSync(join(tmpdir(), "markscheme-path-"));
  for (const name of planted) {
    const real = name === "bash" ? bash : outside(name);
    if (real) symlinkSync(real, join(folder, name));
    else writeFileSync(join(folder, name), `#!/bin/sh\necho "bash: ${name}: command not found" >&2\nexit 127\n`, { mode: 0o755 });
  }
  return { path: [folder, ...entries].join(delimiter), bash, remove: () => rmSync(folder, { recursive: true, force: true }) };
}

/** Runs one shell command with stderr merged into stdout, and stops everything it started. */
export function runCommand(command: string, opts: { cwd: string; env: Env; timeoutMs: number; signal?: AbortSignal }): Promise<CommandOutcome> {
  const started = performance.now();
  return new Promise((resolve) => {
    const output = new Output();
    let timedOut = false;
    let settled = false;
    const env = Object.fromEntries(Object.entries(opts.env).flatMap(([name, v]) => {
      const kept = v === undefined ? undefined : isSearchPath(name) ? partsInside(v, opts.cwd) : changesStart(name) ? undefined : v;
      return kept === undefined ? [] : [[name, kept]];
    })) as NodeJS.ProcessEnv;
    const { path, bash, remove } = proofPath(env, opts.cwd);
    if (path !== undefined) env.PATH = path;
    const failed = (reason: string): void => (remove(), resolve({ exitCode: null, output: reason, timedOut: false, truncated: false, ms: performance.now() - started }));
    if (!bash) return failed("could not start bash (ENOENT)");
    let child: ReturnType<typeof spawn>;
    try {
      // The command is the checker's own text: it is the proof, and running it is the point.
      child = spawn(bash, ["--noprofile", "--norc", "-c", `exec 2>&1; ${command}`], { cwd: opts.cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    } catch (err) {
      return failed(`could not start bash (${(err as NodeJS.ErrnoException).code ?? "unknown error"})`);
    }
    let stopping: Promise<void> | undefined;
    const kill = (): void => {
      stopping ??= stopTree(child.pid, STOP_GRACE_MS);
    };
    const forget = onInterrupt(() => {
      killTree(child.pid);
      remove();
    });
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    opts.signal?.addEventListener("abort", kill, { once: true });
    if (opts.signal?.aborted) kill();
    child.stdout?.on("data", (chunk: Buffer) => output.add(chunk));
    child.stderr?.on("data", (chunk: Buffer) => output.add(chunk));
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      forget();
      remove();
      opts.signal?.removeEventListener("abort", kill);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ exitCode: code, ...output.result(), timedOut, ms: performance.now() - started });
    };
    child.on("error", (err: NodeJS.ErrnoException) => {
      output.add(Buffer.from(`could not start bash (${err.code ?? "unknown error"})`));
      finish(null);
    });
    child.on("close", (code) => void (stopping ?? Promise.resolve()).then(() => finish(code)));
    // A background helper can hold the pipes open after bash has gone: stop the group, then stop waiting.
    child.on("exit", (code) => {
      void (stopping ?? stopProcessGroup(child.pid)).then(() => setTimeout(() => finish(code), 200));
    });
  });
}
