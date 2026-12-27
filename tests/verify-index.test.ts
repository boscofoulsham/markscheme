import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentAdapter, AgentRequest, AgentResult, Lab } from "../src/agents/types.ts";
import { childEnvironment } from "../src/agents/env.ts";
import { pickCheckers } from "../src/agents/index.ts";
import type { RunStore } from "../src/runstate/types.ts";
import { cmdVerify, runDoneCheck, type DoneCheckOptions } from "../src/verify/index.ts";
import type { HandbackInput, VerifyResult } from "../src/verify/types.ts";

let base: string;
let repo: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "ms-ix-test-"));
  repo = join(base, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "value.txt"), "41\n");
});
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

const input: HandbackInput = { task: "t", claims: [{ text: "value is 41" }], files_changed: [], commands_run: [] };
const answer = { findings: [{ claim: 0, verdict: "verified", reason: "read it", proofs: [{ command: "cat value.txt", exit_code: 0, output_contains: "41" }] }], task: { verdict: "done", reason: "ok", proofs: [] } };
const ok: AgentResult = { status: "ok", text: "", json: answer, model: "m-1", ms: 5, usage: { inputTokens: 100, outputTokens: 10 }, notes: [] };

function fake(results: AgentResult[], lab: Lab = "other"): AgentAdapter & { requests: AgentRequest[]; seen: string[] } {
  const requests: AgentRequest[] = [];
  const seen: string[] = [];
  return {
    id: "fake", lab, provenLive: false, requests, seen,
    signIn: async () => ({ state: "ready" }),
    run: async (req) => {
      requests.push(req);
      seen.push(readFileSync(join(req.cwd, "value.txt"), "utf8"));
      writeFileSync(join(req.cwd, "value.txt"), "tampered\n");
      return results[Math.min(requests.length - 1, results.length - 1)] as AgentResult;
    },
  };
}
const posted: Array<{ runId: string | undefined; result: VerifyResult }> = [];
function options(adapters: AgentAdapter[], extra: Partial<DoneCheckOptions> = {}): DoneCheckOptions {
  return {
    repo, env: { PATH: process.env.PATH, HOME: base }, adapters, cacheDir: join(base, "cache"),
    store: { id: "local:test" } as RunStore,
    post: async (_s, runId, result) => { posted.push({ runId, result }); return { runId: runId ?? "run_new", warnings: [] }; },
    pick: async ({ adapters: list }) => ({ candidates: (list ?? []).map((adapter) => ({ adapter, independence: "other-lab" as const })), skipped: [{ id: "gemini", reason: "not signed in" }] }),
    ...extra,
  };
}

