// The wall round every command of a check: a network and a list of processes of its own, with nothing in them but what
// the command starts itself. It is the system's own, so it does not matter how a program tries to reach out.
//
// Linux: `unshare` or bubblewrap give the command a network with its own loopback, and the sockets that services on
// this machine listen on are covered up, Docker's among them. It sees no process of this machine, so it can stop none,
// and all that it started ends with it. Mac: `sandbox-exec` denies connections to other machines, and signals to other
// programs; a service on this machine still answers there, but for Docker. Written from Apple's and others' profiles,
// and not yet run on a Mac.
//
// Shared memory (the IPC namespace) stays shared on purpose: by it Postgres knows that a data folder is in use, when it
// cannot see the process that uses it.
//
// A wall is used only when it has been seen to hold, once in each process: a server inside must answer, and a service
// outside must not. Some containers do not allow the part for processes, so the wall is then tried without it. Where
// there is none, `closeOff` still points the usual variables at nothing. The result says what is missing.

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { currentRepositories, findBinary } from "../agents/program.ts";
import { ownGradle, sayOffline } from "./offline.ts";

type Env = Record<string, string | undefined>;

/** Plain data, so that it can be handed to the program in front of the checker's shell. */
export interface Wall {
  kind: "unshare" | "bwrap" | "sandbox-exec";
  program: string;
  /** "machine": services on this machine are out of reach too. "outside": only other machines are. */
  closes: "machine" | "outside";
  /** It hides the processes of this machine as well, or on a Mac takes no signals to them. */
  processes?: boolean;
  /** Root needs no user namespace, and is better off without: in one, no other user exists. */
  asRoot?: boolean;
  /** On Linux: the shell and `sleep`. For unshare: what the shell is told to do first, and the user to go back to. */
  sh?: string;
  sleep?: string;
  prepare?: string;
  user?: { unshare: string; uid: number; gid: number };
}

export interface FoundWall {
  wall?: Wall;
  /** Why there is none, or why it has no part for processes. */
  why?: string;
}

/** An address beside 127.0.0.1, kept for documentation: without one, some programs find no IPv4 for "localhost" (AI_ADDRCONFIG). */
const OWN_ADDRESS = "198.51.100.1";
const PERL_UP = `use Socket; socket(my $s, AF_INET, SOCK_DGRAM, 0) or exit 1; my $r = pack("a16 s x14", "lo", 0); ioctl($s, 0x8913, $r) or exit 1; my $f = unpack("x16 s", $r); ioctl($s, 0x8914, pack("a16 s x14", "lo", $f | 1)) or exit 1; ioctl($s, 0x8916, pack("a16 a16 x8", "lo:1", sockaddr_in(0, inet_aton("${OWN_ADDRESS}")))); exit 0;`;
const PYTHON_UP = `import fcntl,socket,struct; s=socket.socket(); r=fcntl.ioctl(s,0x8913,struct.pack("16sh14x",b"lo",0)); fcntl.ioctl(s,0x8914,struct.pack("16sh14x",b"lo",struct.unpack("16sh14x",r)[1]|1)); fcntl.ioctl(s,0x8916,struct.pack("16sHH4s16x",b"lo:1",2,0,socket.inet_aton("${OWN_ADDRESS}")))`;

const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * What the first process does, which has to outlive the command: it clears up orphans, and everything else is killed when
 * it ends. A signal has no effect on it, so the command cannot be it. What still runs after the command, such as a `tee`
 * with the last lines, gets half a second.
 */
const firstProcess = (sleep: string): string =>
  `exec 3>&2 2>/dev/null; (exec "$@" 2>&3 3>&-); code=$?; n=5; while set -- /proc/[0-9]*; [ $# -gt 1 ] && [ "$n" -gt 0 ]; do ${quoted(sleep)} 0.1; n=$((n - 1)); done; exit "$code"`;

