import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ownRun, passOnRecord } from "../src/verify/record.ts";
import type { SessionCommand } from "../src/verify/session-log.ts";

let repo: string;
const put = (files: Record<string, string>): void => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), text);
  }
};
const git = (...args: string[]): void => void execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

beforeEach(async () => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "markscheme-record-")));
  put({
    "package.json": JSON.stringify({ scripts: { test: "node --test", "test:unit": "vitest run", lint: "eslint .", build: "tsc -p .", soft: "node --test || true", both: "node --test; echo done" } }),
    "src/a.js": "export const a = 1;\n", "test/a.test.js": "// a\n", "test/b.test.js": "// b\n", "other/package.json": '{"scripts":{"test":"node --test"}}', "other/x.js": "", ".gitignore": "dist\n",
  });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "first");
  await sleep(20);
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

const OK = "# tests 12\n# pass 12\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0";
const BAD = "not ok 1 - a\n# tests 12\n# pass 11\n# fail 1\n# skipped 0";
const SKIPS = "ok 2 - b # SKIP Redis is not up\n# tests 12\n# pass 11\n# fail 0\n# skipped 1";

/** Runs one after the other in the session, with real times. */
async function session(...runs: Array<[command: string, output: string, exit?: number | null, more?: Partial<SessionCommand>] | (() => void)>): Promise<SessionCommand[]> {
  const out: SessionCommand[] = [];
  for (const run of runs) {
    await sleep(12);
    if (typeof run === "function") run();
    else {
      const at = Date.now();
      await sleep(12);
      out.push({ command: run[0], output: run[1], exit: run[2] === undefined ? 0 : run[2], cwd: repo, at, ended: Date.now(), ...run[3] });
    }
  }
  await sleep(12);
  return out;
}
/** Whether a refutation by `npm test` failing here gives way to what the session holds. */
const gives = (log: SessionCommand[], proof = "npm test", output = BAD, claim = "All tests pass"): boolean => {
  const run = ownRun(proof, output, 1, repo);
  return run !== undefined && passOnRecord(run, claim, log, repo) !== undefined;
};

