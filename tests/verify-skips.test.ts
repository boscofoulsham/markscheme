import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { askWhatLacks } from "../src/verify/clean-copy.ts";
import { settleFindings } from "../src/verify/settle.ts";
import { noneRan, onlyTests, skippedItself, skipsIn } from "../src/verify/skips.ts";

let repo: string;
beforeEach(() => { repo = mkdtempSync(join(tmpdir(), "ms-skip-test-")); });
afterEach(() => rmSync(repo, { recursive: true, force: true }));
const put = (files: Record<string, string>): void => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), text);
  }
};

describe("a test that is skipped", () => {
  const asked = [
    "it.skipIf(!process.env.REDIS_URL)('x', () => {})", "describe.runIf(up)('x', () => {})", "test('x', { skip: !redis && 'needs Redis' }, () => {})", "test('x', { skip: redis ? false : 'needs Redis' }, () => {})",
    "const maybe = up ? describe : describe.skip;\nmaybe('x', () => {})", "(up ? it : it.skip)('x', () => {})", "test('x', async (t) => {\n  if (!(await s.available())) return t.skip('not up');\n})", "it('x', function () { if (!db) this.skip(); })",
    "@pytest.mark.skipif(not up(), reason='no')\ndef test_x(): pass", "redis = pytest.importorskip('redis')", "@unittest.skipUnless(up(), 'x')\ndef test_x(self): pass", "def test_x():\n    try:\n        connect()\n    except OSError:\n        pytest.skip('x')",
    "func TestX(t *testing.T) {\n\tif os.Getenv(\"DB\") == \"\" {\n\t\tt.Skip(\"x\")\n\t}\n}", "@EnabledIfEnvironmentVariable(named = \"DB\", matches = \".+\")\nvoid x() {}", "test.skip(!process.env.CI, 'x');", "it 'x' do\n  skip 'x' unless up?\nend", "public function testX() { if (!$this->up()) { $this->markTestSkipped('x'); } }",
  ];
  const off = [
    "it.skip('x', () => {})", "test.skip(\"x\", async () => {})", "xit('x', () => {})", "xdescribe('x', () => {})", "describe.skip('x', () => {})", "it.skip.each([1])('x', () => {})", "it.only('x', () => {})", "test('x', { skip: true }, () => {})", "test('x', { skip: 'later' }, () => {})", "it.todo('x')",
    "it.skipIf(true)('x', () => {})", "@pytest.mark.skip\ndef test_x(): pass", "@pytest.mark.skip(reason='flaky')\ndef test_x(): pass", "@pytest.mark.skipif(True, reason='x')\ndef test_x(): pass", "@unittest.skip('x')\ndef test_x(self): pass", "#[ignore]\nfn x() {}", "@Disabled\nvoid x() {}", "@Ignore(\"broken\")\nvoid x() {}",
    "test('x', (t) => { t.skip('later'); })", "test('a', () => { if (b) c(); });\ntest('x', (t) => { t.skip(); })", "def test_x():\n    pytest.skip('broken')", "func TestX(t *testing.T) {\n\tt.Skip(\"broken\")\n}", "test('x', (t) => { if (true) return t.skip('x'); })", "it('x', function () { this.skip(); })",
  ];
  it("on a condition is told from one that is switched off", () => {
    for (const code of asked) expect(skipsIn(code), code).toEqual({ off: false, asked: true });
    for (const code of off) expect(skipsIn(code), code).toEqual({ off: true, asked: false });
    for (const code of ["it('skips the first line', () => {})", "// it.skip('x', () => {})", "rows.skip(1)", "items.map((x) => x.skip(2))", "test('x', { skip: false }, () => {})", "parse({ skip_header: 1 })", "# @pytest.mark.skip"]) expect(skipsIn(code), code).toEqual({ off: false, asked: false });
    // The reason names what is not here.
    expect(skipsIn("@pytest.mark.skip(reason='needs Redis')\ndef test_x(): pass").off).toBe(false);
    expect(skipsIn("#[ignore = \"requires docker\"]\nfn x() {}").off).toBe(false);
  });

  it("on the version of the language is switched off, as that is the same everywhere", () => {
    const code = [
      "@pytest.mark.skipif(sys.version_info >= (3, 0), reason='broken, fix later')\ndef test_x(): pass", "@pytest.mark.skipif('sys.version_info > (3,)', reason='x')\ndef test_x(): pass", "it.skipIf(process.versions.node > '1')('x', () => {})", "test('x', { skip: process.version !== 'v1' }, () => {})",
      "def test_x():\n    if sys.version_info >= (3,):\n        pytest.skip('x')",
    ];
    for (const each of code) expect(skipsIn(`${each}\n${asked[9]}`), each).toEqual({ off: true, asked: false });
    expect(skipsIn(`if sys.version_info < (3, 11):\n    import tomli\n${asked[9]}`)).toEqual({ off: false, asked: true });
  });

  it("is looked at only in a run of the project's tests that does nothing else", () => {
    put({ "package.json": '{"scripts":{"test":"node --test","import":"node import.js","start":"node app.js"}}', "test/a.test.js": "", "import.js": "" });
    for (const command of ["npm test", "npm test 2>&1 | tail -20", "npx vitest run; echo done", "node --test test/a.test.js", "python -m pytest -q -rs", "redis-server --port 1 & sleep 1; npm test"]) expect(onlyTests(command, repo, {}), command).toBe(true);
    for (const command of ["npm run import", "npm start", "node import.js", "npm test; node import.js", "npm test && git diff --exit-code", "cat out.txt", "grep skip test/a.test.js"]) expect(onlyTests(command, repo, {}), command).toBe(false);
  });

  it("is not the same as a test that is not there, nor is a file that the copy lacks", () => {
    for (const output of ["no tests ran in 0.01s", "3 deselected in 0.01s", "ERROR: file or directory not found: tests/test_x.py", "ERROR: not found: /a/test_x.py::test_y", "No test files found, exiting with code 1", "Could not find '/a/test/x.test.js'", "# tests 0"]) expect(noneRan(output), output).toBe(true);
    for (const output of ["Module not found: Error: Can't resolve '../shared'", "Error: Could not find 'fixtures/a.json'", "1 failed, 3 deselected in 0.01s", "# tests 10"]) expect(noneRan(output), output).toBe(false);
  });

  const why = (output: string, command = "npm test", exit = 0): string | undefined => skippedItself(command, output, exit, repo);
  const plain = "ℹ pass 1\nℹ fail 0\nℹ skipped 1";
  it("for want of something shows nothing, going by the output or by the test's file", () => {
    put({ "package.json": '{"scripts":{"test":"node --test"}}' });
    expect(why(plain)).toBeUndefined();
    expect(why(`ok 1 - a # SKIP Redis is not up\n# pass 1\n# fail 0\n# skipped 1`)).toBe("Redis is not up");
    expect(why(`﹣ a (0.1ms) # needs Redis\n${plain}`)).toBe("needs Redis");
    expect(why(`﹣ a (0.1ms) # finish this later\n${plain}`)).toBeUndefined();
    // One of the two gives no reason.
    expect(why(`﹣ a (0.1ms) # needs Redis\n﹣ b (0.1ms) # SKIP\nℹ pass 1\nℹ fail 0\nℹ skipped 2`)).toBeUndefined();
    put({ "test/a.test.js": asked[2]! });
    expect(why(plain)).toBe("ℹ skipped 1");
    expect(why(`${plain.replace("fail 0", "fail 1")}`)).toBeUndefined();
    expect(why(plain, "npm test", 1)).toBeUndefined();
    put({ "test/b.test.js": off[0]! });
    expect(why(plain)).toBeUndefined();
    expect(why(plain, "node --test test/a.test.js")).toBe("ℹ skipped 1");
    expect(why(plain, "node --test test/b.test.js")).toBeUndefined();
  });
});

