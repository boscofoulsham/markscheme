// Says whether a command would act on something outside the copy: push, publish, deploy, send. A check may not, since a
// copy of the repository does not help there. The command is read, and so are the scripts of the repository it would
// run: shell, Python, JavaScript, package.json, Makefile and justfile. Nothing is run to find out.
//
// Only what would really be executed counts: a branch of `case "$1"` that is not taken, a function nobody calls, or
// another target of the Makefile does not. A run of tests is never looked into, as tests mock and start servers.
//
// Limits: this catches the ordinary ways and not all of them. A test suite that calls a real service does call it. A
// compiled program, a library with its own names for sending, a tool not listed here, and an address fetched for its
// effect (a GET) are not seen. Where a script depends on something unknown, such as a variable, both ways are assumed.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { isUnder } from "../agents/program.ts";
import { segments, words } from "./shell.ts";

const MAX_BYTES = 256 * 1024;
const MAX_DEPTH = 12;

interface World {
  repo: string;
  /** Folders whose scripts are read: the repository, and any others asked for. */
  roots: string[];
  cwd: string;
  vars: Map<string, string>;
  args: string[];
  /** Shell functions, by name. */
  functions: Map<string, string>;
  /** Files the command itself writes, by full path. */
  written: Map<string, string>;
  /** Folders the command copies, as [from, to]. */
  copied: Array<readonly [string, string]>;
  /** Files being read further up: a script that starts itself is not followed again. */
  open: readonly string[];
  /** Something was started in the background, so a service on this machine can be the proof's own. */
  serves: { yes: boolean };
  budget: { left: number };
  /** True once PATH was changed, when a program written by the command may stand in for a real one. */
  ownPath: { yes: boolean };
}

const read = (world: World, path: string): string | undefined => {
  const own = readAt(world, path);
  if (own !== undefined) return own;
  for (const [from, to] of world.copied) {
    const text = isUnder([to], path) ? readAt(world, join(from, relative(to, path))) : undefined;
    if (text !== undefined) return text;
  }
  return undefined;
};

const readAt = (world: World, path: string): string | undefined => {
  const written = world.written.get(path);
  if (written !== undefined) return written;
  try {
    const info = statSync(path);
    return info.isFile() && info.size <= MAX_BYTES && isUnder(world.roots, path) ? readFileSync(path, "utf8") : undefined;
  } catch {
    return undefined;
  }
};

// ---------------------------------------------------------------------------
// Programs that act on the outside, by their arguments
// ---------------------------------------------------------------------------

const LOCAL = /^(?:localhost|[\w.-]+\.localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[?::1\]?)$/i;

function hostOf(address: string): string {
  return /^(?:[a-z][\w+.-]*:\/\/)?(?:[^/@\s]*@)?(\[[^\]]*\]|[^/:?#\s]*)/i.exec(address)?.[1] ?? "";
}

const portOf = (address: string): number | undefined => {
  const found = /^(?:([a-z][\w+.-]*):\/\/)?(?:[^/@\s]*@)?(?:\[[^\]]*\]|[^/:?#\s]*)(?::([^/?#\s]*))?/i.exec(address);
  if (found?.[2] !== undefined) return /^\d+$/.test(found[2]) ? Number(found[2]) : undefined;
  return found?.[1] === "https" ? 443 : 80;
};

/** Whether something on this machine listens there now, before the command has run. */
function listening(port: number): boolean {
  try {
    const hex = port.toString(16).toUpperCase().padStart(4, "0");
    return ["/proc/net/tcp", "/proc/net/tcp6"].some((file) => existsSync(file) && new RegExp(`^\\s*\\d+: [0-9A-F]+:${hex} \\S+ 0A `, "m").test(readFileSync(file, "utf8"))) || (process.platform !== "linux" && connects(port));
  } catch {
    return connects(port);
  }
}
const connects = (port: number): boolean =>
  spawnSync(process.execPath, ["-e", `require("net").connect(${port},"127.0.0.1").on("connect",()=>process.exit(0)).on("error",()=>process.exit(1))`], { timeout: 2000 }).status === 0;

/** A server that the command starts can only be the one that answers where nothing listens yet. A port that is not written out is taken to be its own. */
const isOwnService = (addresses: readonly string[], starts: boolean): boolean => starts && !addresses.some((a) => { const port = portOf(a); return port !== undefined && listening(port); });

/** The first words that are not options, with the options that take a value left out along with their value. */
function subcommands(args: readonly string[], valued: RegExp = /^$/): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) out.push(arg);
    else if (valued.test(arg)) i++;
  }
  return out;
}

const DRY = /^(?:--dry-?run(?:=(?!none|false).*)?|--check|--help|-h|--version)$/;

