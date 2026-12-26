// Contract B seen from the outside: `node src/cli.ts verify` with a stand-in checker run as a generic command, so no
// model is called. Skipped, visibly, until the CLI has the verify command.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeCommonplace } from "./fixtures/runstate/fake-commonplace.ts";

const CLI = resolve("src/cli.ts");
const wired = existsSync("src/verify/index.ts") && /["']?verify["']?\s*:|case "verify"|=== "verify"/.test(readFileSync(CLI, "utf8"));
const VERDICTS = ["verified", "refuted", "unproven", "skipped"];

/** Answers from the claim texts in the brief: the proofs are real commands, which markscheme runs itself. */
const CHECKER = `
let prompt = "";
process.stdin.on("data", (d) => (prompt += d));
process.stdin.on("end", () => {
  const proof = (expression, out) => ({ command: "node -e \\"const m = require('./maths.cjs'); console.log(" + expression + ")\\"", exit_code: 0, output_contains: out });
  const findings = [...prompt.matchAll(/<claim number="(\\d+)">([^<]*)/g)].map(([, n, text]) => {
    const claim = Number(n);
    if (text.startsWith("add works")) return { claim, verdict: "verified", reason: "2 + 3 is 5", proofs: [proof("'sum=' + m.add(2, 3)", "sum=5")] };
    if (text.startsWith("sub works")) return { claim, verdict: "refuted", reason: "5 - 3 gives 8", proofs: [proof("'diff=' + m.sub(5, 3)", "diff=8")] };
    return { claim, verdict: "verified", reason: "trust me", proofs: [{ command: "echo ok", exit_code: 0, output_contains: "ok" }] };
  });
  console.log(JSON.stringify({ findings, task: { verdict: "unclear", reason: "", proofs: [] } }));
});
`;

describe.skipIf(!wired)("markscheme verify (contract B)", () => {
  let root: string;
  let repo: string;
  let env: Record<string, string>;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ms-b-"));
    repo = join(root, "repo");
    spawnSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "maths.cjs"), "exports.add = (a, b) => a + b;\nexports.sub = (a, b) => a + b;\n");
    writeFileSync(join(root, "checker.cjs"), CHECKER);
    env = Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !e[0].startsWith("MARKSCHEME_")),
    );
    env.HOME = root;
    env.MARKSCHEME_HOME = join(root, "home");
    env.MARKSCHEME_GENERIC_COMMAND = `"${process.execPath}" "${join(root, "checker.cjs")}"`;
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const verify = (claims: string[] | string, extra: string[] = [], more: Record<string, string> = {}) => {
    const stdin = typeof claims === "string" ? claims : JSON.stringify({ task: "Write add and sub", claims: claims.map((text) => ({ text, evidence: "I ran it" })), files_changed: ["maths.cjs"], commands_run: [] });
    return new Promise<{ code: number | null; out: string; err: string }>((done) => {
      const child = spawn(process.execPath, [CLI, "verify", "--handback", "-", "--repo", repo, "--json", ...extra], { env: { ...env, ...more }, cwd: root });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("close", (code) => done({ code, out, err }));
      child.stdin.end(stdin);
    });
  };
  const generic = ["--checker", "generic", "--builder-lab", "openai"];

  function shape(out: string) {
    const result = JSON.parse(out);
    expect(result.schema).toBe("markscheme.verify/v1");
    expect(VERDICTS).toContain(result.verdict);
    expect(typeof result.summary).toBe("string");
    for (const claim of result.claims) {
      expect(claim).toMatchObject({ text: expect.any(String), evidence: expect.any(String), checker: expect.any(String) });
      expect(VERDICTS).toContain(claim.verdict);
    }
    expect(result.checker).toMatchObject({ id: expect.any(String), lab: expect.any(String), independence: expect.any(String) });
    expect(result.usage).toMatchObject({ ms: expect.any(Number), input_tokens: expect.any(Number), output_tokens: expect.any(Number) });
    expect(typeof result.fingerprint).toBe("string");
    expect(Array.isArray(result.warnings)).toBe(true);
    return result;
  }

  it("verifies a true claim and exits 0", async () => {
    const ran = await verify(["add works"], generic);
    expect(ran.code, ran.err + ran.out).toBe(0);
    const result = shape(ran.out);
    expect(result.verdict).toBe("verified");
    expect(result.claims.map((c: { text: string }) => c.text)).toEqual(["add works"]);
  }, 60_000);

  it("refutes a false claim, keeps the true one, exits 1 and leaves the repository alone", async () => {
    const before = readdirSync(repo).sort();
    const ran = await verify(["add works", "sub works"], generic);
    expect(ran.code, ran.err + ran.out).toBe(1);
    const result = shape(ran.out);
    expect(result.verdict).toBe("refuted");
    expect(result.claims.map((c: { verdict: string }) => c.verdict)).toEqual(["verified", "refuted"]);
    expect(readdirSync(repo).sort()).toEqual(before);
  }, 60_000);

  it("does not accept a proof that proves nothing", async () => {
    const ran = await verify(["everything is fine"], generic);
    expect(ran.code, ran.err + ran.out).toBe(1);
    expect(shape(ran.out).claims[0].verdict).toBe("unproven");
  }, 60_000);

  it("exits 3 and says skipped, never verified, when no checker runs", async () => {
    const ran = await verify(["add works"], ["--checker", "none"]);
    expect(ran.code, ran.err + ran.out).toBe(3);
    const result = shape(ran.out);
    expect(result.verdict).toBe("skipped");
    expect(result.claims.every((c: { verdict: string }) => c.verdict === "skipped")).toBe(true);
  }, 60_000);

  it("exits 2 on a handback that is not JSON", async () => {
    expect((await verify("not json", generic)).code).toBe(2);
  }, 60_000);

  it("posts one check event per claim to run state, and a refuted run is not done", async () => {
    const server = await startFakeCommonplace({ token: ["t", "0".repeat(12)].join("") });
    try {
      const ran = await verify(["add works", "sub works", "a third thing"], generic, {
        MARKSCHEME_RUNS_URL: server.url,
        MARKSCHEME_RUNS_TOKEN: ["t", "0".repeat(12)].join(""),
      });
      expect(ran.code, ran.err + ran.out).toBe(1);
      expect(server.events.filter((e) => e.kind === "check")).toHaveLength(3);
      expect([...server.runs.values()].map((r) => r.status)).toEqual(["failed"]);
    } finally {
      await server.close();
    }
  }, 60_000);
});