/** The ways to a wall on Linux that this machine has the programs for, best first. Whether one holds is for whatHolds. */
export function linuxWalls(env: Env, avoid: readonly string[], who?: { uid: number; gid: number }, folders: readonly string[] = ["/usr/sbin", "/usr/bin", "/sbin", "/bin"]): Wall[] {
  const search = { PATH: [env.PATH ?? "", ...folders].join(":") };
  const find = (name: string): string | undefined => findBinary(name, search, avoid);
  const { uid, gid } = who ?? { uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1 };
  const walls: Wall[] = [];
  const [unshare, sh, mount, sleep] = [find("unshare"), find("sh"), find("mount"), find("sleep")];
  if (unshare && sh && mount) {
    const ways = [["ip", ["link set lo up", `addr add ${OWN_ADDRESS}/32 dev lo`]], ["perl", [`-e ${quoted(PERL_UP)}`]], ["python3", [`-I -S -c ${quoted(PYTHON_UP)}`]]] as const;
    const up = ways.flatMap(([name, steps]) => { const path = find(name); return path ? [steps.map((args) => `${quoted(path)} ${args} 2>/dev/null`).join(" && ")] : []; });
    if (up.length > 0) {
      const ip = find("ip");
      const prepare = `${up.join(" || ")}; ${ip ? `${quoted(ip)} route add 224.0.0.0/4 dev lo 2>/dev/null; ` : ""}n=$1; shift; while [ "$n" -gt 0 ]; do ${quoted(mount)} --bind "$1" "$2" 2>/dev/null; n=$((n - 1)); shift 2; done; `;
      const base = { kind: "unshare", program: unshare, closes: "machine", sh, prepare } as const;
      if (uid === 0) walls.push({ ...base, asRoot: true });
      walls.push({ ...base, ...(uid === 0 ? {} : { user: { unshare, uid, gid } }) });
    }
  }
  const bwrap = find("bwrap");
  if (bwrap) walls.push({ kind: "bwrap", program: bwrap, closes: "machine" });
  return [...(sh && sleep ? walls.map((wall) => ({ ...wall, processes: true, sh, sleep })) : []), ...walls];
}

/**
 * What says "in use" to a server by the pid in it: beside a socket, as Postgres and MySQL do, and for an X display. That
 * pid is not seen behind the wall, so a server there would take the file for a left one and remove it.
 */
const lockFiles = (sockets: readonly string[]): string[] =>
  [...sockets.map((path) => `${path}.lock`), ...listed("/tmp").filter((name) => /^\.X\d+-lock$/.test(name)).map((name) => `/tmp/${name}`)].filter((path) => existsSync(path));

const profileString = (text: string): string => `"${text.replace(/["\\]/g, "\\$&")}"`;

/** The rules for sandbox-exec. Of those that fit a connection, the last one counts. */
export function macProfile(sockets: readonly string[], processes = false): string {
  return [
    "(version 1)",
    "(allow default)",
    ...(processes ? ["(deny signal)", "(allow signal (target same-sandbox))"] : []),
    "(deny network-outbound)",
    '(allow network-outbound (remote ip "localhost:*"))',
    "(allow network-outbound (remote unix-socket))",
    ...(sockets.length > 0 ? [`(deny network-outbound ${sockets.map((path) => `(literal ${profileString(path)})`).join(" ")})`] : []),
  ].join("\n");
}

/** What to start instead of `argv`, so that it runs behind the wall with these sockets closed to it. */
export function through(wall: Wall, argv: readonly string[], sockets: readonly string[]): string[] {
  if (wall.kind === "sandbox-exec") return [wall.program, "-p", macProfile(sockets, wall.processes), ...argv];
  // A file that is mounted on itself can be read, but not removed.
  const mounts = [...sockets.map((path) => ["/dev/null", path]), ...(wall.processes ? lockFiles(sockets).map((path) => [path, path]) : [])];
  const first = wall.processes ? firstProcess(wall.sleep!) : 'exec "$@"';
  if (wall.kind === "bwrap") {
    const own = wall.processes ? ["--unshare-pid", "--as-pid-1", "--die-with-parent", "--proc", "/proc"] : [];
    return [wall.program, "--dev-bind", "/", "/", "--unshare-net", ...own, ...mounts.flatMap((pair) => ["--dev-bind-try", ...pair]), "--", ...(wall.processes ? [wall.sh!, "-c", first, "sh"] : []), ...argv];
  }
  const own = wall.processes ? ["--pid", "--fork", "--kill-child", "--mount-proc"] : [];
  const back = wall.user ? [wall.user.unshare, "-U", `--map-user=${wall.user.uid}`, `--map-group=${wall.user.gid}`] : [];
  return [wall.program, wall.asRoot ? "-nm" : "-rnm", ...own, wall.sh!, "-c", `${wall.prepare!}${first}`, "sh", String(mounts.length), ...mounts.flat(), ...back, ...argv];
}