/** For each program: the subcommands that write, and what that does. */
const WRITERS: Array<{ programs: RegExp; valued?: RegExp; writes: RegExp; does: string }> = [
  { programs: /^(?:npm|pnpm|yarn|bun)$/, valued: /^(?:--prefix|-C|--dir|--cwd|--filter|-F|-w|--workspace|--registry|--tag|--access|--otp)$/, writes: /^(?:npm )?(?:publish|unpublish|deprecate|owner (?:add|rm)|dist-tag (?:add|rm)|access (?:set|grant|revoke))\b/, does: "publishes" },
  { programs: /^(?:twine|gem|nuget|vsce|ovsx)$/, writes: /^(?:upload|push|publish|yank|unpublish)\b/, does: "publishes" },
  { programs: /^(?:poetry|uv|flit|hatch|maturin|pdm|cargo|dart|flutter|changeset|lerna|deno|jsr|conda|anaconda|composer)$/, writes: /^(?:publish|yank|upload|release|pub publish|owner)\b/, does: "publishes" },
  { programs: /^(?:goreleaser|release-it|semantic-release|np|standard-release)$/, writes: /^(?!(?:check|build|init)\b)/, does: "publishes" },
  { programs: /^(?:mvn|mvnw|gradle|gradlew|sbt)$/, writes: /(?:^|[\s:])(?:deploy|release:perform|publish(?!ToMavenLocal)\w*|uploadArchives|jib|bootBuildImage --publish)\b/, does: "publishes" },
  { programs: /^dotnet$/, writes: /^nuget (?:push|delete)\b/, does: "publishes" },
  { programs: /^mix$/, writes: /^hex\.publish\b/, does: "publishes" },
  { programs: /^(?:docker|podman|nerdctl|buildah)$/, writes: /^(?:push|login|(?:image|compose|manifest|stack|service) (?:push|deploy|update|create|rm))\b/, does: "writes to a registry or a cluster" },
  { programs: /^(?:skopeo|crane|oras|cosign)$/, writes: /^(?:copy|sync|delete|push|cp|append|mutate|tag|sign|attach)\b/, does: "writes to a registry" },
  { programs: /^(?:kubectl|oc|k)$/, valued: /^(?:-n|--namespace|--context|--kubeconfig|--cluster|-f|--filename|-l|-o)$/, writes: /^(?:apply|create|delete|patch|replace|scale|autoscale|edit|label|annotate|expose|run|exec|cp|drain|cordon|uncordon|taint|set|debug|rollout (?:restart|undo|pause|resume))\b/, does: "changes a cluster" },
  { programs: /^helm$/, writes: /^(?:install|upgrade|uninstall|delete|rollback|push)\b/, does: "changes a cluster" },
  { programs: /^(?:helmfile|skaffold|argocd|flux|kustomize)$/, writes: /^(?:apply|sync|destroy|run|deploy|delete|app (?:sync|create|delete|set)|reconcile|bootstrap)\b/, does: "changes a cluster" },
  { programs: /^(?:terraform|tofu|terragrunt)$/, writes: /^(?:apply|destroy|import|taint|untaint|run-all (?:apply|destroy)|state (?:rm|mv|push))\b/, does: "changes infrastructure" },
  { programs: /^(?:pulumi|cdk|cdktf|sam|serverless|sls|eb|copilot|sst|amplify|ampx)$/, writes: /^(?:up|update|destroy|deploy|remove|bootstrap|cancel|import|create|terminate|setenv|push|publish|env deploy|svc deploy)\b/, does: "changes infrastructure" },
  { programs: /^(?:fly|flyctl)$/, valued: /^(?:-a|--app|-c|--config)$/, writes: /^(?:deploy|launch|scale (?!show)|secrets (?!list)|ssh|proxy|(?:apps|machines?|volumes|ips|certs|postgres|redis|storage) (?!list|show|status|info))/, does: "changes a hosted service" },
  { programs: /^(?:vercel|vc)$/, valued: /^(?:--scope|--token|-t|--cwd|-A|--local-config)$/, writes: /^(?!(?:build|dev|ls|list|inspect|logs?|whoami|help|env (?:ls|list)|pull|link|teams|projects? ls)\b)/, does: "deploys" },
  { programs: /^(?:netlify|ntl)$/, writes: /^(?:deploy|env:set|env:unset|sites:(?:create|delete)|api)\b/, does: "deploys" },
  { programs: /^wrangler$/, writes: /^(?:deploy|publish|delete|rollback|secret (?:put|delete|bulk)|pages (?:deploy|publish)|versions (?:upload|deploy)|triggers|(?:kv|r2|queues|d1) .*\b(?:put|delete|create|send))\b/, does: "deploys" },
  { programs: /^(?:firebase|surge|now|railway|render|doctl|scalingo|clever|gh-pages|supabase|convex|eas|expo)$/, writes: /^(?:$|deploy|up\b|publish|submit|update|hosting:|functions:(?:delete|config:set)|functions deploy|db push|secrets set|(?:apps|compute|kubernetes|databases) \S*\s?(?:create|delete|update)|-)/, does: "deploys" },
  { programs: /^heroku$/, valued: /^(?:-a|--app|-r|--remote)$/, writes: /^(?:run|config:(?:set|unset)|ps:\S+|restart|releases:rollback|container:(?:push|release)|addons:(?:create|destroy)|apps:(?:create|destroy)|create|destroy|maintenance:\S+|pg:(?!info|psql$)\S+|pipelines:promote)\b/, does: "changes a hosted service" },
  { programs: /^(?:gcloud|az|bq|ibmcloud|oci)$/, writes: /(?:^|\s)(?:deploy|create|delete|update|set|add|remove|submit|import|export|copy|cp|mv|rm|mk|load|insert|start|stop|restart|ssh|scp|rsync|publish|patch|resize|enable|disable|invoke|execute|call|add-iam-policy-binding|up)(?:\s|$)/, does: "changes a cloud account" },
  { programs: /^gsutil$/, writes: /^(?:cp|mv|rm|rsync|mb|rb|acl|iam|setmeta|defacl|web|notification)\b/, does: "changes a cloud account" },
  { programs: /^aws$/, valued: /^--(?:profile|region|endpoint-url|output|query)$/, writes: /^(?:s3 (?!ls\b|presign\b)|(?!s3 |configure\b|help\b|sso\b)\S+ (?!(?:get|list|describe|head|scan|query|filter|lookup|batch-get|search|validate|tail|estimate|help|wait|simulate)\b)\S)/, does: "changes a cloud account" },
  { programs: /^(?:gh|glab|hub|tea)$/, valued: /^(?:-R|--repo)$/, writes: /^(?:(?:pr|mr|issue|release|repo|gist|label|workflow|run|cache|project|secret|variable|ssh-key|gpg-key|ruleset|codespace|ci|variable|snippet) (?:create|new|merge|close|reopen|comment|note|edit|update|review|approve|ready|delete|upload|rename|archive|unarchive|fork|sync|transfer|lock|unlock|pin|unpin|run|enable|disable|cancel|rerun|retry|trigger|set|remove|add|import|item-\w+)|push|release create|pull-request|fork)\b/, does: "writes to a repository host" },
  { programs: /^(?:cap|fab|dep|kamal|caprover|dokku|waypoint|nomad|ecs-cli|ecs-deploy)$/, writes: /(?:^|\s)\S*(?:deploy|setup|redeploy|rollback|push|job run|run|up)\b/, does: "deploys" },
];

const SENDS_MAIL = /^(?:mail|mailx|s-nail|sendmail|mutt|neomutt|msmtp|swaks|ses-send)$/;
const REMOTE_SHELL = /^(?:ssh|sftp|ftp|lftp|telnet|mosh|autossh)$/;

/** Whether one web request sends something, and to whom. */
function webRequest(name: string, args: readonly string[]): { sends: boolean; addresses: string[] } {
  let sends = false;
  let get = false;
  const addresses: string[] = [];
  if (name === "wget") {
    sends = args.some((a, i) => /^--(?:post|body)-(?:data|file)/.test(a) || /^--method=(?!GET|HEAD)/i.test(a) || (a === "--method" && !/^(?:GET|HEAD)$/i.test(args[i + 1] ?? "")));
    addresses.push(...args.filter((a, i) => !a.startsWith("-") && !/^-(?:[OoPU]|-method|-post-data|-header)$/.test(args[i - 1] ?? "")));
  } else if (name === "curl") {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const long = /^--([\w-]+)(?:=(.*))?$/s.exec(arg);
      if (long) {
        const option = long[1]!;
        const value = (): string => long[2] ?? args[++i] ?? "";
        if (option === "get") get = true;
        else if (option === "request") { if (!/^(?:GET|HEAD|OPTIONS)$/i.test(value())) sends = true; }
        else if (/^(?:data(?:-\w+)*|json|form(?:-string)?|upload-file|mail-rcpt|mail-from|quote)$/.test(option)) { value(); sends = true; }
        else if (option === "url") addresses.push(value());
        else if (/^(?:header|output|user|noproxy|proxy|max-time|connect-timeout|retry|retry-delay|write-out|cookie|cookie-jar|cacert|cert|key|resolve|user-agent|referer|config|range|limit-rate|unix-socket|interface|dump-header|output-dir|oauth2-bearer|connect-to|url-query|stderr|trace|trace-ascii)$/.test(option)) value();
      } else if (/^-\w/.test(arg)) {
        // Short options run together, and the first that takes a value takes the rest: -sSfd @file, -XPOST.
        for (let at = 1; at < arg.length; at++) {
          const letter = arg[at]!;
          if (letter === "G") get = true;
          if (!/[XdFTHoumwxbcAeKrEyYQtzDCPU]/.test(letter)) continue;
          const value = arg.slice(at + 1) || (args[++i] ?? "");
          if (/[dFTQ]/.test(letter) || (letter === "X" && !/^(?:GET|HEAD|OPTIONS)$/i.test(value))) sends = true;
          break;
        }
      } else addresses.push(arg);
    }
    if (get) sends = false;
  } else {
    // httpie and xh: a method first, or data after the address.
    const plain = args.filter((a) => !a.startsWith("-"));
    const method = /^[A-Z]+$/.test(plain[0] ?? "") ? plain.shift()! : undefined;
    sends = method === undefined ? plain.slice(1).some((a) => /^[\w.-]+(?::?=|@)/.test(a) && !/==/.test(a)) : !/^(?:GET|HEAD|OPTIONS)$/.test(method);
    addresses.push(...plain.slice(0, 1));
  }
  return { sends, addresses };
}

function gitWrites(args: readonly string[], whole: string): boolean {
  let at = 0;
  while (at < args.length && args[at]!.startsWith("-")) at += /^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path)$/.test(args[at]!) ? 2 : 1;
  const [what = "", ...rest] = args.slice(at);
  if (rest.some((a) => a === "--dry-run" || a === "--help" || a === "-h" || (a === "-n" && what === "push"))) return false;
  if (what === "push") {
    // To a repository the command makes itself, in a test of a release script for example.
    const made = [...whole.matchAll(/\bgit\b[^\n;|&]*\b(?:init|clone)\b[^\n;|&]*--(?:bare|mirror)\b[^\n;|&]*/g)].flatMap((m) => words(m[0]).map((w) => w.value));
    const to = rest.find((a) => !a.startsWith("-"));
    return to === undefined || !made.includes(to);
  }
  return what === "send-email" || (what === "svn" && rest[0] === "dcommit") || (/^(?:lfs|subtree|p4)$/.test(what) && /^(?:push|submit)$/.test(rest[0] ?? ""));
}

