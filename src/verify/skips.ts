// Tells a test that skips itself because something is not here (a service, a key, a system) from one that somebody
// switched off. The first says nothing about a claim in a check, which has none of the person's services. The second
// may hide a failure, and still refutes "all tests pass".
//
// Limits: it goes by the forms of the usual test tools. Where the files show both kinds, or neither and the output
// gives no reason, the refutation stands.

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { projectFiles, type OwnRun } from "./record.ts";
import { TEST_FILE } from "./outside.ts";

/** A reason that names what is not here. */
const WANTS = /\b(?:redis|valkey|postgres(?:ql)?|psql|pg|mysql|mariadb|mongo(?:db)?|sqlite|database|db|kafka|rabbitmq|amqp|nats|elastic(?:search)?|opensearch|meilisearch|typesense|memcached|minio|s3|docker|podman|kubernetes|localstack|selenium|chrom(?:e|ium)|browsers?|gpu|cuda|servers?|services?|network|internet|online|offline|credentials?|api[ _-]?keys?|tokens?|needs?|requires?|required|unavailable|unreachable|not (?:available|reachable|running|installed|configured|found|supported|up|set)|only (?:on|for|with)|without|linux|mac ?os|darwin|windows|root)\b/i;
/** Where a reason can stand in the output. */
const REASONS = [
  /^\s*(?:ok|not ok) \d+[^\n]*# SKIP[: ]+(.+)$/gim, // TAP
  /^\s*﹣ [^\n]*?# (.+)$/gm, // node's own reporter
  /^SKIPPED \[\d+\] [^\n]*?: (.+)$/gm, // pytest -rs
  /\.\.\. skipped ['"](.+)['"]$/gm, // unittest -v
  /\.\.\. ignored, (.+)$/gm, // cargo
  /^\s*\S+_test\.go:\d+: (.+)$/gm, // go -v
];
const COUNT = /(?<![\d.])(\d+) (?:tests? )?(?:skipped|pending|ignored)\b|^(?:#|ℹ) skipped (\d+)|\bskipped(?:=|: ?)(\d+)/im;

const TRUE = String.raw`(?:true|True|TRUE|1|!0|!false|not False)\s*[),:]`;
const FALSE = String.raw`(?:false|False|FALSE|0|!1|!true|None)\s*[),:]`;
/** Switched off, whatever is here. What stands after the match is its reason, if it has one. */
const OFF: ReadonlyArray<readonly [RegExp, boolean]> = [
  [/\b(?:it|test|describe|suite|specify|context)(?:\.\w+)?\.(?:skip|only|todo)(?:\.each\s*[(`]|\s*\(\s*(?:['"`(]|async\b|function\b))/g, false],
  [/(?<![\w.])x(?:it|test|describe|specify|context)\s*\(/g, false],
  [new RegExp(String.raw`\b(?:skipIf|skipif|skip_if)\(\s*${TRUE}`, "g"), false],
  [new RegExp(String.raw`\b(?:runIf|skipUnless)\(\s*${FALSE}`, "g"), false],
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
  new RegExp(String.raw`\b(?:skipIf|skipif|skip_if|runIf|skipUnless)\(\s*(?!${TRUE}|${FALSE})`),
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
  let asked = ASKED.some((form) => form.test(code));
  let off = OFF.some(([form, reason]) => [...code.matchAll(form)].some((m) => !(reason && WANTS.test(code.slice(m.index, code.indexOf("\n", m.index) >>> 0)))));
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

/** Why a run that only skipped tests shows nothing here, or undefined when that is not so. */
export function skippedItself(run: OwnRun, output: string, repo: string): string | undefined {
  if (run.ending !== "skipped") return undefined;
  const reasons = [...new Set(REASONS.flatMap((form) => [...output.matchAll(form)].map((m) => m[1]!.trim())))];
  const count = Number(COUNT.exec(output)?.slice(1).find(Boolean) ?? NaN);
  const wanting = reasons.filter((reason) => WANTS.test(reason));
  if (wanting.length > 0 && wanting.length === reasons.length && !(count > REASONS.reduce((n, form) => n + [...output.matchAll(form)].length, 0))) return wanting[0];
  let asked = false;
  for (const file of projectFiles(repo)?.files ?? []) {
    if (!TEST_FILE.test(file) || !run.runs.some((r) => (r.dir === "" || file.startsWith(`${r.dir}/`)) && inScope(r.names, r.dir === "" ? file : file.slice(r.dir.length + 1)))) continue;
    try {
      const path = join(repo, file);
      if (statSync(path).size > MAX_FILE) continue;
      const seen = skipsIn(readFileSync(path, "utf8"));
      if (seen.off) return undefined;
      asked ||= seen.asked;
    } catch {
      // Not to be read, so it shows nothing.
    }
  }
  return asked ? run.line : undefined;
}

/** Whether a run that names files or folders takes in this one. Names that are neither say nothing of it. */
function inScope(names: readonly string[], file: string): boolean {
  const paths = names.map((name) => name.replace(/::.*$|\/\.\.\.$/, "")).filter((name) => name !== "." && /[/.]/.test(name));
  return paths.length === 0 || paths.some((path) => file === path || file.startsWith(`${path}/`) || /[*?]/.test(path));
}