// ---------------------------------------------------------------------------
// Does it hold?
// ---------------------------------------------------------------------------

const PROBE_MS = 10_000;
/** Kept for documentation (RFC 5737), so nobody is called should there be no wall. */
const NOBODY = "192.0.2.1";

/** Inside: a server must answer its own client, and neither the service outside nor another machine may. No process outside may be in reach. Says "held" or what went wrong. */
const PROBE = `
const net = require("net"), [, port, own, uid, pid, pids] = process.argv;
const to = (p, h) => new Promise((done) => { const c = net.connect(+p, h); c.on("connect", () => { c.destroy(); done("answers"); }); c.on("error", (e) => done(e.code)); setTimeout(() => done("no word"), 3000).unref(); });
const say = (t) => { console.log(t); process.exit(0); };
if (process.getuid && process.getuid() !== +uid) say("it changes who runs the command");
const link = (p) => { try { return require("fs").readlinkSync(p); } catch { return ""; } };
const kills = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
if (pid && (pids ? link("/proc/self/ns/pid") === pids || link("/proc/self") !== String(process.pid) : kills(+pid))) say("the programs of this machine are still in reach");
const s = net.createServer((c) => c.end()).on("error", () => say("a server inside it cannot start"));
s.listen(0, "127.0.0.1", async () => {
  if (await to(s.address().port, "127.0.0.1") !== "answers") say("a server inside it does not answer");
  if (own === "machine" && await to(port, "127.0.0.1") === "answers") say("a service on this machine still answers");
  const far = await to(80, "${NOBODY}");
  say(far === "answers" || far === "no word" ? "other machines can still be reached" : "held");
});`;

const saidBy = (program: string, args: string[]): Promise<string> => new Promise((done) => {
  const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH }, timeout: PROBE_MS, killSignal: "SIGKILL" });
  let text = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { text += String(chunk); });
  child.on("error", (err) => done(err.message));
  child.on("close", () => done(text.trim()));
});

/** Tries a wall out. Undefined when it holds, else what went wrong. */
export async function whatHolds(wall: Wall): Promise<string | undefined> {
  const service = createServer((c) => c.end());
  try {
    await new Promise<void>((done, fail) => service.on("error", fail).listen(0, "127.0.0.1", done));
    const port = (service.address() as { port: number }).port;
    const [program, ...args] = through(wall, [process.execPath, "-e", PROBE, String(port), wall.closes, String(process.getuid?.() ?? ""), ...(wall.processes ? [String(process.pid), linkAt("/proc/self/ns/pid")] : [])], []);
    const said = await saidBy(program!, args);
    return said === "held" ? undefined : said.split("\n")[0]!.slice(0, 200) || "it gave no answer";
  } catch (err) {
    return err instanceof Error ? err.message : "it could not be tried";
  } finally {
    service.close();
  }
}