/** What a program that is not a script of the repository does to the outside, or undefined. */
function programWrites(name: string, args: readonly string[], world: World, whole: string): string | undefined {
  if (name === "git") return gitWrites(args, whole) ? "writes to a remote repository" : undefined;
  if (/^(?:curl|wget|http|https|xh|xhs)$/.test(name)) {
    const { sends, addresses } = webRequest(name, args);
    if (!sends) return undefined;
    if (addresses.length > 0 && addresses.every((a) => LOCAL.test(hostOf(a)))) return isOwnService(addresses, world.serves.yes) ? undefined : "sends data to a service on this machine that the command did not start";
    return "sends data";
  }
  if (SENDS_MAIL.test(name)) return args.some((a) => DRY.test(a)) || (/^(?:mail|mailx)$/.test(name) && args.length === 0) ? undefined : "sends mail";
  if (REMOTE_SHELL.test(name)) return args.length === 0 || /^-[VGQh]$/.test(args[0]!) ? undefined : "connects to another machine";
  if (name === "scp" || name === "rsync") return args.some((a) => (!a.startsWith("-") && /^[^/\s]+:/.test(a)) || a.startsWith("rsync://")) && !args.some((a) => DRY.test(a) || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a)) ? "copies to or from another machine" : undefined;
  if (name === "rclone") return /^(?:copy|sync|move|delete|purge|copyto|moveto|mkdir|rcat)$/.test(subcommands(args)[0] ?? "") && !args.some((a) => DRY.test(a)) ? "writes to a remote store" : undefined;
  if (name === "ansible-playbook" || name === "ansible") return args.some((a) => DRY.test(a) || /^--(?:syntax-check|list-)/.test(a)) ? undefined : "changes other machines";
  if (/^(?:psql|mysql|mariadb|mongosh|redis-cli)$/.test(name)) {
    const host = args.flatMap((a, i) => (/^(?:-h|--host)$/.test(a) ? [args[i + 1] ?? ""] : /^--host=|^\w+:\/\//.test(a) ? [hostOf(a.replace(/^--host=/, ""))] : []))[0];
    return host && !LOCAL.test(host) && /\b(?:insert|update|delete|drop|alter|create|truncate|flushall|set|del)\b/i.test(args.join(" ")) ? "changes a database on another machine" : undefined;
  }
  if (args.some((a) => DRY.test(a))) return undefined;
  if ((name === "docker" || name === "podman") && /\bbuild\b/.test(args.join(" ")) && args.some((a) => a === "--push" || /type=registry/.test(a))) return "writes to a registry";
  if (name === "gh" || name === "glab") {
    const [first] = subcommands(args, /^(?:-R|--repo)$/);
    if (first === "api") {
      const method = args.flatMap((a, i) => (a === "-X" || a === "--method" ? [args[i + 1] ?? ""] : /^(?:-X|--method=)(.+)$/.exec(a)?.slice(1) ?? []))[0];
      const graphql = args.includes("graphql");
      const data = args.some((a) => /^(?:-[fF]|--(?:raw-)?field|--input)(?:=|$)/.test(a));
      return graphql ? (/\bmutation\b/.test(args.join(" ")) ? "writes to a repository host" : undefined) : method === undefined ? (data ? "writes to a repository host" : undefined) : /^(?:GET|HEAD)$/i.test(method) ? undefined : "writes to a repository host";
    }
  }
  if (name === "aws" && args.some((a) => /^--(?:dry-?run|generate-cli-skeleton)$/.test(a))) return undefined;
  for (const writer of WRITERS) {
    if (writer.programs.test(name) && writer.writes.test(subcommands(args, writer.valued).join(" "))) return writer.does;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Code in other languages
// ---------------------------------------------------------------------------

const NETWORK_SENDS: Array<[RegExp, string]> = [
  [/\b(?:requests|httpx|axios|got|ky|superagent|needle)\s*\.\s*(?:post|put|patch|delete)\s*\(/i, "sends data"],
  [/\.\s*(?:post|put|patch|delete)\s*\(\s*(?:[rf]?["'`]https?:|\w*(?:url|URL|endpoint|webhook)\b)/, "sends data"],
  [/\bmethod\s*[:=]\s*["'`](?:POST|PUT|PATCH|DELETE)["'`]/i, "sends data"],
  [/\b(?:urlopen|Request)\s*\([^\n]*\bdata\s*=/, "sends data"],
  [/\bhttp\.Post(?:Form)?\s*\(|\bNewRequest\w*\([^)\n]*(?:"(?:POST|PUT|PATCH|DELETE)"|Method(?:Post|Put|Patch|Delete))/, "sends data"],
  [/\bNet::HTTP(?:\.post|::Post)|\bsendBeacon\s*\(/, "sends data"],
  [/\bsmtplib\.SMTP|\bsmtp\.SendMail\b|\.sendMail\s*\(|\bsgMail\b.*\.send\b|\.emails\.send\s*\(|\bsend_mail\s*\(/, "sends mail"],
  [/\bchat_?[pP]ostMessage\b|\bchat\.postMessage\b|\.messages\.create\s*\(/, "sends a message"],
  [/\.(?:put_object|upload_file|upload_fileobj|delete_object|send_email|send_message|publish_batch)\s*\(|\bnew\s+(?:Put|Delete|Send|Publish|Update|Create|Invoke)\w*Command\s*\(/, "changes a cloud account"],
  [/\bstripe\.\w+(?:\.\w+)*\.(?:create|update|del|cancel|capture|confirm)\s*\(/i, "acts on a payment service"],
  [/\bparamiko\b|\bftplib\b|\bfabric\b.*Connection\s*\(/, "connects to another machine"],
];
/** A stand-in for the network, so that nothing leaves. */
const STANDS_IN = /\b(?:mock|MagicMock|monkeypatch|nock|msw|responses|requests_mock|respx|sinon|fetchMock|TestClient|test_client|supertest|httptest|MockTransport|MockAgent|vi|jest)\b|\b(?:urlopen|build_opener|post|fetch|sendMail|SMTP|request|send)\s*=\s*(?:lambda|fake|async|function|\(|\w+\s*=>)/i;
const STARTS_SERVER = /\bcreateServer\s*\(|\.listen\s*\(|\bserve_forever\b|\bHTTPServer\s*\(|\buvicorn\.run|\bapp\.run\s*\(|\bListenAndServe\b|\bBun\.serve|\bDeno\.serve/;
const RUNS_COMMANDS = /\b(?:system|popen|run|call|check_call|check_output|Popen|exec|execSync|execFile|execFileSync|execa|execaSync|spawn|spawnSync|Command|shell_exec|passthru)\s*\(|\$\s*`/g;

type Language = "python" | "js" | "go" | "other";

/** The place just after the bracket that closes the one at `open`, with strings and comments passed over. */
function closing(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\") i++;
    else if (c === '"' || c === "'" || c === "`") {
      for (i++; i < text.length && text[i] !== c && !(c !== "`" && text[i] === "\n"); i++) if (text[i] === "\\") i++;
    } else if (c === "/" && text[i + 1] === "/") while (i < text.length && text[i] !== "\n") i++;
    else if (c === "/" && text[i + 1] === "*") i = Math.max(i, text.indexOf("*/", i));
    else if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") {
      if (--depth === 0) return i + 1;
    }
  }
  return text.length;
}

/** A file as what runs when it is loaded, and what runs only when somebody calls it. */
function parts(text: string, language: Language, main: boolean): { runs: string; defined: Map<string, string> } {
  const defined = new Map<string, string>();
  const define = (name: string, body: string): void => void defined.set(name, `${defined.get(name) ?? ""}\n${body}`);
  if (language === "python") {
    const runs: string[] = [];
    let name: string | undefined;
    let held: string[] = [];
    const flush = (): void => {
      if (name === undefined) runs.push(...held);
      else if (name !== "") define(name, held.join("\n"));
      held = [];
    };
    for (const line of text.replace(/^\s*#.*$/gm, "").split("\n")) {
      if (/^\S/.test(line) && !/^[)\]}]/.test(line)) {
        flush();
        name = /^(?:async\s+)?(?:def|class)\s+(\w+)/.exec(line)?.[1] ?? (/^if\s+__name__\b/.test(line) && !main ? "" : undefined);
      }
      held.push(line);
    }
    flush();
    return { runs: runs.join("\n"), defined };
  }
  if (language === "other") return { runs: text, defined };
  let runs = "";
  let at = 0;
  const pattern = language === "go" ? /^func\s+(?:\([^)]*\)\s*)?(\w+)\s*(?=\()/gm : /(?:\bfunction\s*\*?\s*(\w+)\s*(?=\()|\b(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?(?=(?:\([^()]*(?:\([^()]*\)[^()]*)*\)|\w+)\s*(?::[^=\n]+)?=>|function\b)|\bclass\s+(\w+)[^{]*(?=\{))/g;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const start = match.index;
    let brace = pattern.lastIndex;
    if (text[brace] === "(") brace = closing(text, brace);
    const arrow = match[2] === undefined ? -1 : text.indexOf("=>", pattern.lastIndex);
    if (arrow >= 0) brace = arrow + 2;
    // A body with no braces ends with its line; one with a type before the brace is on the same line.
    const line = text.indexOf("\n", brace) < 0 ? text.length : text.indexOf("\n", brace);
    const open = text.indexOf("{", brace);
    const end = open >= 0 && open < line ? closing(text, open) : line;
    runs += text.slice(at, start);
    define(match[1] ?? match[2] ?? match[3]!, text.slice(brace, end));
    at = pattern.lastIndex = Math.max(end, pattern.lastIndex);
  }
  runs += text.slice(at);
  return { runs: language === "go" ? `${runs}\nmain()` : runs, defined };
}

const SCRIPT_EXTENSIONS = ["", ".js", ".mjs", ".cjs", ".ts", ".mts", ".tsx", "/index.js", "/index.ts", "/index.mjs"];

/** Files of the repository that code loads. */
function loads(code: string, language: Language, dir: string, world: World): string[] {
  const at = (paths: string[]): string[] => paths.filter((p) => read(world, p) !== undefined).slice(0, 1);
  const found: string[] = [];
  if (language === "python") {
    const names = [...code.matchAll(/^\s*from\s+([\w.]+)\s+import\s+([^\n#]+)|(?:^|[;\n])\s*import\s+([\w., \t]+)/g), ...code.matchAll(/^\s*from\s+([\w.]+)\s+import\s+([^\n#]+)/gm)].flatMap((m) =>
      m[1] ? [m[1], ...(m[2] ?? "").split(",").map((n) => `${m[1]}.${n.trim().split(/\s/)[0]}`)] : (m[3] ?? "").split(",").map((n) => n.trim().split(/\s/)[0]!));
    for (const name of new Set(names)) {
      const path = name.replace(/^\.+/, "").replaceAll(".", "/");
      if (path) found.push(...at([dir, world.cwd, world.repo, join(world.repo, "src")].flatMap((root) => [join(root, `${path}.py`), join(root, path, "__init__.py")])));
    }
  } else if (language === "js") {
    for (const m of code.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`](\.[^"'`]+)["'`]/g)) found.push(...at(SCRIPT_EXTENSIONS.map((end) => join(dir, m[1]!.replace(/\.js$/, "")) + end).concat(join(dir, m[1]!))));
  }
  // Loaded by its path: exec(open("x.py").read()), runpy, importlib.
  if (/\bexec\s*\(|run_path|importlib|__import__|\beval\s*\(/.test(code)) {
    for (const m of code.matchAll(/["'`]([\w./-]+)["'`]/g)) found.push(...at([resolve(world.cwd, m[1]!), resolve(world.cwd, `${m[1]}.py`)]));
  }
  return found;
}

const languageOf = (path: string): Language => (path.endsWith(".py") ? "python" : /\.[cm]?[jt]sx?$/.test(path) ? "js" : path.endsWith(".go") ? "go" : "other");
const IS_TEST = /(?:^|[/._-])(?:tests?|specs?|__tests__)(?=[/._-]|$)/i;

/** What code would do to the outside when it is run: what it does as it loads, and the functions that leads to. */
function codeWrites(code: string, language: Language, dir: string, world: World, asked: readonly string[], main = true): string | undefined {
  const first = parts(code, language, main);
  const defined = first.defined;
  let runs = first.runs;
  const seen = new Set<string>();
  const queue = loads(code, language, dir, world);
  while (queue.length > 0 && seen.size < 60) {
    const path = queue.shift()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = read(world, path)!;
    const part = parts(text, languageOf(path), false);
    runs += `\n${part.runs}`;
    for (const [name, body] of part.defined) defined.set(name, `${defined.get(name) ?? ""}\n${body}`);
    queue.push(...loads(text, languageOf(path), dirname(path), world));
  }
  // Names in an import or an export are not calls.
  const plain = (text: string): string => text.replace(/^\s*(?:from\s+\S+\s+)?import\b.*$|\bimport\s*\{[^}]*\}|\bexport\s*\{[^}]*\}|\brequire\s*\(/gm, "");
  let calls = plain(runs);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, body] of defined) {
      if (!new RegExp(`(?<![\\w$])${name.replaceAll("$", "\\$")}(?![\\w$])`).test(calls)) continue;
      runs += `\n${body}`;
      calls += `\n${body}`;
      defined.delete(name);
      grew = true;
    }
  }
  if (STANDS_IN.test(runs)) return undefined;
  // A rehearsal that the script knows about.
  if (asked.some((a) => DRY.test(a) && (a === "-h" || a === "--help" ? /argparse|click|typer|commander|yargs|--help/ : new RegExp(a.replace(/^--/, "").replaceAll("-", "[-_]?"), "i")).test(`${code}\n${runs}`))) return undefined;

  for (const m of runs.matchAll(RUNS_COMMANDS)) {
    const from = m.index + m[0].length;
    const inside = m[0].endsWith("`") ? runs.slice(from, runs.indexOf("`", from)) : runs.slice(from, closing(runs, from - 1) - 1);
    const strings = [...inside.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g)].map((s) => s[2]!);
    // One string is a line for the shell, and several are the words of one command.
    const itself = /\bsys\.executable\b/.test(inside) ? ["python3"] : /\bprocess\.(?:execPath|argv0|argv\[0\])/.test(inside) ? ["node"] : [];
    const line = itself.length > 0 ? [...itself, ...strings].map((s) => `'${s}'`).join(" ") : m[0].endsWith("`") ? inside : /^\s*["'`]/.test(inside) && strings.length > 0 && /\s/.test(strings[0]!) ? strings[0]! : strings.map((s) => `'${s}'`).join(" ");
    const why = line && shell(line, { ...world, args: [], functions: new Map() });
    if (why) return why;
  }
  const what = NETWORK_SENDS.find(([pattern]) => pattern.test(runs));
  if (!what) return undefined;
  const addresses = [...runs.matchAll(/["'`](https?:\/\/[^/"'`\s?#]+)/g)].map((m) => m[1]!);
  const hosts = addresses.map(hostOf).filter((host) => !/(?:^|\.)(?:w3\.org|json-schema\.org|schema\.org)$/.test(host));
  if (hosts.every((host) => LOCAL.test(host))) {
    if (isOwnService(addresses, world.serves.yes || STARTS_SERVER.test(runs))) return undefined;
    if (hosts.length > 0) return `${what[1]} to a service on this machine that the command did not start`;
  }
  return what[1];
}

// ---------------------------------------------------------------------------
// Following a command
// ---------------------------------------------------------------------------

const inFile = (world: World, path: string): World => ({ ...world, open: [...world.open, path] });
const shownPath = (world: World, path: string): string => (path.startsWith(`${world.repo}/`) ? path.slice(world.repo.length + 1) : basename(path));
const within = (where: string, why: string | undefined): string | undefined => (why === undefined ? undefined : /^[^"]*: "|^\S+(?: script "[^"]*"| target "[^"]*")? > /.test(why) ? `${where} > ${why}` : why.startsWith('"') ? `${where}: ${why}` : `${where} ${why}`);

/** Runs a file of the repository, by its first line or its name. */
function script(path: string, args: readonly string[], world: World, as?: "shell" | Language): string | undefined {
  if (world.open.includes(path) || world.open.length > MAX_DEPTH) return undefined;
  const text = read(world, path);
  if (text === undefined || text.includes("\0")) return undefined;
  const first = /^#!.*/.exec(text)?.[0] ?? "";
  const kind = as ?? (/\b(?:ba|da|z|k)?sh\b/.test(first) || /\.(?:ba|z)?sh$/.test(path) ? "shell" : /python/.test(first) ? "python" : /node|deno|bun|tsx/.test(first) ? "js" : first || /\.\w+$/.test(path) ? languageOf(path) : "shell");
  const next = inFile(world, path);
  if (kind === "shell") return within(shownPath(world, path), shell(text, { ...next, args: [path, ...args], functions: new Map(world.functions), vars: new Map(world.vars) }));
  if (IS_TEST.test(shownPath(world, path))) return undefined;
  return within(shownPath(world, path), codeWrites(text, kind, dirname(path), next, args));
}

function packageScript(name: string, args: readonly string[], dir: string, world: World): string | undefined {
  let at = dir;
  while (read(world, join(at, "package.json")) === undefined && at !== world.repo && at !== dirname(at)) at = dirname(at);
  let scripts: Record<string, unknown>;
  try {
    scripts = (JSON.parse(read(world, join(at, "package.json")) ?? "{}") as { scripts?: Record<string, unknown> }).scripts ?? {};
  } catch {
    return undefined;
  }
  const mark = `${at}/package.json#${name}`;
  if (world.open.includes(mark)) return undefined;
  for (const [key, extra] of [[`pre${name}`, ""], [name, args.map((a) => ` '${a.replaceAll("'", "'\\''")}'`).join("")], [`post${name}`, ""]] as const) {
    const line = Object.hasOwn(scripts, key) ? scripts[key] : undefined;
    if (typeof line !== "string") continue;
    const why = within(`package.json script "${key}"`, shell(line + extra, { ...inFile(world, mark), cwd: at, vars: new Map(world.vars), args: [] }));
    if (why) return why;
  }
  return undefined;
}

/** The recipes of make or just that asking for these targets runs, in order. */
function recipe(file: string, wanted: readonly string[], world: World, just: boolean): string | undefined {
  const text = read(world, file);
  const mark = `${file}#${wanted.join(" ")}`;
  if (text === undefined || world.open.includes(mark) || world.open.length > MAX_DEPTH) return undefined;
  const vars = new Map<string, string>();
  const targets = new Map<string, { needs: string[]; lines: string[] }>();
  let current: { needs: string[]; lines: string[] }[] = [];
  let first: string | undefined;
  const fill = (line: string): string => line.replace(/\$[({]([\w.-]+)[)}]|\{\{\s*(\w+)\s*\}\}/g, (all, a: string | undefined, b: string | undefined) => (a === "MAKE" ? "make" : (vars.get((a ?? b)!) ?? all)));
  for (const line of text.replace(/\\\r?\n[ \t]*/g, " ").split(/\r?\n/)) {
    if (/^(?:\t| {2,})\s*\S/.test(line) && current.length > 0) {
      for (const target of current) target.lines.push(fill(line.trim().replace(/^[@+-]+/, "")));
      continue;
    }
    const set = /^(?:export\s+)?([\w.-]+)\s*(?:::?|\?|\+)?=\s*(.*)$/.exec(line);
    if (set) vars.set(set[1]!, fill(set[2]!.replace(/^(["'])(.*)\1$/, "$2")));
    const rule = set ? null : /^([^\s#:][^:#=]*?)\s*::?(?!=)\s*([^#]*)/.exec(line);
    if (!rule) continue;
    const [before, inline] = rule[2]!.split(/;(.*)/s);
    current = fill(rule[1]!).split(/\s+/).slice(0, just ? 1 : undefined).map((name) => {
      const target = targets.get(name) ?? { needs: [], lines: [] };
      target.needs.push(...fill(before!).split(/\s+/).filter((n) => n !== "" && n !== "|"));
      if (inline) target.lines.push(fill(inline.trim()));
      targets.set(name, target);
      if (first === undefined && !name.startsWith(".")) first = name;
      return target;
    });
  }
  const done = new Set<string>();
  const run = (name: string): string | undefined => {
    if (done.has(name)) return undefined;
    done.add(name);
    const target = targets.get(name);
    for (const need of target?.needs ?? []) {
      const why = run(need);
      if (why) return why;
    }
    // Make has already turned $$ into $.
    return target && within(`${basename(file)} target "${name}"`, shell(target.lines.map((l) => l.replaceAll("$$", "$")).join("\n"), { ...inFile(world, mark), cwd: dirname(file), vars: new Map(world.vars), args: [] }));
  };
  for (const name of wanted.length > 0 ? wanted : first === undefined ? [] : [first]) {
    const why = run(name);
    if (why) return why;
  }
  return undefined;
}

const RUNS_TESTS = /^(?:pytest|py\.test|unittest|nose2?|vitest|jest|mocha|ava|tap|cypress|playwright|tox|nox|rspec|phpunit|tsc|eslint|ruff|mypy|bats|cucumber|behave)$/;
/** Programs that start another, with those of their options that take a value. */
const STARTERS: Array<{ name: RegExp; valued?: RegExp; skip?: number }> = [
  { name: /^(?:sudo|doas)$/, valued: /^-[ughpCrt]$/ },
  { name: /^env$/, valued: /^-[uCS]$/ },
  { name: /^(?:timeout|gtimeout)$/, valued: /^(?:-[ks]|--signal|--kill-after)$/, skip: 1 },
  { name: /^(?:nice|ionice)$/, valued: /^-[ncp]$/ },
  { name: /^(?:nohup|time|command|exec|builtin|setsid|stdbuf|unbuffer|cross-env|dotenv|faketime|ltrace|strace)$/, valued: /^-[oe]$/ },
  { name: /^xargs$/, valued: /^-[nLIPsadE]$/ },
  { name: /^(?:npx|bunx|pnpx)$/, valued: /^(?:-p|--package|-c)$/ },
];

/** One simple command, its words already expanded. */
function command(argv: readonly string[], world: World, whole: string, stdin: string | undefined): string | undefined {
  const [called, ...args] = argv;
  if (!called) return undefined;
  const name = basename(called);
  const follow = (rest: readonly string[], from = world): string | undefined => command(rest, from, whole, stdin);
  const own = world.functions.get(called);
  if (own !== undefined) {
    const functions = new Map(world.functions);
    functions.delete(called);
    return shell(own, { ...world, functions, args: [world.args[0] ?? "", ...args] });
  }
  if (world.ownPath.yes && !called.includes("/")) {
    const standIn = [...world.written.keys()].find((path) => basename(path) === name);
    if (standIn) return script(standIn, args, world);
  }

  const starter = STARTERS.find((s) => s.name.test(name));
  if (starter) {
    let at = 0;
    while (at < args.length && (args[at]!.startsWith("-") || /^[A-Za-z_]\w*=/.test(args[at]!))) at += starter.valued?.test(args[at]!) ? 2 : 1;
    return follow(args.slice(at + (starter.skip ?? 0)));
  }
  if (name === "find") return args.flatMap((a, i) => (/^-(?:exec|execdir|ok)$/.test(a) ? [follow(args.slice(i + 1))] : [])).find(Boolean);
  if (name === "eval") return shell(args.join(" "), world);
  if (/^(?:poetry|uv|pipenv|pdm|hatch|rye|bundle|dotenvx|doppler|op)$/.test(name) && /^(?:run|exec)$/.test(args[0] ?? "")) {
    const rest = args.slice(1);
    while (rest[0]?.startsWith("-")) rest.shift();
    return follow(rest);
  }
  if (/^(?:concurrently|npm-run-all|run-s|run-p)$/.test(name)) return args.filter((a) => !a.startsWith("-")).map((a) => (name === "concurrently" && !/^npm:/.test(a) ? shell(a, world) : packageScript(a.replace(/^npm:/, ""), [], world.cwd, world))).find(Boolean);

  if (/^(?:ba|da|z|k)?sh$/.test(name)) {
    let at = 0;
    let options = "";
    while (at < args.length && /^[-+]/.test(args[at]!)) {
      options += args[at];
      at += /^[-+]o$/.test(args[at]!) ? 2 : 1;
    }
    if (/-[a-z]*n/.test(options.replace(/--\w+/g, ""))) return undefined;
    const own: World = { ...world, functions: new Map(world.functions), vars: new Map(world.vars) };
    if (/-[a-z]*c/.test(options.replace(/--\w+/g, ""))) return shell(args[at] ?? "", { ...own, args: args.slice(at + 1) });
    if (args[at] !== undefined && args[at] !== "-") return script(resolve(world.cwd, args[at]!), args.slice(at + 1), world, "shell");
    return stdin === undefined ? undefined : shell(stdin, { ...own, args: [] });
  }
  if (name === "source" || name === ".") {
    const path = resolve(world.cwd, args[0] ?? "");
    const text = read(world, path);
    if (text === undefined || world.open.includes(path) || world.open.length > MAX_DEPTH) return undefined;
    return within(shownPath(world, path), shell(text, { ...inFile(world, path), args: args.length > 1 ? [world.args[0] ?? "", ...args.slice(1)] : world.args }));
  }
  if (called.includes("/") && read(world, resolve(world.cwd, called)) !== undefined && !/(?:^|\/)(?:node_modules|\.?venv|bin)\//.test(called)) return script(resolve(world.cwd, called), args, world);

  if (/^(?:python|pypy)[\d.]*$/.test(name)) {
    const at = args.findIndex((a) => !/^-(?!c$|m$)./.test(a));
    const what = args[at];
    if (at < 0 || what === "-") return stdin === undefined ? undefined : codeWrites(stdin, "python", world.cwd, world, args);
    if (what === "-c") return codeWrites(args[at + 1] ?? "", "python", world.cwd, world, args.slice(at + 2));
    if (what === "-m") {
      const path = resolve(world.cwd, (args[at + 1] ?? "").replaceAll(".", "/"));
      const file = [`${path}.py`, `${path}/__main__.py`].find((p) => read(world, p) !== undefined);
      return file ? script(file, args.slice(at + 2), world, "python") : follow(args.slice(at + 1));
    }
    if (basename(what!) === "setup.py" && args.includes("upload")) return `"${argv.join(" ")}" publishes`;
    return script(resolve(world.cwd, what!), args.slice(at + 1), world, "python");
  }
  if (/^(?:node|nodejs|tsx|ts-node|bun|deno|esno|jiti)$/.test(name)) {
    if (args.some((a) => /^(?:--test|--check|-c|-v|--version)$/.test(a)) || (/^(?:bun|deno)$/.test(name) && args[0] === "test")) return undefined;
    const rest = /^(?:bun|deno)$/.test(name) && args[0] === "run" ? args.slice(1) : args;
    const code = rest.findIndex((a) => /^(?:-[pe]{1,2}|--eval|--print)$/.test(a));
    if (code >= 0) return codeWrites(rest[code + 1] ?? "", "js", world.cwd, world, rest.slice(code + 2));
    let at = 0;
    while (at < rest.length && rest[at]!.startsWith("-") && rest[at] !== "-") at += /^(?:-r|--require|--import|--loader|--conditions|-C)$/.test(rest[at]!) ? 2 : 1;
    const file = rest[at] === undefined ? undefined : SCRIPT_EXTENSIONS.map((end) => resolve(world.cwd, rest[at]!) + end).find((p) => read(world, p) !== undefined);
    if (file) return script(file, rest.slice(at + 1), world, "js");
    if (stdin !== undefined && (rest[at] === undefined || rest[at] === "-")) return codeWrites(stdin, "js", world.cwd, world, []);
    if (name !== "bun") return programWritesHere(name, args, world, whole, argv);
  }
  if (/^(?:ruby|perl|php|Rscript|lua)$/.test(name)) {
    const code = args.findIndex((a) => /^-[a-z]*[er]$/.test(a));
    if (code >= 0) return codeWrites(args[code + 1] ?? "", "other", world.cwd, world, args);
    const file = args.find((a) => !a.startsWith("-"));
    return file === undefined ? undefined : script(resolve(world.cwd, file), args, world);
  }
  if (name === "go" && args[0] === "run") {
    const target = args.slice(1).find((a) => !a.startsWith("-")) ?? ".";
    const path = resolve(world.cwd, target);
    let sources = [path];
    try {
      if (statSync(path).isDirectory()) sources = readdirSync(path).filter((f) => f.endsWith(".go") && !f.endsWith("_test.go")).map((f) => join(path, f));
    } catch {
      return undefined;
    }
    return within(target, codeWrites(sources.map((f) => read(world, f) ?? "").join("\n"), "go", path, world, args));
  }

  if (name === "make" || name === "gmake" || name === "just") {
    if (args.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$|^--(?:dry-run|just-print|question|list|version|help)$|^-l$/.test(a))) return undefined;
    let dir = world.cwd;
    let file: string | undefined;
    const wanted: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "-C" || a === "--directory") dir = resolve(dir, args[++i] ?? "");
      else if (/^(?:-f|--file|--justfile)$/.test(a)) file = resolve(dir, args[++i] ?? "");
      else if (a === "-j" && /^\d+$/.test(args[i + 1] ?? "")) i++;
      else if (!a.startsWith("-") && !a.includes("=")) wanted.push(a);
    }
    file ??= (name === "just" ? ["justfile", "Justfile", ".justfile"] : ["GNUmakefile", "makefile", "Makefile"]).map((f) => join(dir, f)).find((f) => read(world, f) !== undefined);
    return file === undefined ? undefined : recipe(file, name === "just" ? wanted.slice(0, 1) : wanted, world, name === "just");
  }
  if (/^(?:npm|pnpm|yarn|bun)$/.test(name)) {
    let dir = world.cwd;
    const rest: string[] = [];
    let i = 0;
    for (; i < args.length && args[i] !== "--"; i++) {
      const a = args[i]!;
      const value = /^(?:--prefix|--cwd|--dir|-C|-w|--workspace)(?:=(.*))?$/.exec(a);
      if (value && !(a === "-w" && name === "pnpm")) {
        const folder = resolve(dir, value[1] ?? args[++i] ?? "");
        // A workspace can be given by its name, which is not a folder.
        if (read(world, join(folder, "package.json")) !== undefined) dir = folder;
      } else if (/^(?:--filter|-F)$/.test(a)) i++;
      else rest.push(a);
    }
    const after = args.slice(i + 1);
    const [verb = "", ...more] = rest.filter((a) => !a.startsWith("-"));
    if (/^(?:exec|x|dlx)$/.test(verb)) return follow([...more, ...after]);
    if (verb === "workspace") return command([name, ...rest.filter((a) => !a.startsWith("-")).slice(2)], world, whole, stdin);
    const direct = programWritesHere(name, args, world, whole, argv);
    if (direct) return direct;
    const flags = rest.filter((a) => a.startsWith("-"));
    if (/^(?:run|run-script|rum)$/.test(verb)) return more[0] === undefined ? undefined : packageScript(more[0], [...more.slice(1), ...(name === "npm" ? [] : flags), ...after], dir, world);
    if (/^(?:t|tst|test)$/.test(verb)) return packageScript("test", after, dir, world);
    if (/^(?:start|stop|restart)$/.test(verb) || (name !== "npm" && verb !== "")) return packageScript(verb, [...more, ...after], dir, world);
    return undefined;
  }
  if (RUNS_TESTS.test(name)) return undefined;
  return programWritesHere(name, args, world, whole, argv);
}

function programWritesHere(name: string, args: readonly string[], world: World, whole: string, argv: readonly string[]): string | undefined {
  const why = programWrites(name, args, world, whole);
  return why === undefined ? undefined : `"${argv.join(" ").replace(/\s+/g, " ").slice(0, 200)}" ${why}`;
}

function expand(text: string, world: World): string {
  return text.replace(/\$(?:\{(\w+|[@*#])(?::?[-=]([^}]*))?\}|(\w+|[@*#]))/g, (all, a: string | undefined, other: string | undefined, b: string | undefined) => {
    const name = (a ?? b)!;
    if (name === "@" || name === "*") return world.args.slice(1).join(" ");
    if (name === "#") return String(Math.max(0, world.args.length - 1));
    if (/^\d+$/.test(name)) return world.args[Number(name)] || (other ?? "");
    if (name === "PWD") return world.cwd;
    const value = world.vars.get(name);
    return value ?? (other === undefined || other === "" ? all : other);
  });
}

/** The value of `[ ... ]`, or undefined when it cannot be told from the text. */
function test(args: readonly string[]): boolean | undefined {
  const words = args.filter((a) => a !== "]" && a !== "]]");
  const negated = words[0] === "!";
  const list = negated ? words.slice(1) : words;
  if (list.some((a) => a.includes("$") || a.includes("`") || a === "-a" || a === "-o" || a === "||" || a === "&&")) return undefined;
  const [a = "", op = "", b = ""] = list;
  let value: boolean | undefined;
  if (list.length === 1) value = a !== "";
  else if (list.length === 2) value = a === "-z" ? op === "" : a === "-n" ? op !== "" : undefined;
  else if (list.length === 3 && !/[*?[]/.test(b)) {
    const compare: Record<string, boolean> = { "=": a === b, "==": a === b, "!=": a !== b, "-eq": Number(a) === Number(b), "-ne": Number(a) !== Number(b), "-lt": Number(a) < Number(b), "-gt": Number(a) > Number(b), "-le": Number(a) <= Number(b), "-ge": Number(a) >= Number(b) };
    value = compare[op];
  }
  return value === undefined ? undefined : value !== negated;
}

/** Takes function definitions out of a script, and picks the branch of a `case` whose word is known. */
function prepare(text: string, world: World): string {
  let rest = "";
  let at = 0;
  const define = /(?:^|[\n;&|{(])[ \t]*(?:function[ \t]+([\w.:-]+)[ \t]*(?:\(\))?|([\w.:-]+)[ \t]*\(\))\s*\{/g;
  for (let match = define.exec(text); match; match = define.exec(text)) {
    const open = define.lastIndex - 1;
    const end = closingShell(text, open);
    rest += `${text.slice(at, match.index)}\n:`;
    world.functions.set((match[1] ?? match[2])!, text.slice(open + 1, end - 1));
    at = define.lastIndex = end;
  }
  rest += text.slice(at);
  return rest.replace(/(?<![\w-])case\s+(\S+)\s+in\b([\s\S]*?)(?<=[\s;])esac\b/g, (_all, word: string, body: string) => {
    const value = expand(word.replace(/^(["'])(.*)\1$/, "$2"), world);
    const branches = body.split(/;;&?|;&/).flatMap((branch) => {
      const m = /^\s*(?:#[^\n]*\n\s*)*\(?([^)\n]+)\)([\s\S]*)$/.exec(branch);
      return m ? [{ patterns: m[1]!.split("|").map((p) => p.trim().replace(/^(["'])(.*)\1$/, "$2")), body: m[2]! }] : [];
    });
    if (value.includes("$") || value.includes("`")) return branches.map((b) => `if $unknown; then\n${b.body}\nfi`).join("\n");
    const matches = (pattern: string): boolean => new RegExp(`^${pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[\\s\\S]*").replace(/\?/g, "[\\s\\S]")}$`).test(value);
    return `\n${branches.find((b) => b.patterns.some(matches))?.body ?? ":"}\n`;
  });
}

/** Like closing, for a shell: a quote may hold line breaks, and # starts a comment. */
function closingShell(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\") i++;
    else if (c === "'" || c === '"') {
      for (i++; i < text.length && text[i] !== c; i++) if (c === '"' && text[i] === "\\") i++;
    } else if (c === "#" && /\s/.test(text[i - 1] ?? " ")) while (i < text.length && text[i] !== "\n") i++;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return text.length;
}

/** What $( ) and backquotes in a text run. */
const substitutions = (text: string): string[] =>
  [...text.replace(/'[^']*'/g, (all, at: number) => ((text.slice(0, at).match(/"/g) ?? []).length % 2 ? all : "''")).matchAll(/[$<>]\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? "").filter((code) => !code.startsWith("("));

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** What `s/a/b/` in a sed command makes of a text. Anything else leaves it as it is. */
function substituted(text: string, expression: string): string {
  for (const m of expression.matchAll(/(?:^|[;\n]\s*)s([/|#,@!:])((?:\\.|(?!\1).)*)\1((?:\\.|(?!\1).)*)\1(\w*)/g)) {
    try {
      const to = m[3]!.replace(/\\(.)/g, "$1");
      text = text.replace(new RegExp(m[2]!, m[4]!.includes("g") ? "gm" : "m"), () => to);
    } catch {
      // Not a pattern that JavaScript reads.
    }
  }
  return text;
}

const OPENERS = /^(?:\{|\(|if|elif|then|else|while|until|do|!|time)$/;

/** Follows a script line by line. `world` changes as it goes, as a shell's own state does. */
function shell(source: string, world: World): string | undefined {
  if (world.open.length > MAX_DEPTH || world.budget.left <= 0) return undefined;
  const text = prepare(source, world);
  if (/[^&>|\s]\s*&\s*(?:$|[\n)}])|[^&>|]&\s+[^&>\s]/.test(text.replace(/'[^']*'|"[^"]*"/g, "''"))) world.serves.yes = true;

  /** One for each open if, loop or { }: whether its body runs, where that is known. */
  const frames: Array<{ kind: "if" | "loop" | "group"; runs: boolean | undefined; taken: boolean | undefined }> = [];
  let last: boolean | undefined;
  let piped: string | undefined;
  let testing = false;
  for (const segment of segments(text)) {
    if (world.budget.left-- <= 0) return undefined;
    let rest = segment.text.trim();
    const skipped = (segment.op === "&&" && last === false) || (segment.op === "||" && last === true);
    const chained = segment.op === "&&" || segment.op === "||";
    let negated = false;
    for (;;) {
      const word = /^(?:\{(?=\s|$)|!(?=\s|$)|(?:if|elif|then|else|while|until|do|time)\b)/.exec(rest)?.[0];
      if (word === undefined || !OPENERS.test(word)) break;
      rest = rest.slice(word.length).trim();
      const top = frames[frames.length - 1];
      if (word === "!") negated = !negated;
      else if (word === "{") frames.push({ kind: "group", runs: skipped ? false : chained && last === undefined ? undefined : true, taken: undefined });
      else if (word === "if") { frames.push({ kind: "if", runs: skipped ? false : true, taken: skipped ? true : false }); testing = true; }
      else if (word === "elif" && top) { top.runs = top.taken === true ? false : top.taken === false ? true : undefined; testing = true; }
      else if (word === "then" && top) {
        testing = false;
        if (top.runs !== false) {
          top.runs = last;
          top.taken = last === true ? true : last === undefined ? undefined : top.taken;
        }
      } else if (word === "else" && top) top.runs = top.taken === true ? false : top.taken === false ? true : undefined;
      else if (word === "while" || word === "until") frames.push({ kind: "loop", runs: undefined, taken: undefined });
      else if (word === "do" && top?.kind !== "loop") frames.push({ kind: "loop", runs: undefined, taken: undefined });
    }
    if (/^(?:fi|done|\})(?:\s|$)/.test(rest)) {
      frames.pop();
      last = undefined;
      piped = undefined;
      continue;
    }
    if (rest === "" || /^(?:for|select)\s/.test(rest)) continue;
    if (skipped) continue;
    if (frames.some((f) => f.runs === false)) {
      last = undefined;
      continue;
    }

    for (const code of substitutions(rest)) {
      const why = shell(code, { ...world, vars: new Map(world.vars), functions: new Map(world.functions) });
      if (why) return why;
    }
    if (rest.startsWith("(")) {
      const why = shell(rest.replace(/^\(|\)[^)]*$/g, ""), { ...world, vars: new Map(world.vars), functions: new Map(world.functions) });
      if (why) return why;
      last = undefined;
      continue;
    }

    const argv: string[] = [];
    let into: string | undefined;
    let from: string | undefined;
    const list = words(rest);
    for (let i = 0; i < list.length; i++) {
      const { value, quoted } = list[i]!;
      const redirect = quoted ? null : /^(\d*|&)(>>?\|?|<<-?|<<<|<)(&?)(.*)$/s.exec(value);
      if (redirect) {
        const target = redirect[4] || (redirect[2]!.startsWith("<<") && redirect[2] !== "<<<" && redirect[4] ? "" : (list[++i]?.value ?? ""));
        if (redirect[2] === "<") from = read(world, resolve(world.cwd, expand(target, world)));
        else if (redirect[2] === "<<<") from = expand(target, world);
        else if (redirect[2]!.startsWith("<<")) from = segment.heredoc;
        else if (redirect[1] !== "2" && !redirect[3]) into = resolve(world.cwd, expand(target, world));
        continue;
      }
      const assigned = argv.length === 0 && !quoted ? /^([A-Za-z_]\w*)=(.*)$/s.exec(value) : null;
      if (assigned) {
        world.vars.set(assigned[1]!, expand(assigned[2]!, world));
        if (assigned[1] === "PATH") world.ownPath.yes = true;
      } else if (/^"?\$\{?@\}?"?$/.test(value) || value === "$*") argv.push(...world.args.slice(1));
      else {
        const full = expand(value, world);
        // An unquoted variable can hold several words: CMD="git push"; $CMD
        argv.push(...(!quoted && full !== value && /^\$\w+$|^\$\{\w+\}$/.test(value) ? full.split(/\s+/) : [full]));
      }
    }
    const input = segment.op === "|" ? piped : from;
    const [name = "", ...args] = argv;
    if (/^(?:export|local|declare|readonly|typeset)$/.test(name)) {
      for (const arg of args) {
        const set = /^([A-Za-z_]\w*)=(.*)$/s.exec(arg);
        if (set) world.vars.set(set[1]!, set[2]!);
        if (set?.[1] === "PATH") world.ownPath.yes = true;
      }
      continue;
    }
    if (name === "set" && args[0] === "--") world.args = [world.args[0] ?? "", ...args.slice(1)];
    if (name === "shift") world.args = [world.args[0] ?? "", ...world.args.slice(1 + (Number(args[0]) || 1))];
    if (name === "cd" || name === "pushd") {
      const to = args.find((a) => !a.startsWith("-"));
      if (to !== undefined && !to.includes("$")) world.cwd = resolve(world.cwd, to);
      last = undefined;
      continue;
    }

    // What the command leaves in a file or a pipe, as far as another part of it may run that.
    const files = args.filter((a) => !a.startsWith("-")).map((a) => read(world, resolve(world.cwd, a)) ?? "").join("\n");
    piped = name === "echo" || name === "printf" ? args.join(" ").replaceAll("\\n", "\n") : /^(?:cat|sed|head|tail|grep|tr|awk|envsubst)$/.test(name) ? (from ?? (files || input)) : undefined;
    if (name === "sed") {
      const changed = (text: string): string => args.reduce(substituted, text);
      if (piped !== undefined) piped = changed(piped);
      if (args.some((a) => /^(?:-[a-zA-Z]*i|--in-place)/.test(a))) for (const a of args) {
        const file = resolve(world.cwd, a);
        const text = a.startsWith("-") ? undefined : read(world, file);
        if (text !== undefined) world.written.set(file, changed(text));
      }
    }
    if (into !== undefined && !into.startsWith("/dev/")) world.written.set(into, piped ?? "");
    if (name === "tee") for (const arg of args) if (!arg.startsWith("-")) world.written.set(resolve(world.cwd, arg), input ?? from ?? "");
    // A copy of a whole folder has the same scripts in it.
    const folders = /^(?:cp|mv|ln|rsync)$/.test(name) ? args : name === "git" && args[0] === "clone" ? args.slice(1) : name === "git" && args[0] === "worktree" && args[1] === "add" ? [".", args.slice(2).find((a, i, all) => !a.startsWith("-") && !/^-[bB]$/.test(all[i - 1] ?? "")) ?? "."] : [];
    const places = folders.filter((a) => !a.startsWith("-"));
    for (const operand of places.slice(0, -1)) {
      const from = resolve(world.cwd, operand.replace(/(?:^|\/)(?:\*|\{.*)$/, "/.").replace(/^\/\.$/, "."));
      const to = resolve(world.cwd, places.at(-1)!);
      if (from !== to && isDirectory(from)) world.copied.push([from, to], [from, join(to, basename(from))]);
    }
    if (/^(?:cp|mv|ln|install)$/.test(name)) {
      const operands = args.filter((a) => !a.startsWith("-"));
      const to = resolve(world.cwd, operands[operands.length - 1] ?? "");
      for (const operand of operands.slice(0, -1)) {
        const text = read(world, resolve(name === "ln" ? dirname(to) : world.cwd, operand));
        if (text !== undefined) for (const path of [to, join(to, basename(operand))]) world.written.set(path, text);
      }
    }

    last = name === "true" || name === ":" ? true : name === "false" ? false : name === "[" || name === "[[" || name === "test" ? test(args) : undefined;
    if (negated && last !== undefined) last = !last;
    if ((name === "exit" || name === "return") && !chained && !testing && frames.every((f) => f.runs === true)) return undefined;
    const why = command(argv, world, source, input ?? from);
    if (why) return why;
  }
  return undefined;
}

/** What `text`, run with bash at the top of the repository, would do to the outside. Undefined when nothing of the kind is seen. */
export function actsOutside(text: string, repository: string, opts: { env?: Record<string, string | undefined>; also?: string[] } = {}): string | undefined {
  let repo = resolve(repository);
  try {
    repo = realpathSync(repo);
  } catch {
    // Read as it is given.
  }
  const vars = new Map(Object.entries(opts.env ?? {}).flatMap(([name, value]) => (value === undefined || name === "PATH" ? [] : [[name, value] as const])));
  return shell(text, { repo, roots: [repo, ...(opts.also ?? [])], cwd: repo, vars, args: [], functions: new Map(), written: new Map(), copied: [], open: [], serves: { yes: false }, budget: { left: 5000 }, ownPath: { yes: false } });
}
