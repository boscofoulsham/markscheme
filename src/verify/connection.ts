// Tells whether the output of a failing command shows trouble with a connection. A check has a network of its own, with
// none of the person's services in it, so a failure like that never refutes a claim (settle.ts, replay.ts).
//
// Limits: it goes by words, and rather sees trouble too often than too seldom: the claim is then unproven. A program
// that says nothing of what it could not reach, or only that it got null or a 500, is not recognised.
// Nor is trouble whose words a script of the project cut off or threw away.

import { parse, segments, shellScript } from "./shell.ts";

const CODES = /\bE(?:CONNREFUSED|CONNRESET|CONNABORTED|TIMEDOUT|NOTFOUND|AI_AGAIN|NETUNREACH|HOSTUNREACH|HOSTDOWN|ADDRNOTAVAIL)\b|\bconnect E[A-Z]{3,}\b|ERR_(?:CONNECTION|INTERNET|NAME_NOT|ADDRESS_UNREACHABLE|PROXY|SOCKET)|getaddrinfo|\bdial (?:tcp|udp|unix)\b|\[Errno (?:99|11[01])\]|SQLSTATE\[(?:HY000|08\w+)\] \[(?:2002|2003|2005|2006|7)\]/;
/** Names of errors, written as one word. */
const NAMES = /Connect(?:ion)?(?:Refused|Reset|Aborted|Closed|Timeout|TimedOut|Error|Exception|Failure|Bad|NotEstablished|Pool)|ServerSelection|Network(?:Error|Timeout)|UnknownHost|NoBrokersAvailable|AddrNotAvail|NumberOfRetriesExceeded|NoHostAvailable|NoLivingConnections|NoNodesAvailable|ServiceUnavailable|CommunicationsException|PoolTime(?:dO|o)ut|MaxRetriesPerRequest|ClientClosed/;
const WORDS = new RegExp([
  // "can't connect", "could not be reached", "failed to establish a connection", but not "should not reach here"
  String.raw`\b(?:can(?:no|')?t|can not|could ?n[o']t|could not|unable to|failed to) (?:be )?(?:(?:re-?)?connect|reach|establish|resolve host|open (?:a )?connection)|(?:n't|\bnot|\bnever) (?:re-?)?connect(?:ed)?\b`,
  // "connection to x failed", "Connect call failed", "connections refused"
  String.raw`\b(?:re-?)?connect(?:ions?|ing)?(?: (?:call|attempts?))?(?: (?:to|with|at|from|on|for) [^\n]{1,160}?)?(?: (?:was|is|has been|were|are))?[:,]? ?(?:refused|failed|reset|lost|terminated|aborted|timed out|timeout|unavailable|error|not (?:yet )?(?:available|established))\b`,
  // "closed", "established" and "available" are also said when all is well.
  String.raw`\bno connections? (?:is |was |could be )?(?:available|established)\b|\bconnection[^\n]{0,80} closed[^\n]{0,40}\b(?:unexpected|abnormal|premature|error)|\b(?:unexpected|abnormal|premature|error)[^\n]{0,80}\bconnection[^\n]{0,40}\bclosed\b|\bclosed the connection unexpectedly|cannot assign requested address`,
  String.raw`\b(?:error|failure|timeout|timed out|failed|trouble)(?: \d+)?(?: while| when)?(?: (?:acquiring|establishing|opening|getting|making|in))?(?: (?:a|the))? connect(?:ion|ing)\b`,
  String.raw`communications link failure|socket hang up|fetch failed|network[ -](?:error|related or instance)|network is unreachable|no route to host|max(?:imum)? (?:number of )?retries (?:exceeded|per request)|buffering timed out|server selection`,
  String.raw`name resolution|name or service not known|nodename nor servname|no such host|is the server running|server (?:is not|isn't) running|- no response\b|unavailable: `,
  // What build tools say once they are told that they are offline.
  String.raw`network (?:connectivity )?(?:is|was) disabled|offline mode|\(via .--offline|ENOTCACHED|--offline was specified`,
  // What a hook of a test waits for is nearly always a service.
  String.raw`hook timed out|for a hook\b|"(?:before|after) (?:all|each)" hook[^\n]*\n[^\n]*timeout`,
].join("|"), "i");
const shows = (text: string): boolean => CODES.test(text) || NAMES.test(text) || WORDS.test(text);

