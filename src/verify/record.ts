// Whether a refutation rests on nothing but the project's own tests, build, lint or type check going wrong here, and
// whether the app's own log of the session holds a pass of the same (settle.ts). A check never runs quite where the
// person works, so such a failure does not outweigh a pass that is on record: the claim is then unproven.
//
// Wherever something is not clear, there is no pass on record, or the proof is taken to show more than such a run. So a
// command is read only as far as the forms that people really write: no loops, no functions, no filter but tail, cat
// and tee. Of two runs, one covers the other only in the same folder and with options that are the same or that narrow.
//
// Limits: a test can print what it likes, and what an ignored file holds (dist/, .env) is not compared.

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { git } from "../util/git.ts";
import { withoutPassing } from "./connection.ts";
import { TEST_FILE, TEST_TASK } from "./outside.ts";
import { parse, segments, shellScript, words, type Segment } from "./shell.ts";
import type { SessionCommand } from "./session-log.ts";
import { pathSpellings } from "./workspace.ts";

// ---------------------------------------------------------------------------
// What a command runs
// ---------------------------------------------------------------------------

/** One run of the project's own tests or checks. */
interface Run {
  tool: string;
  tests: boolean;
  /** Counted from the top of the repository. */
  dir: string;
  /** Files, folders and tasks. */
  names: string[];
  /** Options that leave something out, and all others that could matter. */
  narrow: string[];
  other: string[];
  /** Its exit code is not that of the whole command. */
  hidden: boolean;
  /** Its output went somewhere else. */
  away: boolean;
}

interface Read {
  runs: Run[];
  /** It does something else as well, which could be what its result shows. */
  more: boolean;
  /** It is written in a way that is not followed here, so what ran, or whether it ran, is not known. */
  unclear: boolean;
  /** It prints words that could pass for a result. */
  talks: boolean;
  /** Something in it chooses the exit code, so that this need not be the one of the run. */
  chooses: boolean;
}

