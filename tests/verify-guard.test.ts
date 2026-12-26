import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shellGuard } from "../src/verify/guard.ts";

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "ms-guard-")); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

/** As Claude Code starts it: a stdin that stays open and never says anything. */
function run(command: string, limitMs?: number): Promise<{ code: number | null; out: string; ms: number }> {
  const guard = shellGuard(join(dir, "shell"), "/bin/bash", limitMs);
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

  it("takes the command with it when it is stopped itself", async () => {
    const guard = shellGuard(join(dir, "shell"), "/bin/bash");
    const child = spawn(guard, ["echo $$; exec sleep 300"], { cwd: dir, stdio: ["pipe", "pipe", "ignore"] });
    const pid = await new Promise<string>((done) => { child.stdout.once("data", (text) => { done(String(text).trim()); }); });
    const gone = new Promise((done) => { child.on("exit", done); });
    child.kill("SIGTERM");
    await gone;
    expect(alive(pid)).toBe(false);
  }, 30_000);
});