const READERS = /^(?:cat|head|tail|less|grep|egrep|fgrep|zgrep|rg|ag|sed|awk|cut|tr|sort|uniq|wc|nl|tac|rev|tee|column|jq|yq|diff|cmp|comm|ls|find|stat|file|strings|test|\[|\[\[|cd|pwd|echo|printf|true|false|:|exit|set|export|fi|done|\)|\}|)$/;

/** A command that starts nothing of the project's: what it prints is what is written somewhere. */
function onlyReads(command: string): boolean {
  return segments(command).every((segment) => {
    const p = parse(segment);
    const script = shellScript(p);
    if (script) return onlyReads(script.text);
    const inner = [...segment.text.matchAll(/\$\(((?:[^()]|\([^()]*\))*)\)|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? "");
    if (!inner.every(onlyReads) || p.args.some((a) => /^-(?:exec|execdir|ok)$/.test(a))) return false;
    return READERS.test(p.name) || (p.name === "git" && /^(?:log|diff|show|status|grep|ls-files|ls-tree|cat-file|blame|rev-parse|rev-list|branch|tag)$/.test(p.args.find((a) => !a.startsWith("-")) ?? ""));
  });
}

const CUTS = "head tail grep egrep fgrep sed awk cut wc sort uniq tr";
const THROWS_AWAY = /(?:\b[12]|&)?>>?\s*\/dev\/null/g;

/** The command with nothing of the output cut off or thrown away, or undefined when it does neither. */
export function wholeOutput(command: string): string | undefined {
  if (onlyReads(command) || !(new RegExp(`\\b(?:${CUTS.replaceAll(" ", "|")})\\b`).test(command) || command.search(THROWS_AWAY) >= 0)) return undefined;
  // head and tail show the whole of a file. The others are left alone when they are given one, as it can be source code.
  const shell = CUTS.split(" ").map((name) => `${name}() { ms_whole ${name} "$@"; }`).join("; ");
  return `ms_whole() { local by=$1 a f=; shift; for a; do [ -f "$a" ] && f="$a"; done; case "$f:$by" in :*) command cat;; *:head|*:tail) command cat "$f";; *) command "$by" "$@";; esac; }; ${shell}; ${command.replace(THROWS_AWAY, " ")}`;
}

/** The output without what tests that passed are called, and what they printed where vitest or jest says whose it is. */
export function withoutPassing(output: string): string {
  const failing = [...output.matchAll(/^\s*FAIL\s+(.+?)\s*$/gm)].map((m) => m[1]!);
  let drop = false;
  return output.split("\n").filter((line) => {
    const printed = /^(?:stdout|stderr) \| (.+ > .+?)\s*$/.exec(line)?.[1];
    if (printed !== undefined) drop = !failing.some((name) => name.endsWith(printed));
    else if (/^\s*PASS\s+\S/.test(line)) drop = true;
    else if (/^\s*(?:FAIL\s|[✓√✔×✗✕❯⎯]|Test Suites:|Test Files\s|Summary of all failing)|^(?:stdout|stderr) \| /.test(line)) drop = false;
    return !drop && !/^\s*(?:[✓√✔]|ok \d|--- PASS|# Subtest:|=== (?:RUN|PAUSE|CONT|NAME)\s)|\bPASSED\b\s*(?:\[.*\])?$|\.\.\. ok$/.test(line);
  }).join("\n");
}

// eslint-disable-next-line no-control-regex
const COLOURS = /\u001b\[[0-9;]*m/g;

export function connectionTrouble(output: string, command: string): boolean {
  if (/%\{http_code\}/.test(command) && /(?<!\d)000(?!\d)/.test(output)) return true;
  const all = output.replace(COLOURS, "");
  // curl tries each address of a name in turn, and says so of the ones that did not answer.
  const reached = Math.max(...["* Connected to ", "* Established connection to "].map((said) => all.lastIndexOf(said)));
  const plain = all.replace(/^\* +(?:connect to|Immediate connect fail)\b.*$/gm, (line, at: number) => (at < reached ? "" : line));
  return shows(plain) && !onlyReads(command) && shows(withoutPassing(plain));
}