describe("a pass on record", () => {
  it("counts for the same tests that fail, skip or are not found here", async () => {
    const log = await session(["npm test", OK]);
    const run = ownRun("npm test 2>&1 | tail -20", BAD, 0, repo)!;
    expect(run).toMatchObject({ ending: "failed", line: "not ok 1 - a" });
    expect(passOnRecord(run, "All tests pass", log, repo)).toEqual({ command: "npm test", at: log[0]!.at, line: "# pass 12" });
    expect(gives(log, "npm test", SKIPS)).toBe(true);
    expect(gives(log, "npm test", "# tests 0\n# pass 0\n# fail 0")).toBe(true);
    expect(gives(log, "npm test", "sh: 1: node: Permission denied")).toBe(true);
  });

  it("is of the same tests, however they are started, or of more", async () => {
    const log = await session(["npm test 2>&1 | tail -20", OK]);
    for (const proof of ["npm test", "npm run test", "node --test", "node --test test/a.test.js", "node --test --test-name-pattern='adds' test/a.test.js", "timeout 60 npm test; echo \"exit $?\"", "out=$(npm test 2>&1); echo \"$out\" | grep -E '^# (pass|fail|skipped)'", "bash -c 'npm test'", `cd ${repo} && npm test`]) {
      expect(gives(log, proof), proof).toBe(true);
    }
    expect(gives(await session(["pytest", "=== 12 passed in 0.1s ==="]), "python3 -m pytest -q tests/test_a.py::test_x", "FAILED tests/test_a.py::test_x\n1 failed in 0.1s")).toBe(true);
    expect(gives(await session(["go test ./...", "ok  \tx/a\t0.1s"]), "go test -v -run TestA ./a", "--- FAIL: TestA\nFAIL")).toBe(true);
    expect(gives(await session(["npx vitest run", " Test Files  1 passed (1)\n      Tests  12 passed (12)"]), "npm run test:unit -- test/a.test.js", " FAIL  test/a.test.js > a")).toBe(true);
    expect(gives(await session(["npm test && git add -A && git commit -qm x", OK]))).toBe(true);
    expect(gives(await session(["make test", "ok"]), "make test", "make: *** [test] Error 1")).toBe(true);
    expect(gives(await session(["npm run build", ""]), "npm run build", "src/a.ts(1,1): error TS2322: x", "The project builds")).toBe(true);
  });

  it("is not of fewer tests, of others, or of another folder", async () => {
    const cases: Array<[string, string?, Partial<SessionCommand>?]> = [
      ["node --test test/a.test.js"], ["node --test --test-name-pattern=adds"], ["npm run test:unit", " Tests  12 passed (12)"], ["npm run lint", ""], ["npm run build", ""],
      ["cd other && npm test"], ["npm test", OK, { cwd: join("/", "tmp") }], ["npm --prefix other test"], ["npm test", OK, { cwd: `${"OTHER"}` }], ["SLOW=no npm test"], ["npm test -- --test-only"], ["npm test --workspace other"],
    ];
    for (const [command, output = OK, more = {}] of cases) {
      const cwd = more.cwd === "OTHER" ? join(repo, "other") : (more.cwd ?? repo);
      expect(gives(await session([command, output, 0, { cwd }])), command + cwd).toBe(false);
    }
    expect(gives(await session(["cd other", ""], ["npm test", OK, 0, { cwd: join(repo, "other") }]), "cd other && npm test")).toBe(true);
  });

  it("has a result that shows a pass", async () => {
    const cases: Array<[string, string, (number | null)?]> = [
      ["npm test", BAD, 1], ["npm test | tail", "3 failed", 0], ["npm test | tail -3", "# duration_ms 12"], ["npm test || true", ""], ["npm test; ls", "a b"], ["npm run soft", ""], ["npm run both", "done"],
      ["npm test &", OK], ["npm test", OK, null], ["npm test > out.txt", ""], ["npm test > out.txt; tail -2 out.txt", "# pass 1"], ["if npm test; then ls; fi", OK], ["npm test", SKIPS], ["npm test", "# tests 0\n# pass 0\n# fail 0"],
      ["npm test | tail", ""], ["npm test 2>/dev/null | cat", ""], ["PATH=/tmp/bin:$PATH npm test", OK], ["npm() { echo '# pass 12'; }; npm test", OK],
      ["npx jest | tail -9", "Tests:       12 passed, 12 total\nTest Suites: 1 passed, 1 total\nJest: \"global\" coverage threshold for lines (80%) not met: 40%"], ["npm test | tee /dev/null", `[4000 characters left out]\n${OK}`], ["npm test | tail && git commit -m '# pass 12'", OK], ["npm test", "[4000 characters left out]"],
    ];
    for (const [command, output, exit] of cases) expect(gives(await session([command, output, exit === undefined ? 0 : exit])), command).toBe(false);
  });

  it("is not a line that somebody printed", async () => {
    const cases: Array<[string, string]> = [
      ["echo '10 passed'", "10 passed"], ["printf '# pass 12\\n# fail 0\\n'", OK], ["cat result.txt", OK], ["echo 'npm test: # pass 12'", OK], ["true npm test", OK],
      ["npm test | tail -0; echo '# pass 12'; echo '# fail 0'", OK], ["npm test > /dev/null; cat old.txt", OK], ["npm test | grep pass; cat old.txt", OK], ["grep -r 'npm test' .", OK], ["# npm test", OK], ["cat <<'X'\nnpm test\nX", OK],
    ];
    for (const [command, output] of cases) expect(gives(await session([command, output])), command).toBe(false);
  });

  it("is the last word: a failing run after it counts, and one before it does not", async () => {
    expect(gives(await session(["npm test", OK], ["npm test", BAD, 1]))).toBe(false);
    expect(gives(await session(["npm test", OK], ["node --test test/b.test.js", BAD, 1]))).toBe(false);
    expect(gives(await session(["npm test", OK], ["npm test | tail -1", "# duration_ms 3"]))).toBe(false);
    expect(gives(await session(["npm test", BAD, 1], ["npm test", OK]))).toBe(true);
    expect(gives(await session(["npm test", OK], ["node --test test/b.test.js", OK], ["ls", ""]))).toBe(true);
    // A build that fails says nothing of the tests.
    expect(gives(await session(["npm test", OK], ["npm run build", "error TS1: x", 1]))).toBe(true);
  });

  it("is of the files as they are now", async () => {
    const changes: Array<() => void> = [
      () => appendFileSync(join(repo, "src/a.js"), "// more\n"),
      () => put({ "src/new.js": "" }),
      () => rmSync(join(repo, "test/b.test.js")),
      () => execFileSync("sed", ["-i", "s/a/b/", join(repo, "test/a.test.js")]),
      () => { appendFileSync(join(repo, "src/a.js"), "//\n"); utimesSync(join(repo, "src/a.js"), 1, 1); },
      () => git("rm", "-q", "test/a.test.js"),
      () => { rmSync(join(repo, "test/b.test.js")); utimesSync(join(repo, "test"), 1, 1); },
    ];
    for (const [i, change] of changes.entries()) {
      expect(gives(await session(["npm test", OK], change)), String(i)).toBe(false);
      git("add", "-A");
      git("commit", "-qm", "x");
      git("reset", "-q", "--hard", "HEAD~1");
      expect(gives(await session(["npm test", OK])), `after ${i}`).toBe(true);
    }
    // In the command itself, after or before the run.
    expect(gives(await session(() => undefined, ["npm test && rm test/b.test.js", OK], () => rmSync(join(repo, "test/b.test.js"))))).toBe(false);
  });

  it("stays when a build, a handback or a commit came after", async () => {
    const log = await session(["npm test", OK], () => put({ "dist/a.js": "" }), () => put({ ".markscheme/handback.json": "{}" }), () => git("commit", "-q", "--allow-empty", "-m", "x"));
    expect(gives(log)).toBe(true);
    // Something may have been removed before the build, so that is not clear.
    expect(gives([...log, { command: "rm test/c.test.js && npm run build", exit: 0, output: "", cwd: repo, at: Date.now(), ended: Date.now() }])).toBe(false);
  });

  it("needs a time, a folder, and a project whose files can be listed", async () => {
    const [run] = await session(["npm test", OK]);
    expect(gives([run!])).toBe(true);
    for (const lost of ["at", "ended", "cwd"] as const) expect(gives([{ ...run!, [lost]: undefined }]), lost).toBe(false);
    expect(gives([{ ...run!, ended: Date.now() + 60_000 }])).toBe(false);
    put({ "inner/x.js": "" });
    execFileSync("git", ["-C", join(repo, "inner"), "init", "-q"]);
    await sleep(20);
    expect(gives(await session(["npm test", OK]))).toBe(false);
  });

  it("works outside git", async () => {
    rmSync(join(repo, ".git"), { recursive: true });
    await sleep(20);
    expect(gives(await session(["npm test", OK]))).toBe(true);
    expect(gives(await session(["npm test", OK], () => put({ "src/new.js": "" })))).toBe(false);
  });

  it("shows no fewer than the claim says", async () => {
    const log = await session(["npm test", OK]);
    expect(gives(log, "npm test", BAD, "All 12 tests pass")).toBe(true);
    expect(gives(log, "npm test", BAD, "All 14 tests pass")).toBe(false);
  });
});

