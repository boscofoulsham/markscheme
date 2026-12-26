// Says whether a command would push, publish, deploy or send, or touch the person's own containers. Only commands are
// read: the one given, and those in the shell scripts, package.json scripts, Makefile and justfile that it would run.
// Code in other languages is not read. What such code can reach is for the wall (wall.ts).
//
// Only what would really be executed counts: a branch of `case "$1"` that is not taken, a function nobody calls, or
// another target of the Makefile does not. Where something is unknown, such as a variable, both ways are assumed.

import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { isUnder } from "../agents/program.ts";
import { parse } from "yaml";
import { segments, words } from "./shell.ts";

/** "all": there is no wall. "machine": services on this machine only. "none": nothing. */
export type Reach = "all" | "machine" | "none";

export interface DockerUse {
  /** The names and ids of the containers, volumes and networks that were there before. Left out when Docker is closed. */
  existing?: readonly string[] | undefined;
  /** The compose project that the check was given. */
  project?: string | undefined;
  /** Set to true when a command that uses Docker is seen. */
  used?: boolean;
}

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
  budget: { left: number };
  /** True once PATH was changed, when a program written by the command may stand in for a real one. */
  ownPath: { yes: boolean };
  /** What a program can reach, by the wall that stands round it: see Reach. */
  reach: Reach;
  docker: DockerUse;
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

/** Whether something on this machine listens there now, before the command has run: somebody's own service. */
const listening = (port: number): boolean =>
  spawnSync(process.execPath, ["-e", `require("net").connect(${port},"127.0.0.1").on("connect",()=>process.exit(0)).on("error",()=>process.exit(1))`], { timeout: 2000 }).status === 0;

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
  { programs: /^(?:mvn|mvnw|gradle|gradlew|sbt)$/, writes: /(?:^|[\s:])(?:deploy|release:perform|publish(?!ToMavenLocal|Local|M2)\w*|uploadArchives|jib|bootBuildImage --publish)\b/, does: "publishes" },
  { programs: /^dotnet$/, writes: /^nuget (?:push|delete)\b/, does: "publishes" },
  { programs: /^mix$/, writes: /^hex\.publish\b/, does: "publishes" },
  { programs: /^(?:docker|docker-compose|podman|nerdctl|buildah)$/, writes: /^(?:push|login|(?:image|compose|manifest|stack|service) (?:push|deploy|update|create|rm))\b/, does: "writes to a registry or a cluster" },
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

function gitWrites(args: readonly string[], world: World, whole: string): boolean {
  let at = 0;
  while (at < args.length && args[at]!.startsWith("-")) at += /^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path)$/.test(args[at]!) ? 2 : 1;
  const [what = "", ...rest] = args.slice(at);
  if (rest.some((a) => a === "--dry-run" || a === "--help" || a === "-h" || (a === "-n" && what === "push"))) return false;
  if (what === "push") {
    // To a repository the command makes itself, in a test of a release script for example.
    const made = [...whole.matchAll(/\bgit\b[^\n;|&]*\b(?:init|clone)\b[^\n;|&]*--(?:bare|mirror)\b[^\n;|&]*/g)].flatMap((m) => words(m[0]).map((w) => expand(w.value, world)));
    const to = rest.find((a) => !a.startsWith("-"));
    const remote = [...whole.matchAll(/\bgit\b[^\n;|&]*\bremote\s+(?:add|set-url)\s[^\n;|&]*/g)].map((m) => words(m[0]).map((w) => expand(w.value, world))).find((list) => to !== undefined && list.includes(to));
    return to === undefined || !(made.includes(to) || remote?.some((word) => made.includes(word)));
  }
  return what === "send-email" || (what === "svn" && rest[0] === "dcommit") || (/^(?:lfs|subtree|p4)$/.test(what) && /^(?:push|submit)$/.test(rest[0] ?? ""));
}

const CONTAINERS = /^(?:docker|docker-compose|podman|podman-compose|nerdctl)$/;
const COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml", "compose.override.yml", "compose.override.yaml", "docker-compose.override.yml", "docker-compose.override.yaml"];

