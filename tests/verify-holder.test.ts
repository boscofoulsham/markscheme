import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeHolder, sweepHolders } from "../src/verify/holder.ts";

let dir: string;
let before: string | undefined;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ms-holder-")));
  before = process.env.TMPDIR;
  process.env.TMPDIR = dir;
});
afterEach(() => {
  if (before === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = before;
  rmSync(dir, { recursive: true, force: true });
});
const src = (path: string): string => JSON.stringify(new URL(`../src/verify/${path}`, import.meta.url).href);
const gone = (pid: string): boolean => { try { return / Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return true; } };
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
    sweepHolders();
    expect(readdirSync(dir).sort()).toEqual([basename(mine), basename(unmarked), basename(container), basename(other)].sort());
  });

  /** A check whose proof starts a daemon and goes on for good. */
  const check = (): { child: ReturnType<typeof spawn>; pid: () => string } => {
    const repo = join(dir, "repo");
    const pid = join(dir, "pid");
    mkdirSync(repo);
    writeFileSync(join(repo, "a.txt"), "a\n");
    writeFileSync(join(repo, "d.sh"), `(setsid sh -c 'sleep 300 & echo $! > ${pid}; exit' >/dev/null 2>&1 &)\nsleep 300\n`);
    const code = `import(${src("settle.ts")}).then((m) => m.settleFindings({ input: { task: "", claims: [{ text: "a" }], files_changed: [], commands_run: [] }, repo: ${JSON.stringify(repo)}, findings: [{ claim: 0, verdict: "verified", reason: "r", proofs: [{ command: "sh d.sh", exit_code: 0, output_contains: "" }] }] }))`;
    return { child: spawn(process.execPath, ["--no-warnings", "-e", code], { env: process.env, stdio: "ignore" }), pid: () => { try { return readFileSync(pid, "utf8").trim(); } catch { return ""; } } };
  };

  it.each(["SIGINT", "SIGTERM"] as const)("is nothing after %s: neither a daemon nor a folder", async (signal) => {
    const { child, pid } = check();
    await until(() => pid() !== "");
    const ended = new Promise((done) => { child.on("exit", done); });
    child.kill(signal);
    await ended;
    expect(pid()).toMatch(/^\d+$/);
    expect(gone(pid())).toBe(true);
    expect(readdirSync(dir).filter((name) => name.startsWith("markscheme-"))).toEqual([]);
  }, 30_000);

  it("is swept up by the next check after a hard kill", async () => {
    const { child, pid } = check();
    await until(() => pid() !== "");
    const ended = new Promise((done) => { child.on("exit", done); });
    child.kill("SIGKILL");
    await ended;
    expect(gone(pid())).toBe(false);
    expect(readdirSync(dir).filter((name) => name.startsWith("markscheme-verify-"))).toHaveLength(1);
    sweepHolders();
    expect(gone(pid())).toBe(true);
    expect(readdirSync(dir).filter((name) => name.startsWith("markscheme-verify-"))).toEqual([]);
  }, 30_000);
});
