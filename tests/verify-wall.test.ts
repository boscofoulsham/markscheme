import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeOff, findWall, linuxWalls, macProfile, missingNote, needsClosed, notCovered, socketsToClose, through, whatHolds, type Wall } from "../src/verify/wall.ts";
import { runCommand } from "../src/verify/replay.ts";
import { settleFindings } from "../src/verify/settle.ts";
import { killTree } from "../src/util/process-tree.ts";
import { running } from "./running.ts";

const has = (program: string): boolean => spawnSync("sh", ["-c", `command -v ${program}`]).status === 0;
const linux = process.platform === "linux";
const { wall: here } = await findWall(process.env);
const named = (wall: Wall): string => `${wall.kind}${wall.asRoot ? " as root" : ""}${wall.processes ? "" : ", without the part for processes"}`;
const all = linux ? linuxWalls(process.env, []) : [];
const holding: Wall[] = [];
for (const wall of all) if ((await whatHolds(wall)) === undefined) holding.push(wall);
let words = 0;
/** A time for `sleep` that no other program has. */
const long = (): string => `300.${process.pid}${++words}`;

describe.skipIf(!linux)("the wall on Linux", () => {
  let dir: string;
  let service: Server;
  let sock: Server;
  let port = 0;
  let calls = 0;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ms-wall-"));
    service = createServer((c) => { calls++; c.end("the person's own service"); });
    await new Promise<void>((done) => { service.listen(0, "127.0.0.1", done); });
    port = (service.address() as { port: number }).port;
    sock = createServer((c) => { calls++; c.end("the person's own database"); });
    await new Promise<void>((done) => { sock.listen(join(dir, "db.sock"), done); });
  });
  afterAll(() => {
    service.close();
    sock.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const run = (wall: Wall, command: string, timeoutMs = 20_000) => runCommand(command, { cwd: dir, env: { PATH: process.env.PATH }, timeoutMs, behind: (argv) => through(wall, argv, socketsToClose({})) });
  const ask = (to: string): string => `node -e 'require("net").connect(${to}).on("data",d=>console.log(String(d))).on("error",e=>{console.log(e.code);process.exit(3)})'`;

  it("is looked for in every way that this system has the programs for", () => {
    expect(all.length > 0).toBe(has("unshare") || has("bwrap"));
  });

  describe.each(all.map((wall) => [named(wall), wall] as const))("%s", (_name, wall) => {
    it("holds, or is not used", async () => {
      const holds = await whatHolds(wall);
      if (holds === undefined) expect((await run(wall, ask(`${port},"127.0.0.1"`))).output).toMatch(/ECONNREFUSED/);
    }, 30_000);
  });

  it("is the first that holds, so one with the part for processes where the system allows it", () => {
    expect(here).toEqual(holding[0]);
  });

  describe.each(holding.map((wall) => [named(wall), wall] as const))("%s, which holds", (_name, wall) => {
    it("lets a server inside answer, and nothing outside it", async () => {
      expect((await run(wall, `node -e 'const s=require("http").createServer((q,r)=>r.end("mine")).listen(0,"127.0.0.1",async()=>{console.log(await (await fetch("http://localhost:"+s.address().port)).text());s.close()})'`)).output).toBe("mine\n");
      expect(await run(wall, ask(`${port},"127.0.0.1"`))).toMatchObject({ exitCode: 3, output: "ECONNREFUSED\n" });
      expect(await run(wall, ask('80,"192.0.2.1"'))).toMatchObject({ exitCode: 3, output: "ENETUNREACH\n" });
      expect(calls).toBe(0);
    }, 30_000);

    it("closes the sockets of services on this machine too", async () => {
      expect((await run(wall, ask(`"${dir}/db.sock"`))).exitCode).toBe(3);
      expect(calls).toBe(0);
      // Those that the command makes itself work.
      expect((await run(wall, `node -e 'const s=require("net").createServer(c=>c.end("mine")).listen("own.sock",()=>require("net").connect("own.sock").on("data",d=>{console.log(String(d));s.close()}))'`)).output).toBe("mine\n");
    }, 30_000);

    it("closes those made with a relative path, and those of a program with a network of its own", async () => {
      const listen = (path: string): string => `require("net").createServer((c) => c.end("theirs")).listen(${JSON.stringify(path)}, () => console.log("up")); setTimeout(() => {}, 60000)`;
      const [program, ...args] = through(wall, [process.execPath, "-e", listen(join(dir, "ns.sock"))], []);
      const others = [spawn(process.execPath, ["-e", listen("rel.sock")], { cwd: dir }), spawn(program!, args)];
      try {
        await Promise.all(others.map((child) => new Promise((done) => { child.stdout.once("data", done); })));
        for (const name of ["rel.sock", "ns.sock"]) {
          expect(spawnSync("sh", ["-c", ask(`"${join(dir, name)}"`)], { encoding: "utf8" }).stdout, name).toBe("theirs\n");
          expect((await run(wall, ask(`"${join(dir, name)}"`))).exitCode, name).toBe(3);
        }
      } finally {
        for (const child of others) child.kill("SIGKILL");
        for (const name of ["rel.sock", "ns.sock"]) rmSync(join(dir, name), { force: true });
      }
    }, 30_000);

    it("finds out when a socket could not be closed", async () => {
      const sockets = [join(dir, "db.sock")];
      expect(await notCovered(wall, sockets)).toEqual([]);
      const fake = join(dir, "fake");
      mkdirSync(fake, { recursive: true });
      writeFileSync(join(fake, "mount"), "#!/bin/sh\nexit 32\n", { mode: 0o755 });
      const failing = linuxWalls({ PATH: `${fake}:${process.env.PATH}` }, []).find((w) => named(w) === named(wall));
      if (wall.kind !== "unshare" || !failing) return;
      expect(await notCovered(failing, sockets)).toEqual(sockets);
      const result = await settleFindings({ input: { task: "", claims: [{ text: "a" }], files_changed: [], commands_run: [] }, findings: [], repo: fake, env: { ...process.env, DOCKER_HOST: `unix://${sockets[0]}` }, wall: { wall: failing } });
      expect(result.warnings.join()).toMatch(/could not be closed to checks, so a program that a check runs can reach them: .*db\.sock/);
    }, 30_000);

    it("finds localhost for a program that asks for an address beside 127.0.0.1", async () => {
      if (!has("python3") || wall.kind !== "unshare") return;
      expect((await run(wall, `python3 -c 'import socket as s; print(s.getaddrinfo("localhost", 80, s.AF_INET, s.SOCK_STREAM, 0, s.AI_ADDRCONFIG)[0][4][0])'`)).output).toBe("127.0.0.1\n");
    }, 30_000);

    it("lets a program find itself by multicast", async () => {
      if (!has("ip") || wall.kind !== "unshare") return;
      const code = `const s = require("dgram").createSocket({ type: "udp4", reuseAddr: true }); s.on("message", (m) => { console.log(String(m)); s.close(); }); s.bind(6353, () => { s.addMembership("224.0.0.251"); s.send("hi", 6353, "224.0.0.251"); })`;
      expect((await run(wall, `node -e '${code}'`, 5000)).output).toBe("hi\n");
    }, 30_000);

    it("changes nothing else: who runs it, where, its files, its code and its output", async () => {
      const id = spawnSync("id", ["-u"], { encoding: "utf8" }).stdout;
      const ran = await run(wall, "id -u; pwd; echo a > made; echo err >&2; exit 7");
      expect(ran).toMatchObject({ exitCode: 7, output: `${id}${dir}\nerr\n`, timedOut: false });
      expect(readFileSync(join(dir, "made"), "utf8")).toBe("a\n");
    }, 30_000);

    it("lets the time limit stop everything that was started inside", async () => {
      const [one, two] = [long(), long()];
      const stopped = run(wall, `setsid sleep ${one} & sleep ${two}`, 1500);
      await new Promise((done) => setTimeout(done, 1000));
      expect([running(one), running(two)]).toEqual([true, true]);
      expect(await stopped).toMatchObject({ timedOut: true });
      expect([running(one), running(two)]).toEqual([false, false]);
    }, 30_000);

    it.skipIf(!wall.processes)("shows a command no process but its own, and lets it stop no other", async () => {
      const word = long();
      const theirs = spawn("sleep", [word]);
      try {
        const ran = await run(wall, `kill ${theirs.pid}; kill -9 ${theirs.pid}; pkill -9 -x sleep; pkill -9 -f 'sleep ${word.slice(0, 6)}[0-9]'; killall -9 sleep; kill -9 -1; true`);
        expect(ran.output.match(/No such process/g)).toHaveLength(3);
        expect((await run(wall, "ps -e -o comm= | tr '\\n' ' '; echo $$; sleep 5 & until pgrep -x sleep >/dev/null; do :; done; pgrep -x sleep | wc -l; [ \"$(pgrep -x sleep)\" = $! ] && echo same; kill $!; wait $!; echo $?")).output).toMatch(/^sh bash ps (?:tr|bash) \d+\n1\nsame\n143\n$/);
        expect(running(word)).toBe(true);
        expect(theirs.exitCode ?? theirs.signalCode).toBeNull();
      } finally {
        theirs.kill("SIGKILL");
      }
    }, 30_000);

    it.skipIf(!wall.processes)("gives the code that a shell gives for a signal, and adds no words of its own", async () => {
      for (const [command, code] of [["kill -TERM $$", 143], ["kill -SEGV $$", 139], ["kill -9 $$", 137], ["exec node -e 'process.abort()' 2>/dev/null", 134], ["exit 124", 124], ["trap 'echo bye; exit 5' TERM; kill $$; sleep 1", 5]] as const) {
        expect(await run(wall, command), command).toMatchObject({ exitCode: code, output: code === 5 ? "bye\n" : "" });
      }
    }, 30_000);

    it.skipIf(!wall.processes)("clears up orphans, and ends what outlives the command after a moment to say its last words", async () => {
      expect((await run(wall, "(setsid sleep 0.1 &); (sleep 0.1 &); sleep 0.6; ps -e -o stat= | grep -c Z")).output).toBe("0\n");
      expect((await run(wall, "exec > >(sleep 0.2; cat; echo last); echo first")).output).toBe("first\nlast\n");
      const word = long();
      const ran = await run(wall, `(setsid sleep ${word} >/dev/null 2>&1 &); sleep 0.2; exit 4`);
      expect(ran).toMatchObject({ exitCode: 4, output: "" });
      expect(ran.ms).toBeLessThan(3000);
      expect(running(word)).toBe(false);
    }, 30_000);

    it.skipIf(!wall.processes)("ends all of it when the check is killed, also what left its session", async () => {
      const word = long();
      const [program, ...args] = through(wall, ["sh", "-c", `setsid sleep ${word} & echo up; sleep ${word}`], []);
      const child = spawn(program!, args);
      await new Promise((done) => { child.stdout.once("data", done); });
      expect(running(word)).toBe(true);
      // Not the wall's program alone: where AppArmor puts bubblewrap under a profile of its own, what it starts outlives it.
      killTree(child.pid);
      for (let i = 0; i < 100 && running(word); i++) await new Promise((done) => setTimeout(done, 20));
      expect(running(word)).toBe(false);
    }, 30_000);

    it.skipIf(!wall.processes)("does not let a server take the lock file of another for a left one", async () => {
      // As Postgres does: a pid that does not run means that the file can go.
      const lock = join(dir, "db.sock.lock");
      writeFileSync(lock, `${process.pid}\n`);
      const ran = await run(wall, `cat db.sock.lock; kill -0 ${process.pid} || rm -f db.sock.lock db.sock; echo mine > other.lock; rm other.lock && echo gone`);
      expect(ran.output).toMatch(new RegExp(`^${process.pid}\n[^]*busy[^]*busy[^]*\ngone\n$`));
      expect(readFileSync(lock, "utf8")).toBe(`${process.pid}\n`);
      rmSync(lock);
    }, 30_000);

    it("works for an ordinary user as well, who stays that user", async () => {
      if (process.getuid?.() !== 0 || !has("setpriv")) return;
      const user = mkdtempSync(join(tmpdir(), "ms-wall-user-"));
      spawnSync("chmod", ["755", user]);
      const wallFor = linuxWalls(process.env, [], { uid: 65534, gid: 65534 }).find((w) => w.kind === "unshare");
      const argv = through(wallFor!, ["sh", "-c", "id -u; id -g; grep -c lo: /proc/net/dev; grep CapEff /proc/self/status"], []);
      const ran = spawnSync("setpriv", ["--reuid", "65534", "--regid", "65534", "--clear-groups", ...argv], { encoding: "utf8", cwd: user });
      rmSync(user, { recursive: true, force: true });
      if (/not permitted|denied/.test(ran.stderr)) return;
      expect(ran.stdout).toBe("65534\n65534\n1\nCapEff:\t0000000000000000\n");
    }, 30_000);
  });

  it("is not claimed where the system does not allow one", async () => {
    const fake = join(dir, "unshare");
    writeFileSync(fake, "#!/bin/sh\necho 'unshare: unshare failed: Operation not permitted' >&2\nexit 1\n", { mode: 0o755 });
    const found = await findWall({ PATH: dir }, { fresh: true, folders: [] });
    expect(found.wall).toBeUndefined();
    expect(found.why).toBeTruthy();
    expect(missingNote(found)).toContain("the network is not closed to checks here");
  }, 30_000);

  it("goes without the part for processes where the system does not allow that, and says so", async () => {
    // A container that covers parts of /proc lets nobody mount a new one.
    const real = spawnSync("sh", ["-c", "command -v unshare"], { encoding: "utf8" }).stdout.trim();
    if (real === "" || !holding.some((wall) => wall.kind === "unshare" && !wall.processes)) return;
    writeFileSync(join(dir, "unshare"), `#!/bin/sh\ncase " $* " in *" --mount-proc "*) echo 'unshare: mount /proc failed: Operation not permitted' >&2; exit 1;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
    const found = await findWall({ PATH: `${dir}:/usr/bin:/bin` }, { fresh: true, folders: [] });
    expect(found.wall).toMatchObject({ program: join(dir, "unshare"), closes: "machine" });
    expect(found.wall?.processes).toBeFalsy();
    expect(missingNote(found)).toMatch(/^the programs of this machine are not closed to checks here \(.*mount \/proc failed: Operation not permitted\)/);
    expect(missingNote({ wall: holding[0]! })).toBeUndefined();
  }, 30_000);

  it("is not believed when the program only pretends", async () => {
    // Runs what it is given, with no wall round it.
    writeFileSync(join(dir, "unshare"), "#!/bin/sh\nwhile [ \"${1#-}\" != \"$1\" ]; do shift; done\nexec \"$@\"\n", { mode: 0o755 });
    expect((await findWall({ PATH: `${dir}:/usr/bin:/bin` }, { fresh: true, folders: [] })).wall?.program).not.toBe(join(dir, "unshare"));
  }, 30_000);
});

describe("Docker", () => {
  it("is out of reach, by every name it goes by", () => {
    const env: Record<string, string | undefined> = { DOCKER_HOST: "tcp://10.0.0.1:2375", DOCKER_CONTEXT: "prod", DOCKER_TLS_VERIFY: "1", CONTAINER_CONNECTION: "x", COMPOSE_PROJECT_NAME: "shop", HTTPS_PROXY: "http://proxy" };
    closeOff(env, { wall: here });
    expect(env.DOCKER_HOST).toMatch(/^unix:\/\/.*docker-is-closed/);
    expect(env.CONTAINER_HOST).toBe(env.DOCKER_HOST);
    expect(env.DOCKER_CONTEXT).toBeUndefined();
    expect(env.CONTAINER_CONNECTION).toBeUndefined();
    expect(env.COMPOSE_PROJECT_NAME).not.toBe("shop");
    if (linux) expect(socketsToClose({ DOCKER_HOST: "unix:///tmp" })).toContain("/tmp");
  });

  it("is recognised as what a failing command lacked", () => {
    const env: Record<string, string | undefined> = {};
    closeOff(env, {});
    const said = `Cannot connect to the Docker daemon at ${env.DOCKER_HOST}. Is the docker daemon running?`;
    for (const text of [said, "Error: Could not find a valid Docker environment", "docker.errors.DockerException: Error while fetching server API version: ('Connection aborted.', FileNotFoundError(2, 'No such file or directory'))", "Could not find a working container runtime strategy", "failed to connect to the docker API at unix:///var/run/docker.sock"]) expect(needsClosed(text)).toBe("Docker");
    for (const text of ["docker: 3 passed", "Cannot connect to the database"]) expect(needsClosed(text)).toBeUndefined();
  });
});

describe("without a wall", () => {
  it("sends web requests nowhere, those of Node among them", () => {
    const env: Record<string, string | undefined> = { https_proxy: "http://proxy.example:3128" };
    closeOff(env, {});
    expect(env).toMatchObject({ HTTPS_PROXY: "http://127.0.0.1:9", https_proxy: "http://127.0.0.1:9", NODE_USE_ENV_PROXY: "1" });
    expect(env.NO_PROXY).toContain("127.0.0.1");
  });
  it("leaves the project's own tests the variables that they always have", () => {
    const env: Record<string, string | undefined> = { https_proxy: "http://proxy.example:3128", DOCKER_CONTEXT: "prod" };
    closeOff(env, { tests: true });
    expect(env.npm_config_update_notifier).toBe("false");
    expect(env.https_proxy).toBe("http://proxy.example:3128");
    expect(env.HTTPS_PROXY ?? env.NODE_USE_ENV_PROXY ?? env.DOCKER_CONTEXT).toBeUndefined();
  });
  it("sets no proxy where there is one, as nothing gets out in any case", () => {
    const env: Record<string, string | undefined> = { https_proxy: "http://proxy.example:3128", NO_PROXY: "x" };
    closeOff(env, { wall: { kind: "unshare", program: "/usr/bin/unshare", closes: "machine" } });
    expect(Object.keys(env).filter((name) => /proxy/i.test(name))).toEqual([]);
  });
});

describe("build tools", () => {
  const home = mkdtempSync(join(tmpdir(), "ms-gradle-"));
  afterAll(() => { rmSync(home, { recursive: true, force: true }); });
  it("are told that there is no network, but for the project's own tests where there is no wall", () => {
    for (const [how, said] of [[{ wall: here }, true], [{}, true], [{ tests: true }, false], [{ wall: here, tests: true }, true]] as const) {
      if ("wall" in how && !here) continue;
      const env: Record<string, string | undefined> = {};
      closeOff(env, how);
      expect(env.UV_OFFLINE === "1" && env.npm_config_fetch_retries === "0" && env.CARGO_NET_OFFLINE === "true").toBe(said);
    }
  });
  it("get a Gradle home of their own behind the wall, where the person's daemon cannot lock them out", () => {
    const theirs = join(home, ".gradle");
    mkdirSync(join(theirs, "caches/modules-2"), { recursive: true });
    writeFileSync(join(theirs, "gradle.properties"), "a=b\n");
    mkdirSync(join(home, "t"));
    const wall = { kind: "unshare", program: "/x", closes: "machine" } as const;
    for (let i = 0; i < 2; i++) {
      const env: Record<string, string | undefined> = { HOME: home, TMPDIR: join(home, "t") };
      closeOff(env, { wall, tests: true });
      expect(env).toMatchObject({ GRADLE_USER_HOME: join(home, "t/gradle"), GRADLE_RO_DEP_CACHE: join(theirs, "caches") });
      expect(readFileSync(join(home, "t/gradle/gradle.properties"), "utf8")).toBe("a=b\n");
    }
    // Without a wall the daemon can be reached.
    const env: Record<string, string | undefined> = { HOME: home, TMPDIR: join(home, "t") };
    closeOff(env, {});
    expect(env.GRADLE_USER_HOME).toBeUndefined();
  });
});

describe("the wall on a Mac (its text only: not run on a Mac)", () => {
  it("denies the network but for this machine, and Docker's sockets last, as the last rule that fits is the one that counts", () => {
    const profile = macProfile(["/private/var/run/docker.sock", '/Users/a "b"/x.sock']);
    const lines = profile.split("\n");
    expect(lines.slice(0, 3)).toEqual(["(version 1)", "(allow default)", "(deny network-outbound)"]);
    expect(profile).toContain('(allow network-outbound (remote ip "localhost:*"))');
    expect(profile).toContain("(allow network-outbound (remote unix-socket))");
    expect(lines.at(-1)).toBe('(deny network-outbound (literal "/private/var/run/docker.sock") (literal "/Users/a \\"b\\"/x.sock"))');
    expect(macProfile([])).not.toContain("literal");
    expect(profile).not.toContain("signal");
    expect(macProfile([], true).split("\n").slice(2, 4)).toEqual(["(deny signal)", "(allow signal (target same-sandbox))"]);
  });
  it("is put in front of the command", () => {
    const wall: Wall = { kind: "sandbox-exec", program: "/usr/bin/sandbox-exec", closes: "outside" };
    expect(through(wall, ["/bin/bash", "-c", "x"], [])).toEqual(["/usr/bin/sandbox-exec", "-p", macProfile([]), "/bin/bash", "-c", "x"]);
    expect(through({ ...wall, processes: true }, ["x"], [])[2]).toBe(macProfile([], true));
  });
});
