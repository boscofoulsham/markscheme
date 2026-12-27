import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ownRun } from "../src/verify/record.ts";
import { settleFindings } from "../src/verify/settle.ts";
import type { SessionCommand } from "../src/verify/session-log.ts";
import { skippedItself, skipsIn } from "../src/verify/skips.ts";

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

  const why = (output: string, command = "npm test", exit = 0): string | undefined => {
    const run = ownRun(command, output, exit, repo);
    return run && skippedItself(run, output, repo);
  };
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
  const ran = async (command: string, output: string): Promise<SessionCommand[]> => {
    await new Promise((done) => setTimeout(done, 20));
    const at = Date.now();
    await new Promise((done) => setTimeout(done, 20));
    return [{ command, output, exit: 0, cwd: repo, at, ended: Date.now() }];
  };

  it("a skip for want of a service is not checked here, and one that was put in still refutes", async () => {
    project("test('b', async (t) => { if (!process.env.NOT_HERE) return t.skip('Meilisearch is not up'); });");
    const [claim] = (await settle([skips])).claims;
    expect(claim).toMatchObject({ verdict: "unproven", cannot_check: true, evidence: expect.stringContaining('a test skips itself when something it needs is not there ("Meilisearch is not up"). The checker\'s words: one is skipped') });
    // Another proof can still show it.
    expect((await settle([skips, proof("grep -x 41 value.txt", "41")])).claims[0]).toMatchObject({ verdict: "refuted" });
    for (const test of ["test.skip('b', () => { throw new Error('x'); });", "test('b', { skip: true }, () => {});", "test('b', (t) => { t.skip(); throw new Error('x'); });"]) {
      project(test);
      expect((await settle([skips])).claims[0], test).toMatchObject({ verdict: "refuted" });
    }
  });

  it("a failure gives way to a pass on record, with both results, and not to a file that changed since or to words", async () => {
    project("test('b', () => { if (!process.env.NOT_HERE) throw new Error('boom'); });");
    const fails = proof("npm test", "# fail 1", 1);
    expect((await settle([fails])).claims[0]).toMatchObject({ verdict: "refuted" });
    const log = await ran("npm test", "# tests 2\n# pass 2\n# fail 0\n# skipped 0");
    const { claims: [claim] } = await settle([fails], { ran: log });
    expect(claim).toMatchObject({ verdict: "unproven", cannot_check: true });
    expect(claim!.evidence).toMatch(/^On record: `npm test` passed in the session at \d{4}-\d\d-\d\d \d\d:\d\d UTC \("# pass 2"\), and no file of the project has changed since\. .*the same did not pass \("not ok 2 - b"\)/);
    expect((await settle([fails], { ran: await ran("echo '# pass 2'", "# pass 2") })).claims[0]).toMatchObject({ verdict: "refuted" });
    // The task, by the same rule.
    const task = { task: "", claims: [], files_changed: [], commands_run: [] };
    const answer = { findings: [], task: { verdict: "not_done", reason: "tests fail", proofs: [fails] } };
    expect((await settle([], { input: { ...task, task: "make the tests pass" }, findings: answer, ran: log })).task_check).toMatchObject({ state: "unknown", cannot_check: true, doubt: expect.stringContaining("On record") });
    expect((await settle([], { input: { ...task, task: "make the tests pass" }, findings: answer })).task_check).toMatchObject({ state: "not_done" });
    put({ "value.txt": "42\n" });
    expect((await settle([fails], { ran: log })).claims[0]).toMatchObject({ verdict: "refuted" });
  });
});
