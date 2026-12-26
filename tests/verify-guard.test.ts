import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { refusalsIn, shellGuard, type GuardSettings } from "../src/verify/guard.ts";
import { findWall } from "../src/verify/wall.ts";

const { wall } = await findWall(process.env);

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "ms-guard-")); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

/** As Claude Code starts it: a stdin that stays open and never says anything. */
function run(command: string, limitMs = 120_000, more: Partial<GuardSettings> = {}): Promise<{ code: number | null; out: string; ms: number }> {
  const guard = shellGuard(join(dir, "shell"), { bash: "/bin/bash", limitMs, wall, project: "markscheme-00000000", ...more });
  return new Promise((done) => {
    const started = performance.now();
    const child = spawn(guard, [command], { cwd: dir, stdio: ["pipe", "pipe", "pipe"], detached: true });
    let out = "";
    child.stdout.on("data", (text) => { out += String(text); });
    child.stderr.on("data", (text) => { out += String(text); });
    const giveUp = setTimeout(() => { process.kill(-child.pid!, "SIGKILL"); }, 12_000);
    child.on("close", (code) => { clearTimeout(giveUp); child.stdin.destroy(); done({ code, out, ms: performance.now() - started }); });
  });
}
const alive = (pid: string): boolean => { try { return !/^Z/.test(execFileSync("ps", ["-o", "stat=", "-p", pid], { encoding: "utf8" }).trim()); } catch { return false; } };

describe.skipIf(process.platform === "win32")("the guard in front of the checker's shell", () => {
  it("does not wait for input that will never come, and leaves heredocs alone", async () => {
    // Claude Code closes stdin itself, but not when the command holds a heredoc.
    const late = await run("cat > a.go && wc -c <<'EOF'\npackage x\nEOF");
    expect(late).toMatchObject({ code: 0 });
    expect(late.out.trim()).toBe("10");
    expect((await run("cat > b.go <<'EOF'\npackage x\nEOF\nread x; cat b.go; exit 3")).out).toBe("package x\n");
  }, 30_000);

  it("ends with the command's own code", async () => {
    expect((await run("exit 3")).code).toBe(3);
    expect((await run("kill -TERM $$")).code).toBe(143);
  }, 30_000);

  it("stops a command that never ends, and all it started, and says so", async () => {
    const ran = await run("setsid sleep 300 & echo $! > other; sleep 300 | cat", 1000);
    expect(ran.code).toBe(124);
    expect(ran.out).toContain("markscheme stopped it after 1 s");
    expect(ran.ms).toBeLessThan(9000);
    expect(existsSync(join(dir, "other"))).toBe(true);
    expect(alive(readFileSync(join(dir, "other"), "utf8").trim())).toBe(false);
  }, 30_000);

  it.skipIf(!wall || wall.closes !== "machine")("puts every command behind the wall, as Claude Code writes it", async () => {
    let calls = 0;
    const service = createServer((c) => { calls++; c.end(); });
    await new Promise<void>((done) => { service.listen(0, "127.0.0.1", done); });
    const { port } = service.address() as { port: number };
    const ran = await run(`shopt -u extglob 2>/dev/null || true && eval 'node -e "fetch(\\"http://127.0.0.1:${port}\\",{method:\\"POST\\"}).catch(e=>console.log(e.cause.code))"; echo $TMPDIR' < /dev/null && pwd -P >| ${join(dir, "cwd")}`, undefined, { tmp: dir });
    service.close();
    expect(ran).toMatchObject({ code: 0, out: `ECONNREFUSED\n${dir}\n` });
    expect(readFileSync(join(dir, "cwd"), "utf8").trim()).toBe(dir);
    expect(calls).toBe(0);
  }, 30_000);

  it("refuses a push, says whose limit that is, and keeps what it refused", async () => {
    const refusals = join(dir, "refusals");
    const ran = await run("git push", undefined, { refusals });
    expect(ran.code).toBe(126);
    expect(ran.out).toMatch(/^markscheme did not run it: .*That is a limit of markscheme's, and says nothing about the claim/);
    expect(refusalsIn(refusals)).toEqual(['"git push" writes to a remote repository']);
    expect(refusalsIn(refusals)).toEqual([]);
  }, 30_000);

  it("takes the command with it when it is stopped itself", async () => {
    const guard = shellGuard(join(dir, "shell"), { bash: "/bin/bash", limitMs: 120_000, wall, project: "markscheme-00000000" });
    const child = spawn(guard, ["echo $$; exec sleep 300"], { cwd: dir, stdio: ["pipe", "pipe", "ignore"] });
    const pid = await new Promise<string>((done) => { child.stdout.once("data", (text) => { done(String(text).trim()); }); });
    const gone = new Promise((done) => { child.on("exit", done); });
    child.kill("SIGTERM");
    await gone;
    expect(alive(pid)).toBe(false);
  }, 30_000);
});