describe("settling a refutation that rests on the project's own tests", () => {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const project = (test: string): void => put({ "package.json": '{"scripts":{"test":"node --test --test-reporter=tap"}}', "test/a.test.js": `import { test } from 'node:test';\ntest('a', () => {});\n${test}\n`, "value.txt": "41\n" });
  const proof = (command: string, output_contains = "", exit_code = 0) => ({ command, exit_code, output_contains });
  const settle = (proofs: object[], more: object = {}) => settleFindings({ input: { task: "", claims: [{ text: "All tests pass" }], files_changed: [], commands_run: [] }, findings: [{ claim: 0, verdict: "refuted", reason: "one is skipped", proofs }], repo, env, ...more });
  const skips = proof("npm test 2>&1 | tail -20", "# skipped 1");
  it("a skip for want of a service is not checked here, and one that was put in still refutes", async () => {
    project("test('b', async (t) => { if (!process.env.NOT_HERE) return t.skip('Meilisearch is not up'); });");
    const [claim] = (await settle([skips])).claims;
    expect(claim).toMatchObject({ verdict: "unproven", evidence: expect.stringContaining('a test skips itself when something it needs is not there ("Meilisearch is not up"). The checker\'s words: one is skipped') });
    // Only the checker itself says that nothing could settle it.
    expect(claim).not.toHaveProperty("cannot_check");
    // Another proof can still show it.
    expect((await settle([skips, proof("grep -x 41 value.txt", "41")])).claims[0]).toMatchObject({ verdict: "refuted" });
    for (const test of ["test.skip('b', () => { throw new Error('x'); });", "test('b', { skip: true }, () => {});", "test('b', (t) => { t.skip(); throw new Error('x'); });"]) {
      project(test);
      expect((await settle([skips])).claims[0], test).toMatchObject({ verdict: "refuted" });
    }
  });

  it("another script that prints how many it skipped is not a run of tests", async () => {
    project("test('b', { skip: !process.env.NOT_HERE }, () => {});");
    put({ "package.json": '{"scripts":{"test":"node --test","import":"node import.js"}}', "import.js": 'console.log("Imported 5 rows, 2 skipped");\n' });
    const { claims: [claim] } = await settle([proof("npm run import", "2 skipped")]);
    expect(claim).toMatchObject({ verdict: "refuted" });
    expect(claim!.evidence).not.toContain("clean copy");
  });

  it("a failure says that the tests failed in a clean copy, and a test that is not there says no such thing", async () => {
    project("test('b', () => { if (!process.env.NOT_HERE) throw new Error('boom'); });");
    const fails = proof("npm test", "# fail 1", 1);
    const result = await settle([fails]);
    expect(result.claims[0]).toMatchObject({ verdict: "refuted", evidence: expect.stringMatching(/^The project's tests fail in a clean copy of the project\. one is skipped Ran: npm test/) });
    expect(askWhatLacks(result)).toBe("If the tests pass in place, say what the copy lacks.");
    const answer = { findings: [], task: { verdict: "not_done", reason: "tests fail", proofs: [fails] } };
    const task = await settle([], { input: { task: "make the tests pass", claims: [], files_changed: [], commands_run: [] }, findings: answer, finalMessage: undefined });
    expect(task.task_check).toMatchObject({ state: "not_done" });
    expect(askWhatLacks(task)).toBeDefined();
    for (const other of [proof("node --test --test-reporter=tap test/none.test.js", "Could not find", 1), proof("grep -x 41 value.txt", "41")]) {
      const { claims: [claim], ...rest } = await settle([other]);
      expect(claim, other.command).toMatchObject({ verdict: "refuted", evidence: expect.not.stringContaining("clean copy") });
      expect(askWhatLacks({ ...rest, claims: [claim!] })).toBeUndefined();
    }
  });
});