const TESTERS = /^(?:pytest|py\.test|unittest|vitest|jest|mocha|ava|tap|uvu|cypress|playwright|tox|nox|rspec|phpunit|pest|bats|cucumber|behave|ctest)$/;
const CHECKERS = /^(?:tsc|vue-tsc|svelte-check|eslint|oxlint|biome|prettier|stylelint|ruff|mypy|pyright|flake8|pylint|black|isort|rubocop|golangci-lint|webpack|rollup|esbuild|tsup|vite|next|astro)$/;
/** Programs whose first word says what they do. */
const BY_TASK = /^(?:make|gmake|just|gradle|gradlew|mvn|mvnw|cargo|go|dotnet|deno|bun|swift|mix|sbt|turbo|nx|lerna|rake|rails|composer|flutter|dart|bazel)$/;
const TASK = /(?:^|[:_.-])(?:tests?|t|nextest|specs?|e2e|unit|integration-test|build|compile|check|lint|vet|clippy|fmt|format|typecheck|type-check|types|verify|package)(?:$|[:_.-])/;
const STARTER = /^(?:env|time|nohup|nice|stdbuf|command|exec|npx|bunx|pnpx|cross-env|dotenv)$/;
/** Variables that say how output looks or where to put it. Any other could change what is run. */
const HARMLESS_ENV = /^(?:CI|NO_COLOR|FORCE_COLOR|TERM|COLUMNS|TMPDIR|HOME|PYTHONDONTWRITEBYTECODE|PYTHONUNBUFFERED|NODE_NO_WARNINGS|npm_config_\w+)=/;
/** Changes nothing about what is run or what it finds. */
const HARMLESS = /^(?:-{1,2}(?:run|watch=false|no-watch|watchAll=false|reporters?(?:=.*)?|test-reporter(?:=.*)?|verbose|silent|quiet|colou?rs?(?:=.*)?|no-colou?rs?|coverage(?:=.*)?|no-coverage|no-cov|cov(?:=.*)?|cov-report(?:=.*)?|bail(?:=.*)?|exitfirst|maxfail(?:=.*)?|tb(?:=.*)?|runInBand|noEmit|pretty|no-header|stacktrace|console(?:=.*)?|no-daemon|offline|ci|count=1|race|test|nocapture|show-output)|-[vqsxiBr]|-vv+|-qq|-r[a-zA-Z]+|-p=?no:\w+|--)$/;
const HARMLESS_WITH_VALUE = /^(?:--(?:reporter|test-reporter|tb|maxfail|maxWorkers|jobs|cov|cov-report|test-timeout|timeout)|-[nj])$/;
const NARROWS = /^(?:-[tkgm]|--(?:testNamePattern|grep|fgrep|test-name-pattern|test-skip-pattern|tests|filter|deselect|ignore|exclude|testPathPattern|shard|skip)|-run|-skip|-D(?:test|it\.test))(?:=|$)/;
/** Words between or round runs that neither look at the project nor change it. */
const NEUTRAL = /^(?:|true|false|:|exit|cd|pwd|export|set|unset|wait|sleep|test|\[|\[\[|fi|done|esac|\}|\)|ulimit|kill|trap|mktemp|mkdir|echo|printf|hash|redis-server|redis-cli|postgres|pg_ctl|initdb|createdb|psql|mysqld|mongod)$/;
const FILTER = /^(?:tail|cat|tee|head|grep|egrep|fgrep|rg|sed|awk|cut|tr|sort|uniq|wc)$/;
const MAX_DEPTH = 6;

const inside = (top: string, path: string): string | undefined => {
  const rel = relative(top, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../")) ? rel : undefined;
};

/** Whether the exit code of the segment at `i` is lost on the way to that of the whole line. */
function loses(all: readonly Segment[], i: number, strict: boolean, pipefail: boolean): boolean {
  let pipe = true;
  for (const { op } of all.slice(i + 1)) {
    if (op === "|") {
      if (pipe && !pipefail) return true;
    } else if (op === "&&" || (op === ";" && strict)) pipe = false;
    else return true;
  }
  return false;
}

function readCommand(text: string, repo: string, from: string): Read {
  const out: Read = { runs: [], more: false, unclear: false, talks: false, chooses: false };
  const top = pathSpellings(repo).at(-1)!;
  const written = new Set<string>();
  const env = new Set<string>();

  const add = (tool: string, tests: boolean, args: readonly string[], dir: string, hidden: boolean, away: boolean): void => {
    const run: Run = { tool, tests, dir: inside(top, dir) ?? "", names: [], narrow: [], other: [...env], hidden, away };
    if (inside(top, dir) === undefined) out.unclear = true;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const takes = (): string[] => (arg.includes("=") || args[i + 1] === undefined ? [] : [args[++i]!]);
      if (HARMLESS_WITH_VALUE.test(arg)) takes();
      else if (tool === "pytest" && arg === "-p" && /^no:/.test(args[i + 1] ?? "")) i++;
      else if (HARMLESS.test(arg)) continue;
      else if (NARROWS.test(arg)) run.narrow.push([arg, ...takes()].join("="));
      else if (arg.startsWith("-")) run.other.push(arg);
      else run.names.push(arg.replace(/^\.\/(?=.)/, "").replace(/\/$/, ""));
    }
    if (tool === "vitest" || tool === "playwright") run.names = run.names.filter((name) => name !== "run" && name !== "test");
    if (tool === "go test" && run.names.length === 0) run.names.push(".");
    out.runs.push(run);
  };

  /** What `npm run <name>` starts. False when there is no such script. */
  const script = (name: string, args: readonly string[], dir: string, hidden: boolean, away: boolean, depth: number): boolean => {
    let at = dir;
    while (!existsSync(join(at, "package.json")) && at !== top && at !== dirname(at)) at = dirname(at);
    let scripts: Record<string, unknown> = {};
    try {
      scripts = (JSON.parse(readFileSync(join(at, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {};
    } catch {
      // None, or not to be read.
    }
    if (typeof scripts[name] !== "string") return false;
    const lines = [scripts[`pre${name}`], `${scripts[name]}${args.map((a) => ` '${a.replaceAll("'", "'\\''")}'`).join("")}`, scripts[`post${name}`]].filter((line) => typeof line === "string");
    const before = out.runs.length;
    walk(lines.join(" && "), at, hidden, away, depth + 1, true);
    // One that is not followed any further counts by its name.
    if (out.runs.length === before) add(`script ${name}`, TEST_TASK.test(name), args, at, hidden, away);
    return true;
  };

  /** `own`: the text is a script of the project's, so whatever it does is a part of the run. */
  const walk = (line: string, start: string, outerHidden: boolean, outerAway: boolean, depth: number, own: boolean): void => {
    if (depth > MAX_DEPTH) { out.unclear = true; return; }
    if (/[\w-]+\s*\(\)\s*\{|\b(?:function|alias|eval|source)\s|(?:^|\s)PATH=|(?<![&>|])&\s*$/.test(line) && !/\bactivate\b/.test(line)) out.unclear = true;
    const all = segments(line);
    const strict = all.some((s) => /^set\s+-\w*e/.test(s.text));
    const pipefail = all.some((s) => /^set\b.*\bpipefail\b/.test(s.text));
    let dir = start;
    for (const [i, segment] of all.entries()) {
      const hidden = outerHidden || loses(all, i, strict, pipefail);
      const group = /^\(([\s\S]*)\)$/.exec(segment.text) ?? /^\{([\s\S]*)\}$/.exec(segment.text);
      if (group) { walk(group[1]!, dir, hidden, outerAway, depth + 1, own); continue; }
      if (/^\s*(?:!|if|then|elif|else|while|until|for|do|case)(?:\s|$)/.test(segment.text) || segment.op === "||" || segment.op === "&" || all[i + 1]?.op === "&") out.unclear = true;
      for (const m of segment.text.matchAll(/\$\(((?:[^()]|\([^()]*\))*)\)|`([^`]*)`/g)) walk(m[1] ?? m[2] ?? "", dir, true, true, depth + 1, own);
      const p = parse(segment);
      const to = [...segment.text.matchAll(/(?<![<\d])(?:1|&)?>>?\s*([^\s&;|]+)/g)].map((m) => m[1]!.replace(/["']/g, "")).filter((f) => f !== "/dev/null");
      for (const file of to) written.add(file);
      const inner = shellScript(p);
      if (inner) { walk(`${inner.strict ? "set -e; " : ""}${inner.pipefail ? "set -o pipefail; " : ""}${inner.text}`, dir, hidden, outerAway || p.redirected || p.silent, depth + 1, own); continue; }
      const list = words(segment.text).map((w) => w.value);
      const first = list.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w));
      const given = (first < 0 ? [] : /^(?:export|env|cross-env)$/.test(list[first]!) ? list : list.slice(0, first)).filter((w) => /^[A-Za-z_]\w*=/.test(w) && !HARMLESS_ENV.test(w));
      for (const pair of given) env.add(pair);
      if (p.name === "cd") {
        const target = p.args.find((a) => a !== "--") ?? "";
        if (target === "" || /[$~*]|^-$/.test(target)) out.unclear = true;
        else dir = resolve(dir, target);
        continue;
      }
      begin(p.name, p.args, segment.text.replace(/^[({\s]+/, ""), { dir, hidden, away: outerAway || p.redirected || p.silent, depth, own, piped: segment.op === "|", segment });
    }
  };

  const begin = (name: string, args: readonly string[], text: string, at: { dir: string; hidden: boolean; away: boolean; depth: number; own: boolean; piped: boolean; segment: Segment }): void => {
    const { dir, hidden, away, depth, own } = at;
    const next = (rest: readonly string[], where = dir): void => begin(basename(rest[0] ?? ""), rest.slice(1), rest.join(" "), { ...at, dir: where, segment: { ...at.segment, heredoc: "" } });
    if (STARTER.test(name)) {
      let i = 0;
      while (i < args.length && (args[i]!.startsWith("-") || /^[A-Za-z_]\w*=/.test(args[i]!))) i++;
      return next(args.slice(i));
    }
    if (name === "timeout" || name === "gtimeout") {
      let i = 0;
      while (args[i]?.startsWith("-")) i += /^-[ks]$/.test(args[i]!) ? 2 : 1;
      return next(args.slice(i + 1));
    }
    if (/^(?:poetry|uv|pipenv|pdm|hatch|bundle)$/.test(name) && /^(?:run|exec)$/.test(args[0] ?? "")) return next(args.slice(1));
    if (/^(?:python|pypy)[\d.]*$/.test(name) && args[0] === "-m") return next(args.slice(1));
    if (/^(?:npm|pnpm|yarn)$/.test(name) || (name === "bun" && args[0] !== "test")) {
      let where = dir;
      const rest: string[] = [];
      const cut = args.indexOf("--");
      const before = cut < 0 ? args : args.slice(0, cut);
      const after = cut < 0 ? [] : args.slice(cut + 1);
      let many = false;
      for (let i = 0; i < before.length; i++) {
        const folder = /^(?:--prefix|--cwd|--dir|-C)(?:=(.*))?$/.exec(before[i]!);
        if (folder) where = resolve(where, folder[1] ?? before[++i] ?? "");
        else if (/^(?:-w|--workspaces?|--filter|-F|-r|--recursive|-ws)(?:=|$)/.test(before[i]!) || before[i] === "workspace" || before[i] === "workspaces") many = true;
        else rest.push(before[i]!);
      }
      const [verb = "", ...more] = rest.filter((a) => !a.startsWith("-"));
      const flags = name === "npm" ? [] : rest.filter((a) => a.startsWith("-") && !/^(?:-s|--silent)$/.test(a));
      if (many) return add(name, /\btest/.test(text), args, where, hidden, away);
      if (/^(?:exec|x|dlx)$/.test(verb)) return next([...more, ...(name === "npm" ? [] : flags), ...after], where);
      if (/^(?:|ci|i|install|add)$/.test(verb)) return void (own || (out.more ||= verb === "add"));
      const called = /^(?:run|run-script)$/.test(verb) ? more.shift() ?? "" : /^(?:t|tst)$/.test(verb) ? "test" : verb;
      if (script(called, [...more, ...flags, ...after], where, hidden, away, depth)) return;
      // yarn and pnpm also start programs of the project by their name.
      if (name !== "npm" && (TESTERS.test(called) || CHECKERS.test(called))) return next([called, ...more, ...flags, ...after], where);
      out.more = true;
      return;
    }
    const tool = name === "py.test" ? "pytest" : name;
    if (TESTERS.test(tool)) return add(tool, true, args, dir, hidden, away);
    if (name === "node" && args.includes("--test")) return add("node --test", true, args, dir, hidden, away);
    if (CHECKERS.test(tool)) return add(tool, false, args, dir, hidden, away);
    const file = args.find((a) => !a.startsWith("-"));
    if (BY_TASK.test(name)) {
      const task = args.find((a) => TASK.test(a) && !a.startsWith("-"));
      if (task === undefined && !((name === "make" || name === "just") && file === undefined)) return void (out.more = true);
      const tests = /test|^t$|spec|e2e|unit|verify|check/.test(task ?? "");
      const byWord = /^(?:go|cargo|deno|bun|dotnet)$/.test(name) && task === file;
      return add(byWord ? `${name} ${task}` : name.replace(/^gmake$/, "make").replace(/w$/, ""), tests, byWord ? args.filter((a) => a !== task) : args, dir, hidden, away);
    }
    // A test file of the project that is started by itself, and not one that this command wrote.
    const path = /^(?:node|tsx|ts-node|python[\d.]*|ruby|php|perl|bash|sh)$/.test(name) ? file : /\//.test(text.split(/\s/)[0] ?? "") ? text.split(/\s/)[0] : undefined;
    const known = path === undefined ? undefined : inside(top, resolve(dir, path));
    if (known !== undefined && !written.has(path!) && TEST_FILE.test(known) && existsSync(resolve(dir, path!))) return add(`file ${known}`, true, args.filter((a) => a !== path), dir, hidden, away);
    if (/^(?:exit|false|test|\[|\[\[|grep|egrep|fgrep|rg)$/.test(name)) out.chooses = true;
    if (own) return add(`${name} ${args.join(" ")}`, false, [], dir, hidden, away);
    if (at.segment.heredoc !== "") return void (out.more = true);
    if (FILTER.test(name)) {
      if (!at.piped || !/^(?:tail|cat|tee)$/.test(name)) out.talks = true;
      if (args.some((a) => !a.startsWith("-") && !written.has(a) && !/^\d+$/.test(a) && inside(top, resolve(dir, a)) !== undefined && existsSync(resolve(dir, a)))) out.more = true;
      return;
    }
    if (name === "echo" || name === "printf") {
      if (at.segment.text.includes(">") && !/[12]?>&[12]|\/dev\/null/.test(at.segment.text)) out.more = true;
      if (/\d|pass|ok|succe|fail|error|green/i.test(args.join(" ").replace(/\$\?|\$\{PIPESTATUS\[\d\]\}/g, ""))) out.talks = true;
      return;
    }
    if ((name === "source" || name === ".") && /activate$/.test(file ?? "")) return;
    if (name === "rm" && args.every((a) => /^(?:-|\$|"\$|\/tmp\/)/.test(a))) return;
    // [ -f file ] looks at the project.
    if (!NEUTRAL.test(name) || (/^(?:test|\[|\[\[)$/.test(name) && args.some((a) => /^-[bcdefhksuwxLOGSN]$/.test(a)))) out.more = true;
  };

  walk(text, from, false, false, 0, false);
  return out;
}

const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);
const under = (wide: string, name: string): boolean =>
  wide === "." || wide === "..." || wide === name || (wide.endsWith("/...") ? name === wide.slice(0, -4) || name.startsWith(wide.slice(0, -3)) : name.startsWith(`${wide}/`) || name.startsWith(`${wide}::`));

/** Whether `wide` ran all that `run` runs. */
function covers(wide: Run, run: Run): boolean {
  if (wide.tool !== run.tool || wide.dir !== run.dir || !same(wide.other, run.other)) return false;
  if (wide.narrow.length > 0 && !same(wide.narrow, run.narrow)) return false;
  const tasks = BY_TASK.test(wide.tool) || wide.tool === "npm" || wide.tool === "pnpm" || wide.tool === "yarn";
  if (tasks) return same(wide.names, run.names);
  // For go, "." is one package and no more.
  if (wide.tool.startsWith("go ")) return run.names.every((name) => wide.names.some((w) => (w === "." ? name === "." : under(w, name))));
  return wide.names.length === 0 || (run.names.length === 0 ? wide.names.includes(".") : run.names.every((name) => wide.names.some((w) => under(w, name))));
}

// ---------------------------------------------------------------------------
// How it ended
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const COLOURS = /\u001b\[[0-9;]*m/g;
const FAILED = [
  /^\s*(?:FAIL\b|not ok\b|--- FAIL|✗|×|✖(?! \d+ problems? \(0 errors)|npm (?:ERR!|error)|error(?:\[|:| TS\d)|Errors?\s+\d+ error)/m,
  /(?<![\d.])[1-9]\d* (?:tests? |specs? |examples? |suites? |targets? )?(?:failed|failing|failures?|errors?)\b/i,
  /\b(?:fail(?:ed|ures?)?|errors?|cancelled)(?:: ?|=| )[1-9]/i,
  /\bFAILED\b|\bBUILD FAIL|: error TS\d/,
  /\bdoes not meet\b|\bthresholds?\b[^\n]*\bnot met\b/i,
];
const FOUND_NOTHING = /\bno (?:tests?|test files|specs?)\b[^\n]{0,20}\b(?:found|ran|collected|run|matching)|\bcollected 0 items|\bRan 0 tests|^# tests 0$|^\s*0 passing\b|\b0 examples\b/im;
const SKIPPED = /(?<![\d.])([1-9]\d*) (?:tests? )?(?:skipped|pending|todo|ignored|deselected)\b|^(?:#|ℹ) (?:skipped|todo) ([1-9]\d*)|\bskipped(?:=|: ?)([1-9]\d*)|(--- SKIP|# SKIP\b|^\s*[↓﹣])/im;

/** By runner, how the end of a run that went well reads. The first group, where there is one, is the number that passed. */
const PASSED: ReadonlyArray<readonly [RegExp, RegExp, RegExp?]> = [
  [/^vitest$/, /^\s*Tests\s+.*?(\d+) passed.*$/m, /^\s*Test Files\s+.*\d+ passed/m],
  [/^jest$/, /^\s*Tests:\s.*?(\d+) passed.*$/m, /^\s*Test Suites:\s.*\d+ passed/m],
  [/^node --test$/, /^(?:#|ℹ) pass (\d+)$/m, /^(?:#|ℹ) fail 0$/m],
  [/^(?:pytest|tox|nox)$/, /^.*?(\d+) passed.* in [\d.]+.*$/m],
  [/^unittest$/, /^Ran (\d+) tests? in .*$/m, /^OK\b/m],
  [/^mocha$/, /^\s*(\d+) passing\b.*$/m],
  [/^cargo t/, /^test result: ok\. (\d+) passed; 0 failed.*$/m],
  [/^go test$/, /^ok\s+\S+.*$/m],
  [/^rspec$/, /^(\d+) examples?, 0 failures.*$/m],
  [/^phpunit$/, /^OK \((\d+) tests?.*$/m],
  [/^bun test$/, /^\s*(\d+) pass$/m, /^\s*0 fail$/m],
  [/^deno test$/, /^ok \| (\d+) passed.*\| 0 failed.*$/m],
  [/^dotnet test$/, /^Passed!.*Failed:\s+0, Passed:\s+(\d+).*$/m],
  [/^playwright$/, /^\s*(\d+) passed\b.*$/m],
  [/^(?:mvn|gradle)$/, /^.*BUILD SUCCESS(?:FUL)?\b.*$/m],
];

const summary = (tool: string, output: string): { line: string; passed?: number } | undefined => {
  for (const [name, line, also] of PASSED) {
    // What make or a script starts is not known, so whatever it says is taken.
    if (!name.test(tool) && PASSED.some(([other]) => other.test(tool))) continue;
    const found = line.exec(output);
    if (found && (!also || also.test(output))) return { line: found[0].trim(), ...(found[1] === undefined ? {} : { passed: Number(found[1]) }) };
  }
  return undefined;
};

type Ending = "failed" | "nothing" | "skipped" | "passed" | "unclear";
const plain = (output: string): string => withoutPassing(output.replace(COLOURS, ""));

/** The line that says so, for the message. */
const lineOf = (output: string, pattern: RegExp): string | undefined => {
  const found = pattern.exec(output);
  if (!found) return undefined;
  const start = output.lastIndexOf("\n", found.index + (/^\s*/.exec(found[0])?.[0].length ?? 0)) + 1;
  return output.slice(start).split("\n")[0]!.trim();
};

function endingOf(output: string, tools: readonly string[]): { ending: Ending; line?: string } {
  const text = plain(output);
  const failed = FAILED.map((pattern) => lineOf(text, pattern)).find(Boolean);
  if (failed) return { ending: "failed", line: failed };
  const passed = tools.map((tool) => summary(tool, text)).find(Boolean);
  const nothing = lineOf(text, FOUND_NOTHING);
  if (nothing && !passed?.passed) return { ending: "nothing", line: nothing };
  const skipped = lineOf(output.replace(COLOURS, ""), SKIPPED);
  if (skipped) return { ending: "skipped", line: skipped };
  return passed ? { ending: "passed", line: passed.line } : { ending: "unclear" };
}

// ---------------------------------------------------------------------------
// The refutation
// ---------------------------------------------------------------------------

export interface OwnRun {
  runs: Run[];
  ending: "failed" | "nothing" | "skipped";
  /** What the output says of it. */
  line: string;
}

/**
 * What a refuting proof shows, when all it does is run the project's own tests or checks and they fail, skip or find
 * nothing. Undefined when it shows anything else, or when they pass here too.
 */
export function ownRun(command: string, output: string, exitCode: number | null, repo: string): OwnRun | undefined {
  const top = pathSpellings(repo).at(-1)!;
  const { runs, more, chooses } = readCommand(command, repo, top);
  if (runs.length === 0 || more) return undefined;
  const { ending, line } = endingOf(output, runs.map((r) => r.tool));
  // Its own exit code counts for more than its words: a run can fail on what is no test, such as coverage.
  if (ending !== "failed" && exitCode !== 0 && !chooses && runs.some((r) => !r.hidden)) return { runs, ending: ending === "nothing" ? ending : "failed", line: ending === "nothing" ? line! : `exit ${exitCode ?? "unknown"}` };
  if (ending === "passed" || (ending === "unclear" && exitCode === 0)) return undefined;
  return { runs, ending: ending === "unclear" ? "failed" : ending, line: line ?? `exit ${exitCode ?? "unknown"}` };
}

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

/** Written by an app, by markscheme or by the tests themselves, and never a part of the work. */
const NOT_WORK = new Set([".git", ".markscheme", ".claude", "node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".DS_Store", ".venv", "venv"]);
const MAX_FILES = 50_000;

/** The files of the project: what git holds or would add, and else all but the usual folders. Undefined when that is not clear. */
export function projectFiles(repo: string): { files: string[]; rules?: string } | undefined {
  const files: string[] = [];
  const staged = git(repo, ["ls-files", "-s", "-z"], { workTree: repo });
  const loose = staged === undefined ? undefined : git(repo, ["ls-files", "-o", "-z", "--exclude-standard"], { workTree: repo });
  if (staged === undefined || loose === undefined) {
    const walk = (dir: string): void => {
      for (const entry of readdirSync(join(repo, dir), { withFileTypes: true })) {
        if (NOT_WORK.has(entry.name) || files.length > MAX_FILES) continue;
        const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(path);
        else files.push(path);
      }
    };
    try {
      walk("");
    } catch {
      return undefined;
    }
    return files.length > MAX_FILES ? undefined : { files };
  }
  for (const entry of staged.split("\0").filter(Boolean)) {
    // A repository inside this one has files of its own.
    if (entry.startsWith("160000")) return undefined;
    files.push(entry.slice(entry.indexOf("\t") + 1));
  }
  files.push(...loose.split("\0").filter(Boolean));
  if (files.some((file) => file.endsWith("/")) || files.length > MAX_FILES) return undefined;
  const rules = git(repo, ["rev-parse", "--git-path", "info/exclude"], { workTree: repo })?.trim();
  return { files: files.filter((file) => !file.split("/").some((part) => NOT_WORK.has(part))), ...(rules ? { rules: resolve(repo, rules) } : {}) };
}

interface Change {
  /** When the newest file was changed. */
  files: number;
  /** When each folder that holds one was changed, which shows what was removed. */
  folders: Map<string, number>;
  known: Set<string>;
  /** Folders with a file that git holds and that is not there. */
  missing: Set<string>;
}

function lastChange(repo: string): Change | undefined {
  const project = projectFiles(repo);
  if (!project) return undefined;
  const { files, rules } = project;
  // The second time is the system's own: touch cannot set it back.
  const changed = (path: string): number => {
    const info = lstatSync(path);
    return Math.max(info.mtimeMs, info.ctimeMs);
  };
  let newest = rules && existsSync(rules) ? changed(rules) : 0;
  const folders = new Map<string, number>();
  const missing = new Set<string>();
  for (const file of files) {
    try {
      newest = Math.max(newest, changed(join(repo, file)));
    } catch {
      // Its folder shows when it was removed.
      missing.add(dirname(file));
    }
    for (let dir = dirname(file); !folders.has(dir); dir = dirname(dir)) {
      try {
        folders.set(dir, changed(join(repo, dir)));
      } catch {
        // Removed with it.
        missing.add(dirname(dir));
      }
      if (dir === ".") break;
    }
  }
  return { files: newest, folders, known: new Set([...files, ...folders.keys()]), missing };
}

/** Whether what last changed in a folder is that something was put there that is no part of the project, such as a build. */
function onlyPutThere(repo: string, dir: string, changedAt: number, known: ReadonlySet<string>): boolean {
  try {
    return readdirSync(join(repo, dir)).some((name) => (NOT_WORK.has(name) || !known.has(dir === "." ? name : `${dir}/${name}`)) && Math.abs(lstatSync(join(repo, dir, name)).birthtimeMs - changedAt) < 50);
  } catch {
    return false;
  }
}

const REMOVES = /\b(?:rm|rmdir|mv|unlink|clean|checkout|switch|reset|restore|stash|del|delete|trash)\b/;
/** Where markscheme or Claude Code left out a part of a long output. */
const CUT = /\[\d+ (?:characters left out|lines? truncated)\]|^<persisted-output>/;
/** Whether a claim is that all of them ran. */
const ALL = /\b(?:all|every|each|whole|full|entire|complete|no|none|nothing|skip\w*|100 ?%)\b/i;

export interface OnRecord {
  command: string;
  at: number;
  line: string;
}

/** The run in the session's log that shows `here` to pass, with nothing of the project changed since. */
export function passOnRecord(here: OwnRun, claim: string, commands: readonly SessionCommand[], repo: string): OnRecord | undefined {
  const top = pathSpellings(repo).at(-1)!;
  const strict = here.ending !== "failed" || ALL.test(claim);
  const claimed = Number(/\b(?:all )?(\d+)(?: \w+)? (?:tests?|specs?)\b[^.]*\bpass|\b(\d+) pass(?:ed|ing)?\b/i.exec(claim)?.slice(1).find(Boolean) ?? 0);
  let change: Change | undefined;
  let found: OnRecord | undefined;
  for (const run of here.runs) {
    const record = latest(run);
    if (!record) return undefined;
    if (!found || record.at < found.at) found = record;
  }
  return found;

  function latest(run: Run): OnRecord | undefined {
    for (let i = commands.length - 1; i >= 0; i--) {
      const c = commands[i]!;
      const cwd = c.cwd;
      const read = readCommand(c.command, repo, cwd === undefined ? top : pathSpellings(cwd).at(-1)!);
      const own = read.runs.filter((r) => r.tests === run.tests);
      if (own.length === 0) continue;
      const output = c.output;
      const { ending } = endingOf(output, own.map((r) => r.tool));
      const text = plain(output);
      const fine = (r: Run): boolean => {
        if (CUT.test(c.command) || (r.hidden && CUT.test(output))) return false;
        if (read.unclear || r.away || ending === "failed" || ending === "nothing") return false;
        if (c.exit === 0 && !r.hidden) return true;
        // Cut off by a pipe: only the end of the output can say it, and only when nothing else could have said it.
        return c.exit === 0 && !read.talks && !read.more && own.length === 1 && PASSED.some(([name]) => name.test(r.tool)) && summary(r.tool, text) !== undefined;
      };
      // One that did not go well, or of which that is not known, counts against any pass before it.
      if (!own.every(fine)) return undefined;
      const wide = own.find((r) => covers(r, run));
      if (!wide) continue;
      const said = summary(wide.tool, text);
      // What a run left out, or that it found nothing, has to be seen in what it says.
      if (here.ending !== "failed" && said?.passed === undefined && !(wide.tool === "go test" && /\s-v\b/.test(c.command))) return undefined;
      if ((strict && (read.talks || (said === undefined && CUT.test(output)))) || (strict && SKIPPED.test(output.replace(COLOURS, ""))) || (said?.passed !== undefined && said.passed < claimed)) return undefined;
      if (cwd === undefined || c.at === undefined || c.ended === undefined || c.ended < c.at || c.ended > Date.now()) return undefined;
      change ??= lastChange(top);
      if (!change || change.files >= c.at) return undefined;
      // The tests themselves may leave folders, but not a command that does more than run them.
      const since = read.more ? c.at : c.ended;
      const removed = commands.slice(i + 1).some((later) => REMOVES.test(later.command));
      for (const [dir, time] of change.folders) if (time > since && (removed || change.missing.has(dir) || !onlyPutThere(top, dir, time, change.known))) return undefined;
      return { command: c.command, at: c.at, line: said?.line ?? "exit 0" };
    }
    return undefined;
  }
}