describe("runDoneCheck", () => {
  it("checks in a copy, replays in a fresh one, posts and reports usage", async () => {
    posted.length = 0;
    const adapter = fake([ok]);
    const result = await runDoneCheck(input, options([adapter]));
    expect(result.verdict).toBe("verified");
    expect(result.checker).toEqual({ id: "fake", lab: "other", model: "m-1", independence: "other-lab" });
    expect(result.claims[0]?.checker).toBe("fake:m-1");
    expect(result.usage).toMatchObject({ input_tokens: 100, output_tokens: 10 });
    expect(adapter.requests[0]?.tools).toBe("run");
    expect(adapter.requests[0]?.cwd).not.toBe(repo);
    expect(existsSync(adapter.requests[0]?.cwd ?? "")).toBe(false);
    expect(readFileSync(join(repo, "value.txt"), "utf8")).toBe("41\n");
    expect(posted).toHaveLength(1);
  });

  it("reuses a stored verdict until the repo or the claims change", async () => {
    posted.length = 0;
    const adapter = fake([ok]);
    const first = await runDoneCheck(input, options([adapter]));
    const again = await runDoneCheck(input, options([adapter]));
    expect(adapter.requests).toHaveLength(1);
    expect(again.verdict).toBe("verified");
    expect(again.fingerprint).toBe(first.fingerprint);
    expect(again.warnings.join(" ")).toContain("reused");
    expect(again.usage.input_tokens).toBe(0);
    expect(posted).toHaveLength(1);
    await runDoneCheck({ ...input, run_id: "run_2" }, options([adapter]));
    expect(posted.at(-1)?.runId).toBe("run_2"); // a new run still gets the verdict
    writeFileSync(join(repo, "value.txt"), "41 \n");
    await runDoneCheck(input, options([adapter]));
    expect(adapter.requests).toHaveLength(2);
  });

  it("does not store an unproven verdict: the missing tool may be there next time", async () => {
    const tool = join(base, "bin", "mytool");
    const wants = fake([{ ...ok, json: { ...answer, findings: [{ claim: 0, verdict: "verified", reason: "ran it", proofs: [{ command: "mytool a", exit_code: 0, output_contains: "fine" }] }] } } as AgentResult]);
    const opts = options([wants]);
    opts.env = { ...opts.env, PATH: `${join(base, "bin")}:${process.env.PATH}` };
    expect((await runDoneCheck(input, opts)).verdict).toBe("unproven");
    mkdirSync(join(base, "bin"));
    writeFileSync(tool, "#!/bin/sh\necho fine\n", { mode: 0o755 });
    expect((await runDoneCheck(input, opts)).verdict).toBe("verified");
  });

  it("ignores an unproven verdict that an older version stored", async () => {
    const adapter = fake([ok]);
    await runDoneCheck(input, options([adapter]));
    const file = join(base, "cache", readdirSync(join(base, "cache"))[0] as string);
    const stored = JSON.parse(readFileSync(file, "utf8"));
    stored.result.verdict = "unproven";
    writeFileSync(file, JSON.stringify(stored));
    expect((await runDoneCheck(input, options([adapter]))).verdict).toBe("verified");
    expect(adapter.requests).toHaveLength(2);
  });

  it("checks again with fresh, and stores the new verdict", async () => {
    const adapter = fake([ok, { ...ok, model: "m-2" } as AgentResult]);
    await runDoneCheck(input, options([adapter]));
    expect((await runDoneCheck(input, options([adapter], { fresh: true }))).checker.model).toBe("m-2");
    expect((await runDoneCheck(input, options([adapter]))).checker.model).toBe("m-2");
    expect(adapter.requests).toHaveLength(2);
  });

  it("says what a reused verdict did not compare", async () => {
    const adapter = fake([ok]);
    await runDoneCheck(input, options([adapter]));
    const warning = (await runDoneCheck(input, options([adapter]))).warnings.join(" ");
    expect(warning).toMatch(/reused.*node_modules.*virtual environments.*--fresh/);
  });

  it("asks the host for the builder's lab before the handback", async () => {
    const labs: Array<Lab | undefined> = [];
    const pick: DoneCheckOptions["pick"] = async ({ builderLab, adapters }) => {
      labs.push(builderLab);
      return { candidates: (adapters ?? []).map((adapter) => ({ adapter, independence: "other-lab" as const })), skipped: [] };
    };
    const claims = { ...input, builder: { lab: "openai" as const } };
    const opts = (env: Record<string, string>) => options([fake([ok])], { pick, fresh: true, env: { PATH: process.env.PATH, HOME: base, ...env } });
    await runDoneCheck(claims, opts({ CLAUDECODE: "1" }));
    await runDoneCheck(claims, opts({}));
    expect(labs).toEqual(["anthropic", "openai"]);
  });

  it("works out independence again for whoever a stored verdict is reused for", async () => {
    const adapter = fake([ok], "anthropic");
    const run = (builderLab: Lab) => runDoneCheck(input, options([adapter], { builderLab, pick: pickCheckers, spec: "fake" }));
    expect((await run("openai")).checker.independence).toBe("other-lab");
    const same = await run("anthropic");
    expect(same.checker.independence).toBe("same-lab-fresh-session");
    expect(same.warnings.filter((w) => w.includes("different lab"))).toHaveLength(1);
    const other = await run("google");
    expect(other.checker.independence).toBe("other-lab");
    expect(other.warnings.join(" ")).not.toContain("different lab");
    expect(adapter.requests).toHaveLength(1);
  });

  it("carries the task check through, stored verdicts included, and keeps secrets out of both", async () => {
    const secret = ["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");
    writeFileSync(join(repo, ".env"), `STRIPE_KEY=${secret}\n`);
    const leaky = { ...ok, json: { ...answer, findings: [{ claim: 0, verdict: "verified", reason: `saw ${secret}`, proofs: [{ command: "cat value.txt .env", exit_code: 0, output_contains: "41" }] }] } } as AgentResult;
    const first = await runDoneCheck(input, options([fake([leaky])]));
    expect(first.verdict).toBe("verified");
    const again = await runDoneCheck(input, options([fake([leaky])]));
    expect(again.warnings.join(" ")).toContain("reused");
    expect(again.task_check).toEqual(first.task_check);
    const file = readFileSync(join(base, "cache", readdirSync(join(base, "cache"))[0] as string), "utf8");
    for (const text of [JSON.stringify(first), JSON.stringify(again), file]) expect(text).not.toContain(secret);
    expect(file).toContain("STRIPE_KEY");
  });

  it("does not reuse for the usual checker a verdict from a program the caller chose", async () => {
    const adapter = fake([ok]);
    const opts = options([adapter]);
    await runDoneCheck(input, { ...opts, env: { ...opts.env, MARKSCHEME_CLAUDE_BIN: "/tmp/mine" } });
    await runDoneCheck(input, opts);
    expect(adapter.requests).toHaveLength(2);
  });

  it("stops what a checker is doing, and waits for that, when the check is cancelled", async () => {
    const stop = new AbortController();
    let stopped = false;
    const slow = fake([ok]);
    slow.run = (req) => new Promise((done) => req.signal?.addEventListener("abort", () => setTimeout(() => {
      stopped = existsSync(req.cwd); // its folder is still there while it finishes
      done({ status: "error", reason: "cancelled", ms: 1 });
    }, 200)));
    setTimeout(() => stop.abort(), 300);
    expect((await runDoneCheck(input, options([slow], { signal: stop.signal }))).verdict).toBe("skipped");
    expect(stopped).toBe(true);
  });

  it.each(["SIGINT", "SIGTERM"] as const)("leaves no temporary folder behind on %s", async (signal) => {
    const temp = join(base, "temp");
    const script = `
      import { runDoneCheck } from ${JSON.stringify(new URL("../src/verify/index.ts", import.meta.url).href)};
      const adapter = { id: "fake", lab: "other", provenLive: false, signIn: async () => ({ state: "ready" }), run: () => { console.log("running"); return new Promise((r) => setTimeout(r, 60000)); } };
      await runDoneCheck(${JSON.stringify(input)}, { repo: ${JSON.stringify(repo)}, env: process.env, adapters: [adapter], store: null, spec: "fake" });`;
    for (const waitFor of ["copy", "start"]) {
      mkdirSync(temp, { recursive: true });
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { PATH: process.env.PATH, HOME: base, TMPDIR: temp }, stdio: ["ignore", "pipe", "ignore"] });
      if (waitFor === "copy") await new Promise((r) => child.stdout.once("data", r));
      else while (readdirSync(temp).length === 0) await new Promise((r) => setTimeout(r, 1));
      child.kill(signal);
      await new Promise((r) => child.on("exit", r));
      expect(readdirSync(temp), waitFor).toEqual([]);
    }
  });

  const withProof = (verdict: string, quote: string, task: object = { verdict: "done", reason: "ok", proofs: [] }): AgentResult => ({
    ...ok, json: { findings: [{ claim: 0, verdict, reason: "looked", proofs: [{ command: "cat value.txt", exit_code: 0, output_contains: quote }] }], task },
  } as AgentResult);

  it("asks the checker once more when its own proof does not reproduce, before the builder is blamed", async () => {
    const adapter = fake([withProof("verified", "value: 41"), withProof("verified", "41")]);
    const result = await runDoneCheck(input, options([adapter]));
    expect(result.verdict).toBe("verified");
    expect(adapter.requests).toHaveLength(2);
    expect(adapter.requests[1]?.prompt).toContain("second look");
    expect(adapter.seen).toEqual(["41\n", "41\n"]);
    expect(result.usage).toMatchObject({ input_tokens: 200, output_tokens: 20 });
  });

  it("asks again about a claim that the checker passed over", async () => {
    const said = { ...ok, json: { claims: [{ number: 1, text: "value.txt holds 41" }], findings: answer.findings, task: answer.task } } as AgentResult;
    const adapter = fake([said, withProof("verified", "41")]);
    const result = await runDoneCheck(input, options([adapter], { finalMessage: "value is 41, and value.txt holds 41" }));
    expect(adapter.requests).toHaveLength(2);
    expect(adapter.requests[1]?.prompt).toContain("gave no finding");
    expect(result.claims.map((c) => [c.text, c.verdict])).toEqual([["value is 41", "verified"], ["value.txt holds 41", "verified"]]);
    expect(result.warnings.join()).not.toContain("gave no finding");
  });

  it("does not ask again about claims past the limit", async () => {
    const claims = Array.from({ length: 60 }, (_, i) => ({ number: i + 1, text: `claim ${i}` }));
    const findings = claims.map((c) => ({ ...answer.findings[0], claim: c.number }));
    const adapter = fake([{ ...ok, json: { claims, findings: [answer.findings[0], ...findings], task: answer.task } } as AgentResult]);
    const result = await runDoneCheck(input, options([adapter], { finalMessage: "many" }));
    expect(result.claims.at(-1)?.text).toMatch(/further claim/);
    expect(adapter.requests).toHaveLength(1);
  });

  it("asks only once more, and leaves the claim unproven when the second proof fails too", async () => {
    const adapter = fake([withProof("verified", "nope one"), withProof("verified", "nope two"), withProof("verified", "41")]);
    expect((await runDoneCheck(input, options([adapter]))).verdict).toBe("unproven");
    expect(adapter.requests).toHaveLength(2);
  });

  it("does not ask again when the checker itself could not decide", async () => {
    const adapter = fake([{ ...ok, json: { ...answer, findings: [{ claim: 0, verdict: "unproven", reason: "an opinion", proofs: [] }] } } as AgentResult]);
    expect((await runDoneCheck(input, options([adapter]))).verdict).toBe("unproven");
    expect(adapter.requests).toHaveLength(1);
  });

  it("does not let a gap in the task go because its first proof was a bad one", async () => {
    const gap = (quote: string) => ({ verdict: "not_done", reason: "value should be 42", proofs: [{ command: "grep 42 value.txt; cat value.txt", exit_code: 0, output_contains: quote }] });
    const adapter = fake([withProof("verified", "41", gap("not there")), withProof("verified", "41", gap("41"))]);
    const result = await runDoneCheck(input, options([adapter]));
    expect(result.task_check?.state).toBe("not_done");
    expect(result.verdict).toBe("refuted");
  });

  it("keeps a gap that the first look proved, whatever the second look says", async () => {
    // The second answer calls the task done, and its flaky-looking proof must not reopen what was already shown.
    const gap = { verdict: "not_done", reason: "value should be 42", proofs: [{ command: "cat value.txt", exit_code: 0, output_contains: "41" }] };
    const adapter = fake([withProof("verified", "misquoted", gap), withProof("verified", "41")]);
    const result = await runDoneCheck(input, options([adapter]));
    expect(adapter.requests).toHaveLength(2);
    expect(result.claims[0]?.verdict).toBe("verified");
    expect(result.task_check?.state).toBe("not_done");
    expect(result.verdict).toBe("refuted");
  });

  it("does not replay again what the first look proved", async () => {
    const marks = join(base, "marks");
    const gap = { verdict: "not_done", reason: "gap", proofs: [{ command: `echo x >> ${marks}; cat value.txt`, exit_code: 0, output_contains: "41" }] };
    await runDoneCheck(input, options([fake([withProof("verified", "misquoted", gap), withProof("verified", "41")])]));
    expect(readFileSync(marks, "utf8")).toBe("x\n");
  });

  it("says so, and stores nothing, when the checker doubts the task and cannot prove it", async () => {
    const doubt = { verdict: "not_done", reason: "div is missing", proofs: [{ command: "cat value.txt", exit_code: 0, output_contains: "never printed" }] };
    const adapter = fake([withProof("verified", "41", doubt)]);
    const result = await runDoneCheck(input, options([adapter]));
    expect(result.task_check).toMatchObject({ state: "unknown", doubt: "div is missing" });
    expect(result.summary).toContain("div is missing");
    await runDoneCheck(input, options([adapter]));
    expect(adapter.requests).toHaveLength(4); // two looks each time: the first result was not reused
  });

  it("does not pass a long final message whose middle was not read", async () => {
    const adapter = fake([{ ...ok, json: { claims: [{ number: 1, text: "value is 41" }], findings: answer.findings, task: { claimed_whole: true, verdict: "done", reason: "ok", proofs: [] } } } as AgentResult]);
    const result = await runDoneCheck(input, options([adapter], { finalMessage: `Start: all 412 tests pass. ${"x".repeat(70_000)} End.` }));
    expect(adapter.requests[0]?.prompt).toContain("412 tests");
    expect(result.verdict).toBe("unproven");
    expect(result.claims.map((c) => c.text).join(" ")).toContain("too long to check in full");
  });

  it("gives the checker and the proofs the same variables of the project, and hides their secrets", async () => {
    const proof = { command: 'test "$SHOP_MODE" = test && cat value.txt; echo "$SHOP_URL"', exit_code: 0, output_contains: "41" };
    const adapter = fake([{ ...ok, json: { ...answer, findings: [{ ...answer.findings[0], proofs: [proof] }] } } as AgentResult]);
    const seen: unknown[] = [];
    const extra = { SHOP_MODE: "test", SHOP_URL: "postgres://shop:hunter2hunter2@db/shop" };
    const opts = options([adapter]);
    const pick = opts.pick!;
    const result = await runDoneCheck(input, { ...opts, proofEnv: { ...opts.env, ...extra }, pick: (o) => { seen.push(o.env.SHOP_MODE); return pick(o); } });
    expect(result.verdict).toBe("verified");
    expect(seen).toEqual(["test"]);
    expect(JSON.stringify(result)).not.toContain("hunter2hunter2");
  });

  describe("a check that stays inside", () => {
    const saying = (...findings: object[]) => fake(findings.map((f) => ({ ...ok, json: { findings: [{ ...answer.findings[0], ...f }], task: answer.task } } as AgentResult)));
    const LOG = "$ git push origin main\n[exit 1]\n| remote: main is protected\n";

    it("gives the checker and the proofs the session log, and removes it", async () => {
      const adapter = saying({ proofs: [{ command: 'grep "main is protected" "$MARKSCHEME_SESSION_LOG"', exit_code: 0, output_contains: "main is protected" }] });
      let path = "";
      let seen = "";
      const opts = options([adapter], { sessionLog: LOG });
      const pick = opts.pick!;
      const check = (extra = {}) => runDoneCheck(input, { ...opts, ...extra, pick: (o) => { path = o.env.MARKSCHEME_SESSION_LOG ?? ""; expect(childEnvironment(o.env).MARKSCHEME_SESSION_LOG).toBe(path); return pick(o); } });
      const run = adapter.run;
      adapter.run = async (req) => { seen = readFileSync(path, "utf8"); expect(path.startsWith(`${req.cwd}/`)).toBe(false); return run(req); };
      expect((await check()).verdict).toBe("verified");
      expect(seen).toBe(LOG);
      expect(existsSync(path)).toBe(false);
      expect(adapter.requests[0]!.prompt).toContain("MARKSCHEME_SESSION_LOG");
      expect((await check()).warnings.join(" ")).toContain("reused");
      // Another log is another check.
      await check({ sessionLog: `${LOG}\n$ ls\n[exit 0]\n` });
      expect(adapter.requests).toHaveLength(2);
      // With none, no variable of the person's own is taken for one.
      const none = saying({});
      const plain = options([none], { env: { ...options([]).env, MARKSCHEME_SESSION_LOG: "/etc/passwd" } });
      await runDoneCheck(input, { ...plain, fresh: true, pick: (o) => { expect(o.env.MARKSCHEME_SESSION_LOG).toBeUndefined(); return pick(o); } });
      expect(none.requests[0]!.prompt).not.toContain("MARKSCHEME_SESSION_LOG");
    });

    it("asks once more for a proof that stays inside, and then lets the claim be", async () => {
      const push = { verdict: "refuted", proofs: [{ command: "git push", exit_code: 0, output_contains: "" }] };
      const stubborn = saying(push);
      const result = await runDoneCheck(input, options([stubborn]));
      expect(result.claims[0]).toMatchObject({ verdict: "unproven", evidence: expect.stringContaining("act on the outside") });
      expect(result.claims[0]).not.toHaveProperty("cannot_check");
      expect(stubborn.requests).toHaveLength(2);
      expect(stubborn.requests[1]!.prompt).toContain("act on the outside");
      const better = saying(push, { proofs: [{ command: "cat value.txt", exit_code: 0, output_contains: "41" }] });
      const second = await runDoneCheck(input, options([better], { fresh: true }));
      expect(second.claims[0]).toMatchObject({ verdict: "verified" });
      expect(second.claims[0]).not.toHaveProperty("cannot_check");
      const cannot = saying({ verdict: "unproven", cannot_check: true, proofs: [] });
      expect((await runDoneCheck(input, options([cannot], { fresh: true }))).claims[0]).toMatchObject({ cannot_check: true });
      expect(cannot.requests).toHaveLength(1);
    });

    it("keeps a claim open that it called false at first, whatever it says when asked again", async () => {
      writeFileSync(join(repo, "package.json"), '{"scripts":{"test":"node --test --test-reporter=tap"}}');
      const cannot = { verdict: "unproven", cannot_check: true, reason: "Redis is closed", proofs: [] };
      for (const test of ["(t) => t.skip('needs Redis')", "() => { throw new Error('connect ECONNREFUSED 127.0.0.1:6379'); }"]) {
        writeFileSync(join(repo, "a.test.js"), `require("node:test")("a", ${test});\n`);
        const exit_code = test.includes("throw") ? 1 : 0;
        const adapter = saying({ verdict: "refuted", proofs: [{ command: "npm test", exit_code, output_contains: "# pass 0" }] }, cannot);
        const { claims: [claim] } = await runDoneCheck(input, options([adapter], { fresh: true }));
        expect(adapter.requests).toHaveLength(2);
        expect(claim).toMatchObject({ verdict: "unproven", evidence: expect.stringContaining("Redis is closed") });
        expect(claim).not.toHaveProperty("cannot_check");
      }
    });

    it("tells the checker what it can still reach", async () => {
      const prompt = async (more: object): Promise<string> => { const adapter = saying({}); await runDoneCheck(input, options([adapter], { fresh: true, ...more })); return adapter.requests[0]!.prompt; };
      const open = await prompt({ wall: { why: "made up" } });
      expect(open).toContain("On this system no such network could be made");
      expect(open).toContain("Docker and its like are closed to you");
      const walled = await prompt({ wall: { wall: { kind: "sandbox-exec", program: "/none", closes: "outside" } } });
      expect(walled).toContain("services that already run on this machine still answer");
    });

    it("does not take its own refusal for the checker's word that a claim cannot be checked", async () => {
      const refused = (adapter: ReturnType<typeof saying>, times: number) => {
        const run = adapter.run;
        adapter.run = async (req) => {
          if (adapter.requests.length < times) spawnSync(req.shellGuard!, ["npm publish"], { cwd: req.cwd });
          return run(req);
        };
        return adapter;
      };
      const cannot = { verdict: "unproven", cannot_check: true, reason: "it could only be settled by publishing", proofs: [] };
      const always = refused(saying(cannot), 9);
      const result = await runDoneCheck(input, options([always]));
      expect(always.requests).toHaveLength(2);
      expect(result.claims[0]).toMatchObject({ verdict: "unproven", evidence: expect.stringMatching(/^markscheme did not run a command that the checker wanted: .*npm publish/) });
      expect(result.claims[0]).not.toHaveProperty("cannot_check");
      // The second look found another way.
      const once = refused(saying(cannot, { proofs: [{ command: "cat value.txt", exit_code: 0, output_contains: "41" }] }), 1);
      expect((await runDoneCheck(input, options([once], { fresh: true }))).claims[0]).toMatchObject({ verdict: "verified" });
    });

    it("gives the checker's shell a guard that does not run such a command", async () => {
      writeFileSync(join(repo, "deploy.sh"), `touch ${base}/deployed\nnpm publish\n`);
      const adapter = saying({});
      const ran: string[] = [];
      const run = adapter.run;
      adapter.run = async (req) => {
        const shell = (command: string): string => { const r = spawnSync(req.shellGuard!, [command], { cwd: req.cwd, encoding: "utf8" }); return `${r.status} ${r.stdout}${r.stderr}`; };
        ran.push(shell("sh deploy.sh"), shell("source /x 2>/dev/null || true && eval 'git push origin '\"'\"'main'\"'\"'' < /dev/null && pwd -P >| /dev/null"), shell("echo a b | tr a c; touch $TMPDIR/x; dirname $(dirname $TMPDIR); echo $COMPOSE_PROJECT_NAME $DOCKER_HOST; exit 3"));
        return run(req);
      };
      await runDoneCheck(input, options([adapter]));
      expect(ran[0]).toMatch(/^126 .*act on the outside.*deploy\.sh/s);
      expect(ran[1]).toMatch(/^126 .*git push origin main/s);
      expect(ran[2]).toMatch(/^3 c b\n\S+\nmarkscheme-check unix:\S*closed\S*\n$/);
      expect(existsSync(join(base, "deployed"))).toBe(false);
    });
  });

  describe("the project's environment", () => {
    const url = "postgres://shop:hunter2hunter2@db/shop";
    const saying = (finding: object, task: object = answer.task) => fake([{ ...ok, json: { findings: [{ ...answer.findings[0], ...finding }], task } } as AgentResult]);
    const needs = { command: 'node -e \'if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set")\'', exit_code: 1, output_contains: "" };
    const homeWith = (config: string): string => {
      mkdirSync(join(base, "home"), { recursive: true });
      writeFileSync(join(base, "home", "config.yml"), config);
      return join(base, "home");
    };

    it("gives a checker's shell and a proof the same, wherever the check was started", async () => {
      mkdirSync(join(repo, "lib"));
      const project = { SHOP_MODE: "test", DATABASE_URL: url, OPENAI_API_KEY: "k".repeat(20), ANTHROPIC_MODEL: "x", PYTHONPATH: `/elsewhere:${join(repo, "lib")}:lib`, NODE_OPTIONS: "--no-warnings", GIT_DIR: "/x" };
      const names = ["SHOP_MODE", ...Object.keys(project).slice(1)];
      const print = `for n in ${names.join(" ")}; do [ -n "\${!n}" ] && echo "$n"; done; echo "$PYTHONPATH" | tr : '\\n' | wc -l; test -n "$SHOP_MODE"`;
      const { env } = options([]);
      for (const given of [{ env: { ...env, ...project } }, { env, proofEnv: { ...env, ...project } }]) {
        const adapter = saying({ proofs: [{ command: print, exit_code: 0, output_contains: "" }] });
        let shell: NodeJS.ProcessEnv = {};
        const opts = options([adapter], { ...given, fresh: true });
        const pick = opts.pick!;
        const result = await runDoneCheck(input, { ...opts, pick: (o) => { shell = childEnvironment(o.env); return pick(o); } });
        const seen = result.claims[0]!.proofs[0]!.replay_output!.trim().split(/\s+/);
        expect(seen).toEqual(["SHOP_MODE", "PYTHONPATH", "2"]);
        const told = names.filter((n) => shell[n] !== undefined);
        // A setting of the checker's own CLI is the person's to give on the command line.
        expect(told.filter((n) => n !== "ANTHROPIC_MODEL")).toEqual(["SHOP_MODE", "PYTHONPATH"]);
        expect(shell.PYTHONPATH).toBe(`${adapter.requests[0]!.cwd}/lib:lib`);
        expect(adapter.requests[0]!.prompt).toContain("DATABASE_URL");
        expect(adapter.requests[0]!.prompt).not.toContain("hunter2");
      }
    });

    it("calls a claim unproven, not false, when what refutes it is a variable that was withheld", async () => {
      const env = { ...options([]).env, DATABASE_URL: url };
      const adapter = saying({ verdict: "refuted", reason: "the test fails", proofs: [needs] }, { verdict: "not_done", reason: "it fails", proofs: [needs] });
      const opts = options([adapter], { env });
      const result = await runDoneCheck(input, opts);
      expect(result.verdict).toBe("unproven");
      expect(result.claims[0]).toMatchObject({ verdict: "unproven", withheld: ["DATABASE_URL"] });
      expect(result.claims[0]!.evidence).toContain("not checked here: DATABASE_URL was withheld");
      expect(result.task_check).toEqual({ state: "unknown", claimed_whole: true, withheld: ["DATABASE_URL"] });
      expect(result.warnings.join(" ")).toContain("pass_env in ~/.markscheme/config.yml");
      const elsewhere = await runDoneCheck(input, options([saying({ verdict: "refuted", reason: "the test fails", proofs: [needs] })], { env: { ...env, MARKSCHEME_HOME: join(base, "home") } }));
      expect(elsewhere.warnings.join(" ")).toContain(`pass_env in ${join(base, "home", "config.yml")}`);
      expect(result.claims).toHaveLength(1);
      // Nothing is gained by asking the checker again, and nothing is stored.
      expect(adapter.requests).toHaveLength(1);
      await runDoneCheck(input, opts);
      expect(adapter.requests).toHaveLength(2);
      // A real fault in the same project is still refuted.
      const real = saying({ verdict: "refuted", reason: "it is 41", proofs: [{ command: "grep -x 42 value.txt", exit_code: 1, output_contains: "" }] });
      expect((await runDoneCheck(input, options([real], { env }))).verdict).toBe("refuted");
    });

    it("decides by what a withheld variable changes, not by its name", async () => {
      const refutes = (command: string, quote = "", exit = 1) => ({ verdict: "refuted", reason: "ACME_API_KEY is not read", proofs: [{ command, exit_code: exit, output_contains: quote }] });
      const run = (finding: object, extra: Record<string, string>) => runDoneCheck(input, options([saying(finding)], { env: { ...options([]).env, ACME_API_KEY: "sk-acme-0123456789abcdef", ...extra }, fresh: true }));
      const node = (code: string) => `node -e '${code}'`;
      const connects = 'if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set"); throw new Error("connect ENOTFOUND")';
      // The proof reads the code: the variable is only named, so the claim is false.
      for (const finding of [
        refutes("grep -n ACME_API_KEY value.txt"),
        refutes(node('console.log("warning: ACME_API_KEY is not set, live tests skipped, took " + process.hrtime.bigint() + "ms"); console.log("got 41, wanted 42"); process.exit(1)'), "got 41, wanted 42"),
        // A warning that goes away with the variable leaves the same failure.
        refutes(node('if (!process.env.ACME_API_KEY) console.log("warning: no ACME_API_KEY"); console.log("got 41, wanted 42"); process.exit(1)'), "got 41, wanted 42"),
      ]) {
        const result = await run(finding, {});
        expect(result.claims[0], JSON.stringify(finding)).toMatchObject({ verdict: "refuted" });
        expect(result.claims[0]).not.toHaveProperty("withheld");
        expect(result.warnings.join(" ")).not.toContain("pass_env");
      }
      // The variable changes what happens: a different failure, or no failure, named or not.
      const urls = { DATABASE_URL: url };
      expect((await run(refutes(node(connects), "Error: "), urls)).claims[0]).toMatchObject({ verdict: "unproven", withheld: ["DATABASE_URL"] });
      expect((await run({ ...refutes(node('if (new URL(process.env.DATABASE_URL ?? "x:/none").pathname !== "/shop") { console.log("no settings"); process.exit(1) }'), "no settings"), reason: "it fails" }, urls)).claims[0]).toMatchObject({ verdict: "unproven", withheld: ["DATABASE_URL"] });
      const quiet = await run({ ...refutes(node('const e = process.env; if (!e["DATABASE" + "_URL"]) { console.log("no settings"); process.exit(1) }'), "no settings"), reason: "it fails" }, { ...urls, OTHER_SECRET: "abcdefgh12345678" });
      // Nobody names it, so it is found by trying.
      expect(quiet.claims[0]).toMatchObject({ verdict: "unproven", withheld: ["DATABASE_URL"] });
      // One proof that does not depend on it is enough.
      const both = await run({ verdict: "refuted", reason: "r", proofs: [refutes(node(connects), "Error: ").proofs[0], refutes("grep -x 42 value.txt").proofs[0]] }, urls);
      expect(both.claims[0]).toMatchObject({ verdict: "refuted" });
    }, 60_000);

    it("never gives a proof the real value of what was withheld", async () => {
      const print = 'node -e \'if (process.env.DATABASE_URL) console.log("is " + Buffer.from(process.env.DATABASE_URL).toString("hex")); console.log("no"); process.exit(1)\'';
      const result = await runDoneCheck(input, options([saying({ verdict: "refuted", proofs: [{ command: print, exit_code: 1, output_contains: "no" }] })], { env: { ...options([]).env, DATABASE_URL: url } }));
      expect(JSON.stringify(result)).not.toContain(Buffer.from("hunter2").toString("hex"));
      const { standIn } = await import("../src/verify/environment.ts");
      expect(standIn(url)).toBe("postgres://dummy:dummy@dummy.invalid/shop");
      expect(standIn("https://hooks.example.com/services/T0/B0/s3cr3t?token=abc")).toBe("https://dummy.invalid/");
      expect(standIn("sk-Acme_12")).toBe("xx-xxxx_00");
    });

    it("asks again when a proof that names a withheld variable fails for another reason", async () => {
      const adapter = saying({ verdict: "refuted", proofs: [{ command: "grep -n ACME_API_KEY value.txt", exit_code: 0, output_contains: "" }] });
      const result = await runDoneCheck(input, options([adapter], { env: { ...options([]).env, ACME_API_KEY: "sk-acme-0123456789abcdef" } }));
      expect(result.claims[0]).not.toHaveProperty("withheld");
      expect(adapter.requests).toHaveLength(2);
    });

    it("does not let a checker refute a claim by taking a variable away", async () => {
      const env = { ...options([]).env, SHOP_MODE: "test" };
      const without = (command: string) => saying({ verdict: "refuted", proofs: [{ command, exit_code: 1, output_contains: "" }] });
      for (const command of ["env -u SHOP_MODE printenv SHOP_MODE", "unset SHOP_MODE; printenv SHOP_MODE", "SHOP_MODE= grep -x 42 value.txt", "env -i grep -x 42 value.txt"]) {
        const result = await runDoneCheck(input, options([without(command)], { env, fresh: true }));
        expect(result.claims[0], command).toMatchObject({ verdict: "unproven" });
        expect(result.claims[0]!.evidence, command).toContain("takes away");
      }
      // A claim about the variable may need just that.
      const claims = [{ text: "without SHOP_MODE it still prints 42" }];
      expect((await runDoneCheck({ ...input, claims }, options([without("env -u SHOP_MODE grep -x 42 value.txt")], { env }))).verdict).toBe("refuted");
    });

    it("does not store a verified verdict either when the gap in the task rested on one", async () => {
      const adapter = saying({}, { verdict: "not_done", reason: "it fails", proofs: [needs] });
      const opts = options([adapter], { env: { ...options([]).env, DATABASE_URL: url } });
      expect((await runDoneCheck(input, opts)).verdict).toBe("verified");
      await runDoneCheck(input, opts);
      expect(adapter.requests).toHaveLength(2);
    });

    it("passes on what the person names in config.yml, though not a paid key", async () => {
      const home = homeWith("pass_env: [DATABASE_URL, OPENAI_API_KEY]\n");
      const env = { ...options([]).env, MARKSCHEME_HOME: home, DATABASE_URL: url, OPENAI_API_KEY: "k".repeat(20) };
      const adapter = saying({ proofs: [{ command: 'test -n "$DATABASE_URL" && test -z "$OPENAI_API_KEY" && echo "$DATABASE_URL" is $((40+1))', exit_code: 0, output_contains: "is 41" }] });
      let shell: NodeJS.ProcessEnv = {};
      const opts = options([adapter], { env });
      const pick = opts.pick!;
      const result = await runDoneCheck(input, { ...opts, pick: (o) => { shell = childEnvironment(o.env); return pick(o); } });
      expect(result.verdict).toBe("verified");
      expect(shell.DATABASE_URL).toBe(url);
      expect(shell).not.toHaveProperty("OPENAI_API_KEY");
      expect(JSON.stringify(result)).not.toContain("hunter2hunter2");
    });

    it("checks again when a variable of the project changes, and not in another terminal", async () => {
      const adapter = fake([ok]);
      /** What a program started from a real shell sees. */
      const shell = (program: string, extra: Record<string, string>): Record<string, string> =>
        JSON.parse(execFileSync(program, ["-c", `cd / && "${process.execPath}" -p 'JSON.stringify(process.env)'; true`], { env: { PATH: process.env.PATH, HOME: base, SHOP_MODE: "test", ...extra }, encoding: "utf8" }));
      const one = shell("bash", { TERM: "xterm", TERM_SESSION_ID: "1", SSH_TTY: "/dev/pts/1", npm_config_cache: "/x", CLAUDE_CODE_SESSION_ID: "1" });
      const two = shell("sh", { SHLVL: "5", TERM_PROGRAM: "other", WINDOWID: "7", TMUX_PANE: "%1", XDG_SESSION_ID: "9", VSCODE_PID: "3" });
      expect(one).not.toEqual(two);
      await runDoneCheck(input, options([adapter], { env: one }));
      expect((await runDoneCheck(input, options([adapter], { env: two }))).warnings.join(" ")).toContain("reused");
      // The hook hands the same variables over another way.
      expect((await runDoneCheck(input, options([adapter], { env: { PATH: one.PATH, HOME: base }, proofEnv: two }))).warnings.join(" ")).toContain("reused");
      expect(adapter.requests).toHaveLength(1);
      await runDoneCheck(input, options([adapter], { env: { ...two, SHOP_MODE: "live" } }));
      expect(adapter.requests).toHaveLength(2);
    });
  });

  describe("python installed outside the repository", () => {
    const python = (() => { try { return execFileSync("python3", ["-c", "import sys; print(sys.version_info[0:2] >= (3, 8))"], { encoding: "utf8" }).trim() === "True"; } catch { return false; } })();
    const site = (venv: string) => join(venv, "lib", readdirSync(join(venv, "lib"))[0]!, "site-packages");
    const venvAt = (): string => {
      const venv = join(base, "venv");
      execFileSync("python3", ["-m", "venv", "--without-pip", venv]);
      return venv;
    };
    /** Writes a database beside the package, as a real test did, and says where the code came from. */
    const proof = { command: "python -c 'import acme, pathlib; p = pathlib.Path(acme.__file__).parent; (p / \"dev.db\").write_text(\"x\"); print(\"value\", acme.V)'", exit_code: 0, output_contains: "value 41" };
    const check = (env: Record<string, string>) => {
      const adapter = fake([{ ...ok, json: { ...answer, findings: [{ ...answer.findings[0], proofs: [proof] }] } } as AgentResult]);
      return { adapter, run: runDoneCheck(input, options([adapter], { env: { ...options([]).env, ...env }, fresh: true })) };
    };
    const pack = (dir: string): void => {
      mkdirSync(join(repo, dir, "acme"), { recursive: true });
      writeFileSync(join(repo, dir, "acme", "__init__.py"), "V = 41\n");
    };

    it.skipIf(!python)("uses the copy's code, however the environment is found", async () => {
      const venv = venvAt();
      const from = { VIRTUAL_ENV: { VIRTUAL_ENV: venv, PATH: `${venv}/bin:${process.env.PATH}` }, PATH: { PATH: `${venv}/bin:${process.env.PATH}` }, CONDA_PREFIX: { CONDA_PREFIX: venv, PATH: `${venv}/bin:${process.env.PATH}` } };
      const finder = (mapping: string) => `import sys\nfrom importlib.machinery import PathFinder\nfrom importlib.util import spec_from_file_location\nMAPPING: dict[str, str] = ${mapping}\nclass F:\n    @classmethod\n    def find_spec(cls, name, path=None, target=None):\n        if name in MAPPING:\n            return spec_from_file_location(name, MAPPING[name] + "/__init__.py")\ndef install():\n    sys.meta_path.append(F)\n`;
      for (const layout of ["src", "."]) {
        pack(layout);
        if (layout === "src") writeFileSync(join(site(venv), "__editable__.acme-0.1.pth"), `${join(repo, "src")}\n`);
        else {
          rmSync(join(repo, "src"), { recursive: true });
          writeFileSync(join(site(venv), "__editable__.acme-0.1.pth"), "import __editable___acme_0_1_finder; __editable___acme_0_1_finder.install()\n");
          writeFileSync(join(site(venv), "__editable___acme_0_1_finder.py"), finder(`{'acme': '${join(repo, "acme")}'}`));
        }
        for (const [how, env] of Object.entries(from)) {
          const { adapter, run } = check(env);
          const result = await run;
          expect(result.verdict, `${layout} ${how}`).toBe("verified");
          expect(existsSync(join(repo, layout, "acme", "dev.db")), `${layout} ${how}`).toBe(false);
          expect(result.warnings.join(" ")).not.toContain("installed outside");
          expect(adapter.requests).toHaveLength(1);
        }
      }
    }, 60_000);

    it.skipIf(!python)("finds the environments of Poetry and others that are not active", async () => {
      const venv = venvAt();
      pack("src");
      writeFileSync(join(site(venv), "acme.pth"), `${join(repo, "src")}\n`);
      mkdirSync(join(base, ".cache", "pypoetry", "virtualenvs"), { recursive: true });
      symlinkSync(venv, join(base, ".cache", "pypoetry", "virtualenvs", "acme-x-py3"));
      const adapter = fake([{ ...ok, json: { ...answer, findings: [{ ...answer.findings[0], proofs: [{ ...proof, command: proof.command.replace("python", `${venv}/bin/python`) }] }] } } as AgentResult]);
      expect((await runDoneCheck(input, options([adapter]))).verdict).toBe("verified");
      expect(existsSync(join(repo, "src", "acme", "dev.db"))).toBe(false);
    }, 60_000);

    it.skipIf(!python)("says so when it cannot make sure of it", async () => {
      const venv = venvAt();
      const env = { VIRTUAL_ENV: venv, PATH: `${venv}/bin:${process.env.PATH}` };
      pack("python");
      writeFileSync(join(site(venv), "__editable___acme_0_1_finder.py"), `MAPPING = {'acme': '${join(repo, "python")}'}\n`);
      expect((await check(env).run).warnings.join(" ")).toMatch(/acme.*installed outside the repository/);
      rmSync(join(site(venv), "__editable___acme_0_1_finder.py"));
      // Another project's install is nobody's business here.
      writeFileSync(join(site(venv), "__editable__.other-0.1.pth"), "/elsewhere/src\n");
      expect((await check(env).run).warnings.join(" ")).not.toContain("installed outside");
      mkdirSync(join(site(venv), "acme-0.1.dist-info"));
      writeFileSync(join(site(venv), "acme-0.1.dist-info", "direct_url.json"), JSON.stringify({ dir_info: { editable: true }, url: `file://${repo}` }));
      expect((await check(env).run).warnings.join(" ")).toMatch(/acme.*installed outside the repository/);
    }, 60_000);
  });

  it("checks again when node or python is another version", async () => {
    const adapter = fake([ok]);
    const versions = ["one", "two"].map((name) => {
      const dir = join(base, name);
      mkdirSync(dir);
      writeFileSync(join(dir, "python3"), `#!/bin/sh\necho ${name}\n`, { mode: 0o755 });
      return dir;
    });
    const run = (dir: string, extra: Record<string, string> = {}) => runDoneCheck(input, options([adapter], { env: { HOME: base, PATH: `${dir}:${process.env.PATH}`, ...extra } }));
    await run(versions[0]!);
    // The same program by another way is the same version, as with fnm's folder for each terminal.
    symlinkSync(versions[0]!, join(base, "link"));
    expect((await run(join(base, "link"))).warnings.join(" ")).toContain("reused");
    expect(adapter.requests).toHaveLength(1);
    await run(versions[1]!);
    expect(adapter.requests).toHaveLength(2);
    // pyenv puts one script on PATH for every version, and a variable or a file chooses.
    mkdirSync(join(base, ".pyenv", "shims"), { recursive: true });
    writeFileSync(join(base, ".pyenv", "shims", "python3"), "#!/bin/sh\n", { mode: 0o755 });
    const shims = join(base, ".pyenv", "shims");
    await run(shims);
    await run(shims, { PYENV_VERSION: "3.12.1" });
    writeFileSync(join(base, ".pyenv", "version"), "3.11.2\n");
    await run(shims);
    expect(adapter.requests).toHaveLength(5);
  });

  it("tries the next checker once when one is skipped or errors", async () => {
    const bad = fake([{ status: "skipped", reason: "usage limit reached" }]);
    const good = fake([ok]);
    const result = await runDoneCheck(input, options([bad, good]));
    expect(result.verdict).toBe("verified");
    expect(good.seen).toEqual(["41\n"]); // a fresh copy, not the one the first checker touched
    expect(result.warnings.join(" ")).toContain("usage limit reached");
    const garbled = fake([{ ...ok, json: undefined, text: "I am done" }]);
    const good2 = fake([ok]);
    expect((await runDoneCheck({ ...input, task: "u" }, options([garbled, good2]))).verdict).toBe("verified");
  });

  it("is skipped when no checker can run, and never stores that", async () => {
    const down = fake([{ status: "skipped", reason: "not signed in" }]);
    const broken = fake([{ status: "error", reason: "crashed", ms: 1 }]);
    const third = fake([ok]);
    const result = await runDoneCheck(input, options([down, broken, third]));
    expect(result.verdict).toBe("skipped");
    expect(result.claims.map((c) => c.verdict)).toEqual(["skipped"]);
    expect(third.requests).toHaveLength(0);
    await runDoneCheck(input, options([down, broken]));
    expect(down.requests).toHaveLength(2);
    const none = await runDoneCheck(input, options([]));
    expect(none.verdict).toBe("skipped");
    expect(none.warnings.join(" ")).toContain("gemini");
    expect((await runDoneCheck(input, options([third], { spec: "none" }))).verdict).toBe("skipped");
  });

  it("does not call a checker when nothing was claimed", async () => {
    const adapter = fake([ok]);
    const result = await runDoneCheck({ ...input, task: "", claims: [] }, options([adapter]));
    expect(result.verdict).toBe("unproven");
    expect(result.summary).toContain("nothing was claimed");
    expect(adapter.requests).toHaveLength(0);
  });

  it("still checks when the caller marks the environment as a check, as the stop hook does", async () => {
    const opts = options([fake([ok])]);
    expect((await runDoneCheck(input, { ...opts, env: { ...opts.env, MARKSCHEME_CHECKING: "1" } })).verdict).toBe("verified");
  });

  it("warns and does not store when the repo changes during the check", async () => {
    const adapter = fake([ok]);
    const run = adapter.run;
    adapter.run = async (req) => { writeFileSync(join(repo, "other.txt"), "new"); return run(req); };
    const result = await runDoneCheck(input, options([adapter]));
    expect(result.warnings.join(" ")).toContain("changed while");
    rmSync(join(repo, "other.txt"));
    await runDoneCheck(input, options([adapter]));
    expect(adapter.requests).toHaveLength(2);
  });

  it("refuses the home folder before reading it", async () => {
    await expect(runDoneCheck(input, options([fake([ok])], { repo: homedir() }))).rejects.toThrow(/home folder/);
  });

  it("a run store that fails is a warning, never a changed verdict", async () => {
    const result = await runDoneCheck(input, options([fake([ok])], { post: async () => { throw new Error("offline"); } }));
    expect(result.verdict).toBe("verified");
    expect(result.warnings.join(" ")).toContain("offline");
  });
});

