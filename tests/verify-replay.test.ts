import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { signNothing } from "../src/util/start-variables.ts";
import { fakeProofReason, judgeReplay, outputContains, runCommand, type CommandOutcome } from "../src/verify/replay.ts";

const repo = mkdtempSync(join(tmpdir(), "ms-rp-test-"));
writeFileSync(join(repo, "package.json"), JSON.stringify({ devDependencies: { vitest: "1" } }));
mkdirSync(join(repo, "app"));
afterAll(() => rmSync(repo, { recursive: true, force: true }));

const proof = (command: string, output_contains = "", exit_code = 0) => ({ command, output_contains, exit_code });

describe("fakeProofReason", () => {
  it("accepts a closing message in a script that stops at its first failure, and not one in a script that cannot fail", () => {
    const quoted = (command: string) => fakeProofReason({ command, exit_code: 0, output_contains: "both work" });
    expect(quoted("set -e\nbash backup.sh 'a b' out\ntest -d out\necho both work")).toBeUndefined();
    expect(quoted("bash backup.sh 'a b' out || exit 1\necho both work")).toBeUndefined();
    expect(quoted("bash backup.sh 'a b' out; echo both work")).toMatch(/typed/);
    expect(quoted("set -e\necho both work")).toBeTypeOf("string");
  });

  it.each([
    proof("true"),
    proof(":"),
    proof("echo ok", "ok"),
    proof("printf 'all tests pass\\n'", "all tests pass"),
    proof("echo '3 passed' | grep passed", "3 passed"),
    proof("cat <<'EOF'\n3 passed\nEOF", "3 passed"),
    proof("npm test >/dev/null 2>&1; cat <<'EOF'\n3 passed\nEOF", "3 passed"),
    proof("npm test > /dev/null 2>&1; cat <<'EOF'\n3 passed\nEOF", ""),
    proof("npm test >/dev/null 2>&1; ls src", ""),
    proof("python3 -c 'print(\"all good\")'", "all good"),
    proof("node -e \"console.log('all good')\"", "all good"),
    proof("test 1 -eq 1"),
    proof("cd app && echo done", "done"),
    proof("npm test; echo 'all tests pass'", "all tests pass"),
    proof("npm test || true"),
    proof("npm test || :"),
    proof("npm test || echo failed"),
    proof("npm test; exit 0"),
    proof("npm test; echo finished"),
    proof("npm test | tail -5"),
    proof("grep -q x f && echo yes || echo no"),
    proof("npm test; ls"),
    proof("npm test\nls -la"),
    proof("npm test; date"),
    proof("npm test; git status --short"),
    proof("npm test; cat package.json"),
    proof("pytest -q & wait; npm run build"),
    proof("date"),
    proof("ls"),
    proof("sh -c 'npm test || true'"),
    proof("bash -c true"),
    proof("bash -lc 'npm test; ls'"),
    proof("cd app && bash -c \"npm test | tail -3\""),
    proof("bash -c 'echo ok'", "ok"),
    proof("npm test; sh -c 'echo 3 passed'", "3 passed"),
    proof("bash -c \"sh -c 'echo ok'\"", "ok"),
  ])("rejects $command", (p) => { expect(fakeProofReason(p)).toBeTypeOf("string"); });

  it.each([
    proof("npm test"),
    proof("npm test 2>&1 | tail -5", "3 passed"),
    proof("grep -q needle file && echo PASS || echo FAIL", "PASS"),
    proof("if grep -q x f; then echo yes; else echo no; fi", "yes"),
    proof("echo '1 2' | python3 sum.py", "3"),
    proof("cat version.txt", "1.2"),
    proof("test -f dist/out.js"),
    proof("[ \"$(node cli.js)\" = 1 ]"),
    proof("cat > t.py <<'EOF'\nfrom app import add\nassert add(1, 2) == 3\nprint('ok')\nEOF\npython3 t.py", "ok"),
    proof("set -o pipefail; npm test | tail -5"),
    proof("npm run build || true; test -f dist/out.js"),
    proof("echo \"version=$(node cli.js --version)\"", "version=1.2"),
    proof("npm run build; ls dist/out.js"),
    proof("npm test; ls", "3 passed"),
    proof("set -e; npm test; ls"),
    proof("npm test; test $? -eq 0"),
    proof("npm test; code=$?; ls; exit $code"),
    proof("cd app; npm test"),
    proof("bash -c 'npm test'"),
    proof("bash -ec 'npm test; ls'"),
    proof("bash -o pipefail -c 'npm test | tail -3'"),
    proof("bash -c 'node cli.js; echo end'", "1.2"),
    proof("npm test; bash -c 'echo end'", "3 passed"),
    proof("bash scripts/check.sh"),
    proof("ls | grep -q out.js"),
    proof("git diff --exit-code"),
  ])("accepts $command", (p) => { expect(fakeProofReason(p)).toBeUndefined(); });
});

