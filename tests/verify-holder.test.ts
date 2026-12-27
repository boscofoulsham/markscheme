import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearHolder, makeHolder, stopLeftovers, sweepHolders, temporaryOf } from "../src/verify/holder.ts";
import { running } from "./running.ts";

let dir: string;
const before = { TMPDIR: process.env.TMPDIR, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ms-holder-")));
  process.env.TMPDIR = dir;
  // Under a folder called tmp there is no use in a cache, so both folders of a check are one.
  process.env.XDG_CACHE_HOME = join(dir, "tmp");
});
afterEach(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});
const src = (path: string): string => JSON.stringify(new URL(`../src/verify/${path}`, import.meta.url).href);
let checks = 0;
const until = async (done: () => boolean): Promise<void> => { for (let i = 0; i < 200 && !done(); i++) await new Promise((go) => setTimeout(go, 50)); };

describe.skipIf(process.platform !== "linux")("what a check leaves behind", () => {
  it("is swept up when it carries the mark of a markscheme that is gone, and nothing else is", () => {
    const mine = makeHolder();
    const made = spawnSync(process.execPath, ["--no-warnings", "-e", `import(${src("holder.ts")}).then((m) => console.log(m.makeHolder()))`], { encoding: "utf8", env: process.env }).stdout.trim();
    expect(existsSync(made)).toBe(true);
    // This process has the pid of one that made a folder before it, and started later.
    const reused = makeHolder();
    const owner = readFileSync(join(reused, ".markscheme-owner"), "utf8");
    writeFileSync(join(reused, ".markscheme-owner"), owner.replace(/\d+\n$/, "1\n"));
    // Its pid means nothing here.
    const container = makeHolder();
    writeFileSync(join(container, ".markscheme-owner"), owner.replace(/^\d+ \S+/, "999999999 pid:[1]"));
    const unmarked = join(dir, "markscheme-verify-abc123");
    mkdirSync(unmarked);
    utimesSync(unmarked, 0, 0);
    const other = join(dir, "somebody-elses");
    mkdirSync(other);
    writeFileSync(join(other, ".markscheme-owner"), owner.replace(/^\d+/, "999999999"));
    // Left by a call of an agent, a day ago and just now.
    for (const [name, at] of [["markscheme-agent-old", Date.now() / 1000 - 90_000], ["markscheme-agent-new", Date.now() / 1000]] as const) {
      mkdirSync(join(dir, name));
      utimesSync(join(dir, name), at, at);
    }
    sweepHolders();
    rmSync(join(dir, "tmp"), { recursive: true, force: true });
    expect(readdirSync(dir).sort()).toEqual(["markscheme-agent-new", basename(mine), basename(unmarked), basename(container), basename(other)].sort());
  });

  it("finds a daemon that wrote over its variables, by its folder or by a file it holds open", async () => {
    const holder = makeHolder();
    const words = [1, 2, 3].map((n) => `300.${process.pid}9${n}`);
    const start = (word: string, cwd: string, open: string): void => void spawnSync("sh", ["-c", `setsid env -i sleep ${word} ${open} & exit`], { cwd, stdio: "ignore" });
    start(words[0]!, holder, "");
    start(words[1]!, "/", `3>${temporaryOf(holder)}/log`);
    start(words[2]!, "/", "");
    await until(() => words.every(running));
    try {
      stopLeftovers(holder);
      expect(words.map(running)).toEqual([false, false, true]);
    } finally {
      spawnSync("pkill", ["-f", `sleep ${words[2]}`]);
    }
  });

  it.skipIf(/\/te?mp\//i.test(`${homedir()}/`))("keeps the copy in the person's own cache, and short paths in the system's folder", () => {
    // Nowhere under a folder called tmp, which the scratch folder of a test always is.
    const cache = mkdtempSync(join(homedir(), "ms-holder-cache-"));
    const copies = join(cache, "markscheme", "copies");
    process.env.XDG_CACHE_HOME = cache;
    try {
      const holder = makeHolder();
      expect(holder).toBe(join(copies, basename(holder)));
      expect(temporaryOf(holder)).toBe(join(dir, basename(holder)));
      expect([statSync(copies).mode & 0o777, statSync(holder).mode & 0o777, statSync(temporaryOf(holder)).mode & 0o777]).toEqual([0o700, 0o700, 0o700]);
      clearHolder(holder);
      expect([readdirSync(copies), readdirSync(dir)]).toEqual([[], []]);
      // One of a markscheme that is gone.
      const gone = spawnSync(process.execPath, ["--no-warnings", "-e", `import(${src("holder.ts")}).then((m) => console.log(m.makeHolder()))`], { encoding: "utf8", env: process.env }).stdout.trim();
      expect([existsSync(gone), existsSync(temporaryOf(gone))]).toEqual([true, true]);
      sweepHolders();
      expect([readdirSync(copies), readdirSync(dir)]).toEqual([[], []]);
      process.env.XDG_CACHE_HOME = join(cache, ".hidden");
      expect(makeHolder().startsWith(dir)).toBe(true);
      process.env.XDG_CACHE_HOME = cache;
      // Others can write in it, it is in a repository, or it cannot be made.
      chmodSync(copies, 0o777);
      expect(makeHolder().startsWith(dir)).toBe(true);
      chmodSync(copies, 0o700);
      spawnSync("git", ["init", "-q", cache]);
      expect(makeHolder().startsWith(dir)).toBe(true);
      writeFileSync(join(cache, "file"), "");
      process.env.XDG_CACHE_HOME = join(cache, "file");
      expect(makeHolder().startsWith(dir)).toBe(true);
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  });

  /** A check whose proof starts a daemon and goes on for good. */
  const check = (walled: boolean): { child: ReturnType<typeof spawn>; word: string } => {
    const repo = join(dir, "repo");
    const word = `300.${process.pid}${++checks}`;
    mkdirSync(repo);
    writeFileSync(join(repo, "a.txt"), "a\n");
    writeFileSync(join(repo, "d.sh"), `(setsid sh -c 'sleep ${word} & exit' >/dev/null 2>&1 &)\nsleep 300\n`);
    const code = `import(${src("settle.ts")}).then((m) => m.settleFindings({ ${walled ? "" : `wall: { why: "made up" }, `}input: { task: "", claims: [{ text: "a" }], files_changed: [], commands_run: [] }, repo: ${JSON.stringify(repo)}, findings: [{ claim: 0, verdict: "verified", reason: "r", proofs: [{ command: "sh d.sh", exit_code: 0, output_contains: "" }] }] }))`;
    return { child: spawn(process.execPath, ["--no-warnings", "-e", code], { env: process.env, stdio: "ignore" }), word };
  };

  it.each([["SIGINT", true], ["SIGTERM", true], ["SIGTERM", false]] as const)("is nothing after %s: neither a daemon nor a folder (with a wall: %s)", async (signal, walled) => {
    const { child, word } = check(walled);
    await until(() => running(word));
    const ended = new Promise((done) => { child.on("exit", done); });
    child.kill(signal);
    await ended;
    expect(running(word)).toBe(false);
    expect(readdirSync(dir).filter((name) => name.startsWith("markscheme-"))).toEqual([]);
  }, 30_000);

  it.each([true, false])("is swept up by the next check after a hard kill (with a wall: %s)", async (walled) => {
    const { child, word } = check(walled);
    await until(() => running(word));
    const ended = new Promise((done) => { child.on("exit", done); });
    child.kill("SIGKILL");
    await ended;
    expect(running(word)).toBe(true);
    expect(readdirSync(dir).filter((name) => name.startsWith("markscheme-verify-"))).toHaveLength(1);
    sweepHolders();
    expect(running(word)).toBe(false);
    expect(readdirSync(dir).filter((name) => name.startsWith("markscheme-verify-"))).toEqual([]);
  }, 30_000);
});