function whyNone(tried: string[]): string {
  try {
    if (readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1" && process.getuid?.() !== 0) return "this system's AppArmor settings do not let an ordinary program make one: kernel.apparmor_restrict_unprivileged_userns is 1";
  } catch {
    // Not a system with that setting.
  }
  if (tried.length > 0) return [...new Set(tried)].join("; ");
  return process.platform === "linux" ? "neither unshare nor bubblewrap is installed" : process.platform === "darwin" ? "sandbox-exec was not found" : "markscheme knows of none for this system";
}

let once: Promise<FoundWall> | undefined;

/** The wall of this machine, tried out the first time it is asked for. */
export function findWall(env: Env, opts: { fresh?: boolean; avoid?: readonly string[]; folders?: readonly string[] } = {}): Promise<FoundWall> {
  const look = async (): Promise<FoundWall> => {
    const avoid = [...(opts.avoid ?? []), ...currentRepositories()];
    const sandbox = process.platform === "darwin" ? findBinary("sandbox-exec", { PATH: "/usr/bin" }, avoid) : undefined;
    const walls: Wall[] = process.platform === "linux" ? linuxWalls(env, avoid, undefined, opts.folders) : sandbox ? [true, false].map((processes) => ({ kind: "sandbox-exec", program: sandbox, closes: "outside", processes })) : [];
    const tried: string[] = [];
    for (const wall of walls) {
      const wrong = await whatHolds(wall);
      if (wrong === undefined) return { wall, ...(wall.processes || tried.length === 0 ? {} : { why: [...new Set(tried)].join("; ") }) };
      tried.push(wrong);
    }
    return { why: whyNone(tried) };
  };
  return opts.fresh ? look() : (once ??= look());
}

export const notCoveredNote = (sockets: readonly string[]): string =>
  `${sockets.length} service(s) on this machine could not be closed to checks, so a program that a check runs can reach them: ${sockets.slice(0, 5).join(", ")}${sockets.length > 5 ? ", ..." : ""}`;

/** What of the wall is missing here, if anything is. */
export const missingNote = (found: FoundWall): string | undefined =>
  found.wall?.processes ? undefined
  : found.wall ? `the programs of this machine are not closed to checks here (${found.why ?? "only a wall without that part was found"}), so a program that a check runs can stop them`
  : `the network is not closed to checks here (${found.why ?? "no wall was found"}), so a program that a check runs can reach other machines and services on this one: only commands that markscheme can see would push, publish, deploy or send are stopped`;

// ---------------------------------------------------------------------------
// Docker and the variables
// ---------------------------------------------------------------------------

const CLOSED_DOCKER = "unix:///markscheme/docker-is-closed-to-checks";
/** A display and the package store of Nix: tests need them, and nothing can be lost through them. */
const LEFT_OPEN = /^\/tmp\/\.X11-unix\/|\/wayland-\d+$|^\/nix\//;

/** The sockets to close to a check: Docker's and its like, and on Linux all that something listens on. */
export function socketsToClose(env: Env): string[] {
  const home = env.HOME ?? homedir();
  const run = env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}`;
  const known = [
    "/var/run/docker.sock", "/run/containerd/containerd.sock", "/run/podman/podman.sock", "/run/buildkit/buildkitd.sock", "/run/crio/crio.sock",
    join(run, "docker.sock"), join(run, "podman/podman.sock"),
    ...[".docker/run/docker.sock", ".docker/desktop/docker.sock", ".colima/default/docker.sock", ".colima/docker.sock", ".orbstack/run/docker.sock", ".rd/docker.sock", ".lima/docker/sock/docker.sock"].map((path) => join(home, path)),
    ...[env.DOCKER_HOST, env.CONTAINER_HOST].flatMap((host) => (host?.startsWith("unix://") ? [host.slice("unix://".length)] : [])),
  ];
  const paths = [...known.filter((path) => existsSync(path)), ...listeningSockets().filter((path) => !LEFT_OPEN.test(path))];
  return [...new Set(paths.flatMap((path) => { try { return [realpathSync(path)]; } catch { return []; } }))].slice(0, 5000);
}

const readable = (path: string): string => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
const linkAt = (path: string): string => { try { return readlinkSync(path); } catch { return ""; } };
const listed = (path: string): string[] => { try { return readdirSync(path); } catch { return []; } };
const isSocket = (path: string): boolean => { try { return statSync(path).isSocket(); } catch { return false; } };

/**
 * The files of this machine that a program listens on (Linux). A program with a network of its own is asked too, as its
 * socket can be in a folder that it shares with this machine: a container's in a volume, for example. A socket that was
 * made with a relative path is looked for in the folder where its program is now.
 */
function listeningSockets(): string[] {
  const pids = listed("/proc").filter((name) => /^\d+$/.test(name));
  // One program of each network is enough.
  const networks = new Map([["", "self"], ...pids.map((pid) => [linkAt(`/proc/${pid}/ns/net`), pid] as const)]);
  networks.set(linkAt("/proc/self/ns/net"), "self");
  const found: string[] = [];
  const relative = new Map<string, string>();
  for (const pid of new Set(networks.values())) {
    for (const line of readable(`/proc/${pid}/net/unix`).split("\n")) {
      const [, , , flags, , , inode, ...rest] = line.split(" ").filter(Boolean);
      const path = rest.join(" ");
      if (flags !== "00010000" || path === "" || path.startsWith("@")) continue;
      if (path.startsWith("/")) found.push(path);
      else relative.set(`socket:[${inode}]`, path);
    }
  }
  for (const pid of relative.size > 0 ? pids : []) {
    for (const fd of listed(`/proc/${pid}/fd`)) {
      const path = relative.get(linkAt(`/proc/${pid}/fd/${fd}`));
      if (path !== undefined) found.push(resolve(linkAt(`/proc/${pid}/cwd`), path));
    }
  }
  return found.filter(isSocket);
}

/** Which of these sockets are still there behind the wall, as covering them up did not work. */
export async function notCovered(wall: Wall, sockets: readonly string[]): Promise<string[]> {
  if (sockets.length === 0 || wall.kind === "sandbox-exec") return [];
  const look = 'for (const path of process.argv.slice(1)) try { if (require("fs").statSync(path).isSocket()) console.log(path); } catch {} console.log("looked");';
  const [program, ...args] = through(wall, [process.execPath, "-e", look, ...sockets], sockets);
  const said = (await saidBy(program!, args)).split("\n");
  return said.includes("looked") ? said.filter((line) => sockets.includes(line)) : [...sockets];
}

/** Nothing listens there, and the port names itself in the error. */
const DEAD_PROXY = "http://127.0.0.1:9";

/**
 * Changes the variables of a command to match. Where there is no wall, web requests are sent nowhere, this machine
 * excepted. But not those of the project's own tests: a mocked request never leaves the program, and a proxy breaks it.
 */
export function closeOff(env: Env, { wall, tests = false }: { wall?: Wall | undefined; tests?: boolean | undefined }): void {
  if (wall || !tests) for (const name of Object.keys(env)) if (/^(npm_config_)?(https?|all|ftp|no)?_?proxy$/i.test(name)) delete env[name];
  if (wall || !tests) sayOffline(env);
  // npm's news of a later version comes last, so it would push the result out of `npm test | tail -3`.
  env.npm_config_update_notifier = "false";
  if (wall?.closes === "machine") ownGradle(env);
  if (!wall && !tests) {
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "FTP_PROXY"]) env[name] = env[name.toLowerCase()] = DEAD_PROXY;
    env.NO_PROXY = env.no_proxy = ["localhost", "127.0.0.1", "::1", "0.0.0.0", hostname()].join(",");
    // Node reads the others only when it is told to.
    env.NODE_USE_ENV_PROXY = "1";
  }
  // Should a script point docker compose at the person's Docker again, it does not find their project.
  env.COMPOSE_PROJECT_NAME = "markscheme-check";
  for (const name of ["DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "CONTAINER_CONNECTION", "TESTCONTAINERS_HOST_OVERRIDE"]) delete env[name];
  env.DOCKER_HOST = env.CONTAINER_HOST = env.CONTAINERD_ADDRESS = CLOSED_DOCKER;
}

/** What a failing command says it could not reach that is closed to checks, by name. */
export function needsClosed(output: string): "Docker" | undefined {
  return output.includes("docker-is-closed-to-checks") || /Cannot connect to the Docker daemon|failed to connect to the docker API|Could not find a (?:valid Docker environment|working container runtime)|docker\.errors\.DockerException|Is the docker daemon running|Cannot connect to Podman|rootless Docker not found/i.test(output) ? "Docker" : undefined;
}