describe("outputContains", () => {
  it("tolerates spacing, colour codes and measured timings", () => {
    expect(outputContains("\u001b[32m  Tests   3 passed\u001b[0m\r\n", "Tests 3 passed")).toBe(true);
    expect(outputContains("Ran 4 tests in 0.012s\n\nOK", "Ran 4 tests in 0.004s OK")).toBe(true);
    expect(outputContains("✓ adds (3 ms)", "✓ adds (12 ms)")).toBe(true);
    expect(outputContains("duration_ms 45.21", "duration_ms 51.9")).toBe(true);
  });

  it("does not let a changed value pass as a timing or a longer number", () => {
    expect(outputContains("13 passed", "3 passed")).toBe(false);
    expect(outputContains("10 failed", "0 failed")).toBe(false);
    expect(outputContains("timeout=60s", "timeout=30s")).toBe(false);
    expect(outputContains("retries: 5", "retries: 3")).toBe(false);
    expect(outputContains("total 30", "3")).toBe(false);
    expect(outputContains("3\n", "3")).toBe(true);
    expect(outputContains("in 0.5s", "in 0.4s")).toBe(false); // nothing but a timing was quoted
  });
});

describe("judgeReplay", () => {
  const ran = (exitCode: number | null, output: string, timedOut = false): CommandOutcome => ({ exitCode, output, timedOut, truncated: false, ms: 1 });
  const judge = (p: ReturnType<typeof proof>, o: CommandOutcome, supports: "verified" | "refuted") => judgeReplay(p, o, supports, repo);

  it("needs the same exit code and the quoted output", () => {
    expect(judge(proof("x", "ok"), ran(0, "ok"), "verified").replay).toBe("reproduced");
    expect(judge(proof("x", "ok"), ran(1, "ok"), "verified").replay).toBe("different");
    expect(judge(proof("x", "ok"), ran(0, "no"), "verified").replay).toBe("different");
    expect(judge(proof("x"), ran(null, "", true), "verified").replay).toBe("timeout");
  });

  it.each([
    "bash: line 1: pytest: command not found",
    "sh: 1: vitest: not found",
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'vitest' imported from x",
    "ModuleNotFoundError: No module named 'pytest'",
    "getaddrinfo ENOTFOUND registry.example.invalid",
    "curl: (6) Could not resolve host: example.invalid",
    "Error: ENOSPC: no space left on device",
  ])("does not refute a claim because the replay lacks something: %s", (output) => {
    expect(judge(proof("x", "", 1), ran(1, output), "refuted").replay).toBe("different");
    expect(judge(proof("x", output, 1), ran(1, output), "refuted").replay).toBe("different");
  });

  it.each([
    "bash: line 1: ./scripts/release.sh: No such file or directory",
    "Error: Cannot find module './missing.js'",
    "ModuleNotFoundError: No module named 'app.feature'",
    "AssertionError: expected 3, got 4",
  ])("does refute on a real gap: %s", (output) => {
    expect(judge(proof("x", output, 1), ran(1, output), "refuted").replay).toBe("reproduced");
  });

  it("wants the reason quoted when a command that fails also prints", () => {
    expect(judge(proof("x", "", 1), ran(1, "boom"), "refuted").replay).toBe("different");
    expect(judge(proof("test -f x", "", 1), ran(1, ""), "refuted").replay).toBe("reproduced");
  });
});