/** Volumes that a compose file gives one name for every project, so that they are the person's own as well. */
function sharedVolumes(files: readonly string[], world: World): string[] {
  return files.flatMap((file) => {
    try {
      const { volumes } = parse(read(world, file) ?? "") as { volumes?: Record<string, { name?: unknown; external?: unknown } | null> };
      return Object.entries(volumes ?? {}).flatMap(([key, v]) => (v?.external || (typeof v?.name === "string" && !v.name.includes("COMPOSE_PROJECT_NAME")) ? [String(v.name ?? key)] : []));
    } catch {
      return [];
    }
  });
}

/** What a command would do to containers and volumes that were there before, or undefined. A project of its own is what it gets. */
function touchesContainers(name: string, args: readonly string[], world: World, whole: string): string | undefined {
  const text = args.join(" ");
  const compose = name.endsWith("-compose") ? args : args[0] === "compose" ? args.slice(1) : undefined;
  if (compose) {
    if (compose.some((a) => /^(?:-p|--project-name(?:=.*)?)$/.test(a)) || /\bCOMPOSE_PROJECT_NAME=/.test(whole) || world.vars.get("COMPOSE_PROJECT_NAME") !== world.docker.project) return "names a compose project, which can be the person's own";
    const given = compose.flatMap((a, i) => (/^(?:-f|--file)$/.test(a) ? [compose[i + 1] ?? ""] : /^--file=/.test(a) ? [a.slice(7)] : []));
    const shared = sharedVolumes((given.length > 0 ? given : COMPOSE_FILES).map((file) => resolve(world.cwd, file)), world);
    return shared.length > 0 ? `uses the volume ${shared[0]}, which the person's own project uses too` : undefined;
  }
  if (/^(?:-H|--host|-c|--context)\b/.test(text) || /^context (?:use|rm|update)\b|^swarm\b/.test(text)) return "chooses another Docker";
  if (/\bprune\b/.test(text)) return "removes containers or volumes that are not the check's own";
  const verb = /^(?:container |volume |network |image )?(rm|rmi|remove|stop|kill|restart|start|exec|cp|pause|unpause|rename|update|disconnect|commit)$/.exec(args.slice(0, /^(?:container|volume|network|image)$/.test(args[0] ?? "") ? 2 : 1).join(" "))?.[1];
  if (verb === undefined) return undefined;
  const targets = args.slice(1).flatMap((a) => a.split(/\s+/)).filter((a) => !a.startsWith("-"));
  const existing = world.docker.existing ?? [];
  const theirs = targets.find((t) => existing.some((e) => e === t.replace(/:.*$/s, "") || (/^[0-9a-f]{4,}$/.test(t) && (e.startsWith(t) || t.startsWith(e)))));
  if (theirs !== undefined) return `acts on ${theirs}, which was there before the check`;
  return /\b(?:ps|ls|list)\b/.test(text) || (/\bxargs\b/.test(whole) && /^(?:rm|rmi|stop|kill|remove)$/.test(verb)) ? "acts on whatever containers it finds" : undefined;
}