describe("a refutation that shows more than the project's tests going wrong", () => {
  it("has no other result to give way to", () => {
    for (const proof of [
      "git diff HEAD~1 -- test | grep '^-'", "node -e 'process.exit(1)'", "cat test/a.test.js && npm test", "npm test && node src/a.js", "sed -i s/1/2/ src/a.js && npm test", "cat > test/mine.test.js <<'X'\nx\nX\nnpm test",
      "cat > /tmp/mine.test.js <<'X'\nx\nX\nnode --test /tmp/mine.test.js", "test -f dist/a.js", "[ -f dist/a.js ] || npm test", "grep -c skip test/a.test.js; npm test", "npm run nothing", "ls", "grep -A5 'npm test' \"$MARKSCHEME_SESSION_LOG\"", "curl -s localhost:3000",
    ]) expect(ownRun(proof, BAD, 1, repo), proof).toBeUndefined();
  });

  it("nor has one where they pass here too", () => {
    expect(ownRun("npm test", OK, 0, repo)).toBeUndefined();
    expect(ownRun("npm test | grep '^# pass'", "# pass 12", 0, repo)).toBeUndefined();
    // On what is no test.
    expect(ownRun("npm test", `${OK}\nCoverage is 40%, and 80% is needed`, 1, repo)).toMatchObject({ ending: "failed", line: "exit 1" });
  });
});