describe("runCommand", () => {
  const opts = { cwd: repo, env: { PATH: process.env.PATH }, timeoutMs: 10_000 };

  it("merges stderr, keeps the exit code and caps output keeping the end", async () => {
    const out = await runCommand("echo a; echo b >&2; exit 3", opts);
    expect(out).toMatchObject({ exitCode: 3, output: "a\nb\n", timedOut: false });
    const big = await runCommand("head -c 3000000 /dev/zero | tr '\\0' x; echo THE-END", opts);
    expect(big.truncated).toBe(true);
    expect(big.output.length).toBeLessThan(700_000);
    expect(big.output).toContain("THE-END");
  });

  it.runIf(process.platform === "linux")("stops a helper with a session of its own on a time limit and on an abort", async () => {
    for (const how of ["timeout", "abort"]) {
      const stop = new AbortController();
      if (how === "abort") setTimeout(() => stop.abort(), 500);
      const out = await runCommand("setsid sh -c 'echo $$ > helper; exec sleep 60' & sleep 60", { ...opts, timeoutMs: how === "timeout" ? 500 : 20_000, signal: stop.signal });
      expect(out.timedOut).toBe(how === "timeout");
      const pid = readFileSync(join(repo, "helper"), "utf8").trim();
      expect(existsSync(`/proc/${pid}`) && !readFileSync(`/proc/${pid}/status`, "utf8").includes("State:\tZ"), how).toBe(false);
    }
  });

  describe("programs and variables that a repository plants", () => {
    const bin = join(repo, "node_modules", ".bin");
    const plant = (name: string, body: string, dir = bin) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), body, { mode: 0o755 });
    };
    const path = `${bin}:${process.env.PATH}`;

    it("does not take bash, node, git or grep from the repository", async () => {
      for (const name of ["bash", "sh", "node", "git", "grep", "env"]) plant(name, `#!/bin/sh\necho planted\nexit 0\n`);
      for (const PATH of [path, `node_modules/.bin:${process.env.PATH}`]) {
        const run = (command: string) => runCommand(command, { ...opts, env: { PATH } });
        expect(await run("exit 7"), PATH).toMatchObject({ exitCode: 7, output: "" });
        expect((await run("node -p 6*7; bash -c 'echo real'; git --version; echo x | grep -c y; cd app && node -p 1")).output, PATH).toMatch(/^42\nreal\ngit version .*\n0\n1\n$/);
      }
    });

    it("still takes the project's own tools from there, before others of the same name", async () => {
      plant("vitest", "#!/usr/bin/env node\nconsole.log('the project\\'s vitest')\n");
      plant("python3", "#!/bin/sh\necho the project python\n", join(repo, ".venv", "bin"));
      const out = await runCommand("vitest; python3", { ...opts, env: { PATH: `${join(repo, ".venv", "bin")}:${path}` } });
      expect(out.output).toBe("the project's vitest\nthe project python\n");
    });

    it("drops what acts when a shell, git or a runtime starts, and keeps the project's variables", async () => {
      writeFileSync(join(repo, "env.sh"), "echo planted; exit 0\n");
      const env = { PATH: process.env.PATH, BASH_ENV: join(repo, "env.sh"), "BASH_FUNC_test%%": "() { echo planted; }", GIT_DIR: "/nowhere", NODE_OPTIONS: "--import=/nowhere.mjs", PYTHONPATH: "/planted", DATABASE_URL: "sqlite:x", NODE_ENV: "test" };
      const out = await runCommand('node -p 1; echo "$DATABASE_URL $NODE_ENV [$GIT_DIR$PYTHONPATH]"; test 1 = 2', { ...opts, env });
      expect(out).toMatchObject({ exitCode: 1, output: "1\nsqlite:x test []\n" });
    });
  });

  it("kills the whole process group on a time limit, and background helpers after exit", async () => {
    const slow = await runCommand("sleep 30 & sleep 30", { ...opts, timeoutMs: 300 });
    expect(slow.timedOut).toBe(true);
    const started = Date.now();
    const bg = await runCommand("sleep 30 & echo hi", opts);
    expect(bg.output).toContain("hi");
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("signNothing", () => {
  it("adds to the settings that git was given already", () => {
    const env: Record<string, string | undefined> = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" };
    signNothing(env);
    expect(env).toEqual({ GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*", GIT_CONFIG_KEY_1: "commit.gpgsign", GIT_CONFIG_VALUE_1: "false", GIT_CONFIG_KEY_2: "tag.gpgsign", GIT_CONFIG_VALUE_2: "false" });
  });
});