/** What a program that is not a script of the repository does to the outside, or undefined. */
function programWrites(name: string, args: readonly string[], world: World, whole: string): string | undefined {
  if (name === "git") return gitWrites(args, world, whole) ? "writes to a remote repository" : undefined;
  if (/^(?:curl|wget|http|https|xh|xhs)$/.test(name)) {
    if (world.reach === "none") return undefined;
    const { sends, addresses } = webRequest(name, args);
    if (!sends) return undefined;
    if (addresses.length === 0 || !addresses.every((a) => LOCAL.test(hostOf(a)))) return world.reach === "all" ? "sends data" : undefined;
    return addresses.some((a) => { const port = portOf(a); return port !== undefined && listening(port); }) ? "sends data to a service that was already running on this machine" : undefined;
  }
  if (CONTAINERS.test(name)) {
    world.docker.used = true;
    const why = world.docker.existing && touchesContainers(name, args, world, whole);
    if (why) return why;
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
// Following a command
// ---------------------------------------------------------------------------

const inFile = (world: World, path: string): World => ({ ...world, open: [...world.open, path] });
const shownPath = (world: World, path: string): string => (path.startsWith(`${world.repo}/`) ? path.slice(world.repo.length + 1) : basename(path));
const within = (where: string, why: string | undefined): string | undefined => (why === undefined ? undefined : /^[^"]*: "|^\S+(?: script "[^"]*"| target "[^"]*")? > /.test(why) ? `${where} > ${why}` : why.startsWith('"') ? `${where}: ${why}` : `${where} ${why}`);

/** Follows a shell script of the repository, by its first line or its name. */
function script(path: string, args: readonly string[], world: World, isShell = false): string | undefined {
  if (world.open.includes(path) || world.open.length > MAX_DEPTH) return undefined;
  const text = read(world, path);
  if (text === undefined || text.includes("\0")) return undefined;
  const first = /^#!.*/.exec(text)?.[0];
  if (!isShell && !(first === undefined ? /\.(?:ba|z)?sh$|(?:^|\/)[^./]+$/.test(path) : /\b(?:ba|da|z|k)?sh\b/.test(first))) return undefined;
  return within(shownPath(world, path), shell(text, { ...inFile(world, path), args: [path, ...args], functions: new Map(world.functions), vars: new Map(world.vars) }));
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
  if (name === "trap") return shell(args.find((a) => !a.startsWith("-")) ?? "", { ...world, vars: new Map(world.vars) });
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
    if (args[at] !== undefined && args[at] !== "-") return script(resolve(world.cwd, args[at]!), args.slice(at + 1), world, true);
    return stdin === undefined ? undefined : shell(stdin, { ...own, args: [] });
  }
  if (name === "source" || name === ".") {
    const path = resolve(world.cwd, args[0] ?? "");
    const text = read(world, path);
    if (text === undefined || world.open.includes(path) || world.open.length > MAX_DEPTH) return undefined;
    return within(shownPath(world, path), shell(text, { ...inFile(world, path), args: args.length > 1 ? [world.args[0] ?? "", ...args.slice(1)] : world.args }));
  }
  if (called.includes("/") && read(world, resolve(world.cwd, called)) !== undefined && !/(?:^|\/)(?:node_modules|\.?venv)\//.test(called)) return script(resolve(world.cwd, called), args, world) ?? programWritesHere(name, args, world, whole, argv);

  if (/^(?:python|pypy)[\d.]*$/.test(name)) {
    const at = args.findIndex((a) => !/^-(?!c$|m$)./.test(a));
    if (args[at] === "-m") return follow(args.slice(at + 1));
    return basename(args[at] ?? "") === "setup.py" && args.includes("upload") ? `"${argv.join(" ")}" publishes` : undefined;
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

const OPENERS = /^(?:\{|\(|if|elif|then|else|while|until|do|!|time)$/;

/** Follows a script line by line. `world` changes as it goes, as a shell's own state does. */
function shell(source: string, world: World): string | undefined {
  if (world.open.length > MAX_DEPTH || world.budget.left <= 0) return undefined;
  const text = prepare(source, world);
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
export function actsOutside(text: string, repository: string, opts: { env?: Record<string, string | undefined>; also?: string[]; reach?: Reach; docker?: DockerUse } = {}): string | undefined {
  let repo = resolve(repository);
  try {
    repo = realpathSync(repo);
  } catch {
    // Read as it is given.
  }
  const vars = new Map(Object.entries(opts.env ?? {}).flatMap(([name, value]) => (value === undefined || name === "PATH" ? [] : [[name, value] as const])));
  if (opts.docker?.project) vars.set("COMPOSE_PROJECT_NAME", opts.docker.project);
  return shell(text, { repo, roots: [repo, ...(opts.also ?? [])], cwd: repo, vars, args: [], functions: new Map(), written: new Map(), copied: [], open: [], budget: { left: 5000 }, ownPath: { yes: false }, reach: opts.reach ?? "all", docker: opts.docker ?? {} });
}