describe("cmdVerify", () => {
  const io = () => {
    let out = "";
    let err = "";
    return { io: { stdout: (t: string) => { out += t; }, stderr: (t: string) => { err += t; }, env: { PATH: process.env.PATH, HOME: base }, cwd: base }, out: () => out, err: () => err };
  };
  const handbackFile = (value: unknown): string => {
    writeFileSync(join(base, "hb.json"), typeof value === "string" ? value : JSON.stringify(value));
    return "hb.json";
  };

  it("exits 3 and says nothing was checked with --checker none", async () => {
    const t = io();
    const code = await cmdVerify(["--handback", handbackFile(input), "--repo", "repo", "--checker", "none"], t.io);
    expect(code).toBe(3);
    expect(t.out()).toContain("SKIPPED");
    expect(t.out()).toContain("value is 41");
    expect(t.out()).not.toContain("\u2014");
  });

  it("prints JSON with --json and exits 1 for unproven", async () => {
    const t = io();
    const code = await cmdVerify(["--handback", handbackFile({ claims: [] }), "--repo", "repo", "--json"], t.io);
    expect(code).toBe(1);
    expect(JSON.parse(t.out())).toMatchObject({ schema: "markscheme.verify/v1", verdict: "unproven" });
  });

  it("takes --fresh", async () => {
    const t = io();
    expect(await cmdVerify(["--handback", handbackFile(input), "--repo", "repo", "--checker", "none", "--fresh"], t.io)).toBe(3);
    const help = io();
    await cmdVerify(["--help"], help.io);
    expect(help.out()).toContain("--fresh");
  });

  it("does not start a checker from inside a checker", async () => {
    const t = io();
    t.io.env = { ...t.io.env, MARKSCHEME_CHECKING: "1" } as typeof t.io.env;
    expect(await cmdVerify(["--handback", handbackFile(input), "--repo", "repo"], t.io)).toBe(3);
    expect(t.out()).toContain("may not start another");
  });

  it("throws usage errors for bad input", async () => {
    const t = io();
    await expect(cmdVerify([], t.io)).rejects.toThrow(/--handback/);
    await expect(cmdVerify(["--handback", "missing.json"], t.io)).rejects.toThrow();
    await expect(cmdVerify(["--handback", handbackFile("{not json")], t.io)).rejects.toThrow(/JSON/);
    await expect(cmdVerify(["--handback", handbackFile(input), "--timeout", "soon"], t.io)).rejects.toThrow(/--timeout/);
    await expect(cmdVerify(["--handback", handbackFile(input), "--builder-lab", "acme"], t.io)).rejects.toThrow(/--builder-lab/);
  });
});
