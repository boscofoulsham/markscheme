// Says what a refuting proof shows when all it does is run the project's own tests: that they fail in the copy, or that
// some skip themselves because something is not here (a service, a key, a system). Such a skip says nothing about a
// claim in a check, which has none of the person's services. A test that somebody switched off may hide a failure, and
// still refutes "all tests pass".
//
// Limits: it goes by the forms of the usual test tools. Where the files show both kinds, or neither and the output
// gives no reason, the refutation stands.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { git } from "../util/git.ts";
import { actsOutside, TEST_FILE, type Seen } from "./outside.ts";
import { parse, segments, words } from "./shell.ts";

type Env = Record<string, string | undefined>;

// ---------------------------------------------------------------------------
// A run of the project's tests, and no more
// ---------------------------------------------------------------------------

/** What stands beside a run without looking at the project: it cuts output, waits, or starts a service. */
const BESIDE = /^(?:|cd|echo|printf|true|false|:|exit|export|set|wait|sleep|kill|mktemp|mkdir|test|\[|\[\[|fi|done|for|\}|\)|tail|head|cat|tee|grep|egrep|sed|awk|sort|uniq|wc|tr|redis-server|redis-cli|postgres|pg_ctl|initdb|createdb|psql|mysqld|mongod)$/;
const LEADS = /^(?:(?:then|else|elif|do|if|while|until|!|time|\{|\()\s*)+/;
/** Something else than the run can have chosen the exit code. */
const CHOOSES = /(?:^|[;&({\n]|\b(?:then|else|do|if)\s)\s*(?:exit|false|e?grep|test|!|\[\[?)(?:\s|$)|\|/;
/** Runs only the tests of a name, so that all others are counted as skipped. */
const BY_NAME = /(?:^|\s)(?:-[tkg]|--(?:testNamePattern|test-name-pattern|grep|fgrep|filter|tests)|-run|-D(?:it\.)?test|--?example|-e)(?:[=\s]|$)/;

/** Whether a command runs the project's tests and does nothing else that could be what it shows. */
export function onlyTests(command: string, repo: string, env: Env): boolean {
  let tests = false;
  let moved = "";
  for (const segment of segments(command)) {
    const captured = /^\w+=\$\(([\s\S]*)\)$/.exec(segment.text) ?? /^\w+="\$\(([\s\S]*)\)"$/.exec(segment.text);
    const text = captured?.[1] ?? segment.text.replace(LEADS, "");
    const seen: Seen = {};
    try {
      actsOutside(moved + text, repo, { env, reach: "none", seen });
    } catch {
      return false;
    }
    if (seen.tests) tests = true;
    else if (segment.heredoc !== "" || !BESIDE.test(parse({ ...segment, text }).name)) return false;
    if (/^cd\s/.test(text)) moved += `${text} && `;
  }
  return tests;
}

// eslint-disable-next-line no-control-regex
const COLOURS = /\u001b\[[0-9;]*m/g;
const FAILED = [
  /^\s*(?:FAIL\b|not ok\b|--- FAIL|✗|×|✖|npm (?:ERR!|error))/m,
  /(?<![\d.])[1-9]\d* (?:tests? |specs? |examples? |suites? )?(?:failed|failing|failures?|errors?)\b/i,
  /\b(?:fail(?:ed|ures?)?|errors?|cancelled)(?:: ?|=| )[1-9]/i,
  /\bFAILED\b|\bBUILD FAIL/,
];

/** Whether the tests of a run went wrong, going by its words and by an exit code that is its own. */
export const testsFailed = (command: string, output: string, exitCode: number | null): boolean =>
  FAILED.some((form) => form.test(output.replace(COLOURS, ""))) || (exitCode !== 0 && !CHOOSES.test(command));

/** Whether the run found no test of the name or file it was given, which is no failure of the tests. */
export const noneRan = (output: string): boolean =>
  /\bno tests? (?:files? )?(?:ran|found|to run|were found)\b|^ERROR: (?:file or directory )?not found: |^Could not find '|^(?:#|ℹ) tests 0$|^=*\s*\d+ deselected in\b/im.test(output.replace(COLOURS, ""));

/** How test tools say that they skipped some, with the number where there is one. */
const TALLIES = [
  /^(?:#|ℹ) skipped ([1-9]\d*)$/m, // node
  /^\s*Tests:?\s[^\n]*?\b([1-9]\d*) (?:skipped|pending)\b.*$/m, // vitest, jest
  /^[^\n]*?\b([1-9]\d*) skipped\b[^\n]* in [\d.]+s.*$/m, // pytest
  /^OK \([^\n)]*?skipped=([1-9]\d*).*$/m, // unittest
  /^\s+([1-9]\d*) (?:pending|skipped)$/m, // mocha, playwright
  /^test result: ok\.[^\n]*? ([1-9]\d*) ignored.*$/m, // cargo
  /^\s*--- SKIP: .*$/m, // go
  /^\d+ examples?, 0 failures, ([1-9]\d*) pending.*$/m, // rspec
  /\bTests?(?: run)?: [^\n]*?\bSkipped: ([1-9]\d*).*$/m, // phpunit, maven
];

// ---------------------------------------------------------------------------
// Why a test is skipped
// ---------------------------------------------------------------------------

/** A reason that names what is not here. */
const WANTS = /\b(?:redis|valkey|postgres(?:ql)?|mysql|mariadb|mongo(?:db)?|database|kafka|rabbitmq|nats|elastic(?:search)?|opensearch|meilisearch|typesense|memcached|minio|docker|podman|kubernetes|localstack|selenium|chrom(?:e|ium)|gpu|cuda|network|internet|offline|credentials?|api[ _-]?keys?|needs?|requires?|required|unavailable|unreachable|could not import|not (?:available|reachable|running|installed|configured|found|supported|up|set)|only (?:on|for|with))\b/i;
/** A reason that says that the test, or what it tests, is at fault. */
const PUT_OFF = /\b(?:broken|fix(?:me|es|ed)?|later|todo|wip|flak(?:y|es)|fail\w*|bugs?|wrong|temporar\w+|disabled|for now|unfinished|rewrite|update)\b/i;
const wants = (reason: string): boolean => WANTS.test(reason) && !PUT_OFF.test(reason);
/** Where a reason can stand in the output. */
const REASONS = [
  /^\s*(?:ok|not ok) \d+[^\n]*# SKIP[: ]+(.+)$/gim, // TAP
  /^\s*﹣ [^\n]*?# (.+)$/gm, // node's own reporter
  /^SKIPPED \[\d+\] [^\n]*?: (.+)$/gm, // pytest -rs
  /\.\.\. skipped ['"](.+)['"]$/gm, // unittest -v
  /\.\.\. ignored, (.+)$/gm, // cargo
  /^\s*\S+_test\.go:\d+: (.+)$/gm, // go -v
];

const TRUE = String.raw`(?:true|True|TRUE|1|!0|!false|not False)\s*[),:]`;
const FALSE = String.raw`(?:false|False|FALSE|0|!1|!true|None)\s*[),:]`;
/** The version of the language is the same in the copy, so a condition on it is no more than a switch. */
const VERSION = String.raw`[^\n]*\b(?:version_info|sys\.version|python_version|hexversion|process\.versions?|RUBY_VERSION|PHP_VERSION|runtime\.Version)\b`;
/** Conditions that are the same wherever the tests run. */
const FIXED = new RegExp(String.raw`\b(?:skipIf|skipif|skip_if)\(\s*${TRUE}|\b(?:runIf|skipUnless)\(\s*${FALSE}|\b(?:skipIf|skipif|skip_if|runIf|skipUnless)\(${VERSION}|\b(?:skip|ignore)['"]?\s*:${VERSION}|\bif\b${VERSION}[^\n]*\n?[^\n]*\b(?:[sS]kip|markTestSkipped)`);
/** Switched off, whatever is here. What stands after the match is its reason, if it has one. */
const OFF: ReadonlyArray<readonly [RegExp, boolean]> = [
  [/\b(?:it|test|describe|suite|specify|context)(?:\.\w+)?\.(?:skip|only|todo)(?:\.each\s*[(`]|\s*\(\s*(?:['"`(]|async\b|function\b))/g, false],
  [/(?<![\w.])x(?:it|test|describe|specify|context)\s*\(/g, false],
  [/\b(?:skip|ignore|todo)['"]?\s*:\s*(?:true|1|!0)\b/g, false],
  [/\bskip['"]?\s*:\s*(?=['"`])/g, true],
  [/\bmark\.skip\b(?!if)/g, true],
  [/@(?:unittest\.)?skip\(/g, true],
  [/#\[ignore\b/g, true],
  [/@(?:Disabled|Ignore)\b(?!If|On|For|Unless)/g, true],
  [/\[(?:Fact|Theory)\(Skip\s*=/g, true],
];
/** Skipped on a condition that the test looks at. */
const ASKED = [
  /\b(?:skipIf|skipif|skip_if|runIf|skipUnless)\(/,
  /\bimportorskip\(|\bassum(?:e|ing)(?:True|False|That|NoException)?\(|@(?:Enabled|Disabled)(?:If|On|For|Unless)|disabledWithoutDocker\s*=\s*true/,
  /\b(?:skip|ignore)['"]?\s*:\s*(?!['"`]|(?:true|false|undefined|null|[01]|!0|!1)\b)[\w!(]/,
  /\?\s*(?:it|test|describe|suite)(?:\.skip)?\s*:\s*(?:it|test|describe|suite)(?:\.skip)?\b/,
  /\btest\.skip\(\s*(?!['"`(]|async\b|function\b|true\b|\))/,
];
/** Skipped from inside a test. Whether on a condition is told by what stands before it. */
const INLINE = /\b(?:t|tc|ctx|context|this|self|pytest|test)\.(?:skip|Skip|Skipf|SkipNow|skipTest)\(|\bmarkTestSkipped\(|\braise (?:unittest\.)?SkipTest\b|^\s*skip(?:\(|\s+['"]|$)/gm;
const STARTS = /\b(?:it|test|describe|specify|before(?:Each|All)?|setup)\s*(?:\.\w+)?\(|\bdef \w+|\bfunc \w+|\bfunction test\w*|^\s*(?:it|test|specify)\s+['"]/gm;
const CONDITION = /\b(?:if|unless|catch|except|rescue|switch|case)\b(?!\s*\(?\s*(?:true|True|1|!0|!false)\s*[):{])|&&|\|\||\?/;
const MAX_FILE = 1024 * 1024;

/** What a file of tests shows of the two kinds. */
export function skipsIn(source: string): { off: boolean; asked: boolean } {
  const code = source.replace(/^\s*(?:\/\/|#(?!\[)|\*|\/\*).*$/gm, "");
  if (FIXED.test(code)) return { off: true, asked: false };
  let asked = ASKED.some((form) => form.test(code));
  let off = OFF.some(([form, reason]) => [...code.matchAll(form)].some((m) => !(reason && wants(code.slice(m.index, code.indexOf("\n", m.index) >>> 0)))));
  for (const m of code.matchAll(INLINE)) {
    // `test.skip("name", ...)` is one of the forms above.
    if (/^test\./.test(m[0]) && !/^\s*\)/.test(code.slice(m.index + m[0].length))) continue;
    const before = code.slice(Math.max(0, m.index - 1500), m.index);
    const body = before.slice([...before.matchAll(STARTS)].at(-1)?.index ?? 0).replace(STARTS, "");
    const line = code.slice(m.index, code.indexOf("\n", m.index) >>> 0);
    if (CONDITION.test(body) || /\s(?:if|unless)\s/.test(line)) asked = true;
    else off = true;
  }
  return { off, asked };
}

const NOT_OURS = /^(?:node_modules|\.git|\.?venv|vendor|target|dist|build)$/;

/** The test files of the project, or those of them that the command names. */
function testFiles(command: string, repo: string): string[] {
  const listed = git(repo, ["ls-files", "-c", "-o", "-z", "--exclude-standard"], { workTree: repo })?.split("\0").filter(Boolean);
  const walk = (dir: string): string[] => readdirSync(join(repo, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return !entry.isDirectory() ? [path] : NOT_OURS.test(entry.name) ? [] : walk(path);
  });
  const files = [...new Set(listed ?? walk(""))].filter((file) => TEST_FILE.test(file));
  const named = words(command).map((w) => relative(repo, resolve(repo, w.value.replace(/::.*$/, "")))).filter((path) => path !== "");
  const chosen = files.filter((file) => named.some((path) => file === path || file.endsWith(`/${path}`) || file.startsWith(`${path}/`)));
  return chosen.length > 0 ? chosen : files;
}

/** Why a run that only skipped tests shows nothing here, or undefined when that is not so. For a command that is onlyTests. */
export function skippedItself(command: string, output: string, exitCode: number | null, repo: string): string | undefined {
  const plain = output.replace(COLOURS, "");
  const tally = TALLIES.map((form) => form.exec(plain)).find(Boolean);
  if (!tally || testsFailed(command, plain, exitCode)) return undefined;
  const reasons = REASONS.flatMap((form) => [...plain.matchAll(form)].map((m) => m[1]!.trim()));
  const told = reasons.length > 0 && reasons.every(wants) && !(Number(tally[1]) > reasons.length);
  // One that is left out by its name, or that has a poor reason, is not looked up in the files.
  if (!told && (BY_NAME.test(command) || reasons.some((reason) => !wants(reason)))) return undefined;
  let asked = false;
  for (const file of testFiles(command, repo)) {
    try {
      const path = join(repo, file);
      if (statSync(path).size > MAX_FILE) continue;
      const source = readFileSync(path, "utf8");
      if (told ? FIXED.test(source) : skipsIn(source).off) return undefined;
      asked ||= skipsIn(source).asked;
    } catch {
      // Not to be read, so it shows nothing.
    }
  }
  return told ? reasons[0] : asked ? tally[0].trim() : undefined;
}
