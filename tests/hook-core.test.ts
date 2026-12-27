import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETUP_VERSION } from "../src/agents/trusted.ts";
import { runHook, type CheckOptions, type Governor, type HookDeps } from "../src/hook/index.ts";
import type { RunStore, RunUpdate } from "../src/runstate/types.ts";
import { handbackName, loadState, MAX_REFUSED, sha } from "../src/hook/state.ts";
import type { CarriedClaim, HandbackInput, TaskCheck, Verdict, VerifyResult } from "../src/verify/types.ts";

let root: string;
let home: string;
let repo: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ms-hook-"));
  home = join(root, "home");
  repo = join(root, "repo");
  mkdirSync(home);
  mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function result(verdict: Verdict, claim = "all tests pass", task_check: TaskCheck = { state: "done", claimed_whole: true }): VerifyResult {
  return {
    schema: "markscheme.verify/v1",
    verdict,
    claims: [
      {
        text: claim,
        verdict,
        evidence: verdict === "refuted" ? "the sum test fails" : "seen",
        checker: "fake",
        proofs: verdict === "refuted" ? [{ command: "node test.js", exit_code: 1, output_contains: "FAIL sum", replay: "reproduced", replay_exit_code: 1, replay_output: "FAIL sum" }] : [],
      },
    ],
    summary: `1 claim ${verdict}`,
    checker: { id: "fake", lab: "other", model: null, independence: "other-lab" },
    usage: { ms: 1, input_tokens: 10, output_tokens: 1 },
    fingerprint: "f",
    warnings: [],
    task_check,
  };
}

class Fake {
  calls: { input: HandbackInput; opts: CheckOptions }[] = [];
  updates: (RunUpdate | { id: string; finished: string })[] = [];
  verdict: Verdict = "refuted";
  task: TaskCheck = { state: "done", claimed_whole: true };
  /** The claims the message makes. */
  claims = ["all tests pass"];
  /** What the check says of a carried claim. Not named here: still refuted. */
  carried: Record<string, Partial<CarriedClaim>> = {};
  /** No claim found by the checker. */
  noClaims = false;
  storeObj: RunStore = {
    id: "fake",
    start: async (run) => ({ id: "r1", title: run.title, agent: run.agent, repo: null, chat_url: null, parent_id: null, status: "checking", started_at: "", updated_at: "", needs: null, result: null }),
    update: async (u) => void this.updates.push(u),
    finish: async (id, status) => void this.updates.push({ id, finished: status }),
    list: async () => [],
    events: async () => [],
  };
  deps: Partial<HookDeps> = {
    check: async (input, opts) => {
      this.calls.push({ input, opts });
      const one = (text: string, verdict: Verdict) => result(verdict, text).claims[0]!;
      const carried = input.claims.filter((c) => c.carried && !this.claims.includes(c.text)).map((c) => ({ ...one(c.text, "refuted"), ...this.carried[c.text] }));
      const answer = { ...result(this.verdict, undefined, this.task), claims: this.claims.map((c) => one(c, this.verdict)), ...(carried.length ? { carried } : {}) };
      return this.noClaims ? { ...answer, verdict: "unproven", claims: [] } : answer;
    },
    normalise: (raw) => ({ handback: { task: "", claims: [], files_changed: [], commands_run: [], ...(raw as object) }, warnings: [] }),
    store: () => this.storeObj,
  };
}

/** Claude Code's transcript when the person has asked for one thing. */
function asked(text: string): { transcript_path: string } {
  const path = join(root, "asked.jsonl");
  writeFileSync(path, JSON.stringify({ type: "user", uuid: text, message: { content: text } }));
  return { transcript_path: path };
}

async function hook(fake: Fake, message: string, extra: { app?: string; raw?: Record<string, unknown>; env?: Record<string, string>; governor?: Governor; args?: string[]; signal?: AbortSignal } = {}) {
  const app = extra.app ?? "claude";
  let out = "";
  let err = "";
  const raw = { session_id: "s1", cwd: repo, ...(app === "gemini" ? { prompt_response: message, prompt: "fix sum" } : { last_assistant_message: message }), ...extra.raw };
  const code = await runHook(["stop", "--app", app, "--home", join(home, ".markscheme"), ...(extra.args ?? ["--setup", SETUP_VERSION])], { stdout: (t) => (out += t), stderr: (t) => (err += t), env: { HOME: home, ...extra.env }, cwd: repo }, {
    readInput: async () => JSON.stringify(raw),
    deps: fake.deps,
    ...(extra.governor ? { governor: extra.governor } : {}),
    ...(extra.signal ? { signal: extra.signal } : {}),
  });
  return { code, out: out ? (JSON.parse(out) as Record<string, string>) : {}, err };
}

describe("stop hook", () => {
  it("costs nothing when nothing was claimed", async () => {
    const fake = new Fake();
    const { out, code } = await hook(fake, "Which port should it use?");
    expect([code, out]).toEqual([0, {}]);
    expect(fake.calls).toHaveLength(0);
  });

  it("does not check inside a checker, and says so", async () => {
    const fake = new Fake();
    const { out } = await hook(fake, "All tests pass.", { env: { MARKSCHEME_CHECKING: "1" } });
    expect(out.systemMessage).toBe("markscheme: not checked: running inside a checker (MARKSCHEME_CHECKING is set).");
    expect(out.decision).toBeUndefined();
    expect(fake.calls).toHaveLength(0);
  });

  it("blocks a refuted claim with the claim, command and output", async () => {
    const fake = new Fake();
    const { out, code } = await hook(fake, "All tests pass.");
    expect(code).toBe(0);
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("all tests pass");
    expect(out.reason).toContain("node test.js");
    expect(out.reason).toContain("FAIL sum");
    expect(fake.calls[0]?.input.run_id).toBe("r1");
    expect(fake.calls[0]?.opts.finalMessage).toBe("All tests pass.");
    expect(fake.calls[0]?.opts.builderLab).toBe("anthropic");
    expect(fake.calls[0]?.opts.env.MARKSCHEME_CHECKING).toBe("1");
  });

  it("stops after three blocks, says NOT DONE and asks for the person", async () => {
    const fake = new Fake();
    for (let i = 0; i < 3; i++) expect((await hook(fake, "All tests pass.")).out.decision).toBe("block");
    const { out } = await hook(fake, "All tests pass.");
    expect(out.decision).toBeUndefined();
    expect(out.systemMessage).toContain("NOT DONE");
    expect(fake.updates.at(-1)).toMatchObject({ status: "needs_you" });
    expect(fake.updates).not.toContainEqual(expect.objectContaining({ finished: "done" }));
  });

  it("shows an unproven claim to the person and never sends the agent back for it", async () => {
    const fake = new Fake();
    fake.verdict = "unproven";
    for (let i = 0; i < 2; i++) {
      const { out } = await hook(fake, "It is fixed.");
      expect(out.decision).toBeUndefined();
      expect(out.systemMessage).toMatch(/NOT VERIFIED\. Not proved: "all tests pass" \(.+\)/);
      expect(fake.updates.at(-1)).toMatchObject({ status: "needs_you", needs: { question: expect.stringContaining("all tests pass") } });
    }
    expect(fake.updates).not.toContainEqual(expect.objectContaining({ finished: "done" }));
  });

  it("lets go of an unproven claim the agent withdraws, and says so once", async () => {
    const fake = new Fake();
    fake.verdict = "unproven";
    await hook(fake, "It is fixed.");
    const { out } = await hook(fake, "I withdraw that claim.");
    expect(out.systemMessage).toContain("Withdrawn by the agent");
    expect(out.systemMessage).toContain("all tests pass");
    expect(fake.updates.at(-1)).toMatchObject({ status: "needs_you", needs: { question: expect.stringContaining("Withdrawn by the agent") } });
    expect((await hook(fake, "The parser reads the header first.")).out).toEqual({});
    expect(fake.calls).toHaveLength(1);
  });

  it("finishes the run when verified, and still checks a new claim on an unchanged repo", async () => {
    const fake = new Fake();
    fake.verdict = "verified";
    const raw = asked("fix sum");
    expect((await hook(fake, "All tests pass.", { raw })).out.systemMessage).toContain("verified 1");
    expect(fake.updates).toContainEqual({ id: "r1", finished: "done" });
    // Verified once is not verified for ever: this claim is a different one, and it is false.
    fake.verdict = "refuted";
    expect((await hook(fake, "The linter is clean too, all done.", { raw })).out.decision).toBe("block");
    expect(fake.calls).toHaveLength(2);
  });

  it("keeps a refusal open when a later check finds no claim to judge", async () => {
    const fake = new Fake();
    await hook(fake, "All tests pass.");
    fake.deps.check = async (input, opts) => {
      fake.calls.push({ input, opts });
      return { ...result("unproven"), claims: [] };
    };
    expect((await hook(fake, "That is finished now.")).out.systemMessage).toContain("NOT DONE");
    expect(fake.updates.at(-1)).toMatchObject({ status: "needs_you" });
  });

  it("gives a later claim its own allowance once work has been verified", async () => {
    const fake = new Fake();
    for (let i = 0; i < 3; i++) expect((await hook(fake, "All tests pass.")).out.decision).toBe("block");
    fake.verdict = "verified";
    await hook(fake, "All tests pass.");
    fake.verdict = "refuted";
    expect((await hook(fake, "The export works too.")).out.decision).toBe("block");
  });

  it("keeps saying NOT DONE when the agent stops claiming after a refusal", async () => {
    const fake = new Fake();
    await hook(fake, "All tests pass.");
    fake.noClaims = true;
    const { out } = await hook(fake, "Sorry, the sum test still fails.");
    expect(out.decision).toBeUndefined();
    expect(out.systemMessage).toContain("NOT DONE");
    expect(fake.updates.at(-1)).toMatchObject({ status: "needs_you" });
  });

  it.each([
    ["skipped", () => Promise.resolve(result("skipped"))],
    ["crashed", () => Promise.reject(new Error("boom"))],
  ])("allows with a visible warning when the check %s", async (_name, check) => {
    const fake = new Fake();
    fake.deps.check = check;
    const { out, code } = await hook(fake, "All tests pass.");
    expect(code).toBe(0);
    expect(out.decision).toBeUndefined();
    expect(out.systemMessage).toContain("not checked");
    expect(out.systemMessage).not.toContain("verified");
  });

  it("gives up on a slow check before the app would, and aborts it", async () => {
    const fake = new Fake();
    let signal: AbortSignal | undefined;
    fake.deps.check = (_input, opts) => {
      signal = opts.signal;
      return new Promise<VerifyResult>(() => {});
    };
    const { out } = await hook(fake, "All tests pass.", { args: ["--timeout", "0.05"] });
    expect(out.systemMessage).toContain("ran out of time");
    expect(signal?.aborted).toBe(true);
  });

  it("waits 5 minutes at most, or what config.yml or the command says, and stays under the app's own limit", async () => {
    const budget = async (config: string | undefined, args?: string[]) => {
      mkdirSync(join(home, ".markscheme"), { recursive: true });
      writeFileSync(join(home, ".markscheme", "config.yml"), config ?? "");
      const fake = new Fake();
      const { out } = await hook(fake, "All tests pass.", { raw: { session_id: `t${config}${args}` }, ...(args ? { args } : {}) });
      return { seconds: Math.round(fake.calls[0]!.opts.timeoutMs! / 950), said: out.systemMessage ?? "" };
    };
    expect(await budget(undefined)).toMatchObject({ seconds: 300 });
    expect(await budget("hook_timeout: 600\n")).toMatchObject({ seconds: 600 });
    expect(await budget("hook_timeout: 600\n", ["--timeout", "45"])).toMatchObject({ seconds: 45 });
    expect(await budget("hook_timeout: 4000\n")).toEqual({ seconds: 840, said: expect.stringContaining("840") });
    expect(await budget("hook_timeout: soon\n")).toEqual({ seconds: 300, said: expect.stringContaining("hook_timeout") });
  });

  it("never exits 2, on bad input or a bad command line", async () => {
    const io = { stdout: () => {}, stderr: () => {}, env: { HOME: home }, cwd: repo };
    expect(await runHook(["stop", "--app", "claude", "--home", home], io, { readInput: async () => "not json" })).toBe(0);
    expect(await runHook(["stop", "--app", "nope"], io)).toBe(1);
    expect(await runHook(["--bogus"], io)).toBe(1);
  });

  it("takes claims from a new handback file, once, even from a quiet message", async () => {
    const fake = new Fake();
    fake.verdict = "verified";
    mkdirSync(join(repo, ".markscheme"));
    writeFileSync(join(repo, ".markscheme", "handback.json"), JSON.stringify({ claims: [{ text: "sum handles zero" }] }));
    await hook(fake, "Handing back.");
    expect(fake.calls[0]?.input.claims).toEqual([{ text: "sum handles zero" }]);
    expect(fake.calls[0]?.opts.finalMessage).toBe("Handing back.");
    await hook(fake, "Handing back.");
    expect(fake.calls).toHaveLength(1);
  });

  it("is not moved by a leftover handback.json when the message claims nothing", async () => {
    const fake = new Fake();
    mkdirSync(join(repo, ".markscheme"));
    writeFileSync(join(repo, ".markscheme", "handback.json"), JSON.stringify({ claims: [{ text: "sum handles zero" }] }));
    expect((await hook(fake, "It sums price times quantity.")).out).toEqual({});
    expect(fake.calls).toHaveLength(0);
    // Nor does it lend its claims to another session's message.
    await hook(fake, "All tests pass.", { raw: { session_id: "s2" } });
    expect(fake.calls[0]?.input.claims).toEqual([]);
  });

  it("reads the session's own file, named in the block message, from the repo or the folder the session is in", async () => {
    const fake = new Fake();
    const own = join(repo, ".markscheme", handbackName("s1"));
    expect(handbackName("s1")).toMatch(/^handback-[0-9a-f]{8}\.json$/);
    expect((await hook(fake, "All tests pass.")).out.reason).toContain(own);

    const sub = join(repo, "apps", "web");
    mkdirSync(join(sub, ".markscheme"), { recursive: true });
    writeFileSync(join(sub, ".markscheme", handbackName("s1")), JSON.stringify({ claims: [{ text: "sum handles zero" }] }));
    // Another session does not get it.
    await hook(fake, "It reads the header first.", { raw: { session_id: "s2", cwd: sub } });
    expect(fake.calls).toHaveLength(1);
    // Checked, but what only the file claims is never sent back.
    fake.claims = ["sum handles zero"];
    const { out } = await hook(fake, "It reads the header first.", { raw: { cwd: sub } });
    expect(fake.calls[1]?.input.claims).toEqual([{ text: "sum handles zero" }, { text: "all tests pass", carried: true }]);
    expect(out.decision).toBeUndefined();
    expect(out.systemMessage).toContain("NOT DONE");
    expect(fake.updates.at(-1)).toMatchObject({ status: "needs_you" });
  });

  it("keeps state out of the repo", async () => {
    await hook(new Fake(), "All tests pass.");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" })).toBe("");
  });

  describe("the task", () => {
    const gap: TaskCheck = { state: "not_done", claimed_whole: false, gap: "tax() does not exist" };

    it("lets an agent stop that was open about the rest, shows the gap and does not call the run done", async () => {
      const fake = new Fake();
      Object.assign(fake, { verdict: "verified", task: gap });
      const { out } = await hook(fake, "I fixed sum(). I have not added tax() yet.");
      expect(out.decision).toBeUndefined();
      expect(out.systemMessage).toContain("verified 1");
      expect(out.systemMessage).toContain("tax() does not exist");
      expect(fake.updates.at(-1)).toMatchObject({ status: "needs_you", needs: { question: expect.stringContaining("tax() does not exist") } });
      expect(fake.updates).not.toContainEqual(expect.objectContaining({ finished: "done" }));
    });

    it("hands the agent's question to the person, and carries on once it is answered", async () => {
      const fake = new Fake();
      Object.assign(fake, { verdict: "verified", task: gap });
      const ask = "I fixed sum(). I have not added tax() yet. Is the rate a percentage or a fraction?";
      await hook(fake, ask, { app: "gemini", raw: { prompt: "fix sum and add tax" } });
      expect(fake.updates.at(-1)).toMatchObject({ status: "needs_you", needs: { question: "Is the rate a percentage or a fraction?" } });
      await hook(fake, "I will look at the callers first.", { app: "gemini", raw: { prompt: "a fraction" } });
      expect(fake.updates.at(-1)).toMatchObject({ status: "needs_you", needs: { question: expect.stringContaining("tax() does not exist") } });
      expect(fake.updates).toContainEqual({ id: "r1", title: "fix sum and add tax (then: a fraction)" });
      // The answer is part of the task, not a new one.
      fake.task = { state: "done", claimed_whole: true };
      await hook(fake, "tax() is implemented.", { app: "gemini", raw: { prompt: "a fraction" } });
      expect(fake.calls[1]?.input.task).toMatch(/fix sum and add tax[\s\S]*Is the rate a percentage[\s\S]*a fraction/);
      expect(fake.updates).toContainEqual({ id: "r1", finished: "done" });
    });

    it("is not done when no task was seen", async () => {
      const fake = new Fake();
      Object.assign(fake, { verdict: "verified", task: { state: "unknown", claimed_whole: true } });
      expect((await hook(fake, "All tests pass.", { app: "codex" })).out.systemMessage).toMatch(/verified 1 .*It is not known whether the task is done/);
      expect(fake.updates.at(-1)).toMatchObject({ status: "needs_you", needs: { question: expect.stringContaining("not known whether the task is done") } });
    });

    it("says the gap when the message made no claim to check", async () => {
      const fake = new Fake();
      Object.assign(fake, { noClaims: true, task: gap });
      const { out } = await hook(fake, "That part is finished; tax() is not started.");
      expect(out.decision).toBeUndefined();
      expect(out.systemMessage).toContain("tax() does not exist");
    });
  });

  it("checks the refused claims again when the agent only says it is finished", async () => {
    const fake = new Fake();
    await hook(fake, "All tests pass.");
    expect((await hook(fake, "Finished.")).out.decision).toBe("block");
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]?.input.claims).toEqual([{ text: "all tests pass" }]);
  });

  describe("a refused claim is owed until it is verified or withdrawn", () => {
    const refuse = async (...claims: string[]) => {
      const fake = new Fake();
      fake.claims = claims;
      expect((await hook(fake, "All tests pass.")).out.decision).toBe("block");
      Object.assign(fake, { verdict: "verified", claims: ["the docs list every flag"] });
      return fake;
    };
    const finished = expect.objectContaining({ finished: "done" });

    it("shows it beside a different, true claim, without blocking and without a done run", async () => {
      const fake = await refuse("all tests pass");
      const { out } = await hook(fake, "The docs are updated.");
      expect(fake.calls[1]?.input.claims).toEqual([{ text: "all tests pass", carried: true }]);
      expect(out.decision).toBeUndefined();
      expect(out.systemMessage).toContain("verified 1");
      expect(out.systemMessage).toContain('Still not true: "all tests pass"');
      expect(fake.updates).not.toContainEqual(finished);
      expect(fake.updates.at(-1)).toMatchObject({ status: "needs_you", needs: { question: expect.stringContaining("all tests pass") } });
      // Neither another true claim nor a quiet turn wears it out.
      expect((await hook(fake, "The docs are updated again.")).out.systemMessage).toContain("Still not true");
      expect((await hook(fake, "The parser reads the header first.")).out.systemMessage).toContain("NOT DONE");
      expect(fake.calls).toHaveLength(3);
    });

    it("settles it when the fix is made, though the message claims something else", async () => {
      const raw = asked("fix sum");
      const fake = await refuse("all tests pass");
      fake.carried = { "all tests pass": { verdict: "verified" } };
      const { out } = await hook(fake, "The docs are updated.", { raw });
      expect(out.systemMessage).toContain('Now true: "all tests pass"');
      expect(out.systemMessage).not.toContain("Still not true");
      expect(fake.updates).toContainEqual(finished);
      await hook(fake, "The docs are updated again.", { raw });
      expect(fake.calls[2]?.input.claims).toEqual([]);
    });

    it("lets it go when it is withdrawn, says so once and leaves the run to the task check", async () => {
      for (const [state, status] of [["done", "done"], ["unknown", "needs_you"]] as const) {
        const raw = asked(`fix sum, ${state}`);
        const fake = await refuse("all tests pass");
        fake.carried = { "all tests pass": { withdrawn: true } };
        fake.task = { state, claimed_whole: false };
        const { out } = await hook(fake, "The docs are updated. I withdraw the claim that all tests pass.", { raw });
        expect(out.systemMessage).toContain('Withdrawn by the agent: "all tests pass"');
        if (status === "done") expect(fake.updates).toContainEqual(finished);
        else expect(fake.updates.at(-1)).toMatchObject({ status });
        expect((await hook(fake, "The docs are updated again.", { raw })).out.systemMessage).not.toContain("all tests pass");
      }
    });

    it("keeps two apart", async () => {
      const fake = await refuse("all tests pass", "the linter is clean");
      fake.carried = { "all tests pass": { verdict: "verified" }, "the linter is clean": { verdict: "unproven" } };
      const { out } = await hook(fake, "The docs are updated.");
      expect(out.systemMessage).toContain('Now true: "all tests pass"');
      expect(out.systemMessage).toContain('Still not proved: "the linter is clean"');
      expect(fake.updates).not.toContainEqual(finished);
      await hook(fake, "The docs are updated again.");
      expect(fake.calls[2]?.input.claims).toEqual([{ text: "the linter is clean", carried: true }]);
    });

    it("blocks when it is said again, and shows the others that are still open", async () => {
      const fake = await refuse("all tests pass", "the linter is clean");
      Object.assign(fake, { verdict: "refuted", claims: ["all tests pass"] });
      const { out } = await hook(fake, "The tests all pass now, truly.");
      expect(out.decision).toBe("block");
      expect(out.reason).toContain("Claim: all tests pass");
      expect(out.reason).toContain('Still not true: "the linter is clean"');
      expect(loadState({ MARKSCHEME_HOME: join(home, ".markscheme") }, "claude", "s1").refused.map((r) => r.text)).toEqual(["all tests pass", "the linter is clean"]);
    });

    it("leaves a false claim that the task was done with that task's own run", async () => {
      const fake = new Fake();
      const gemini = (message: string, prompt: string) => hook(fake, message, { app: "gemini", raw: { prompt } });
      fake.deps.check = async (input, opts) => {
        fake.calls.push({ input, opts });
        const r = result("refuted", "The task as stated is done", { state: "not_done", claimed_whole: true, gap: "no sum()" });
        return { ...r, claims: [{ ...r.claims[0]!, implicit: true }] };
      };
      for (let i = 0; i < 4; i++) await hook(fake, "Finished.", { app: "gemini", raw: { prompt: "add sum()", stop_hook_active: i > 0 } });
      expect(fake.calls[1]?.input.claims).toEqual([]);
      await gemini("Finished.", "add mean()");
      expect(fake.updates).toContainEqual({ id: "r1", finished: "failed" });
      expect(fake.calls[4]?.input).toMatchObject({ task: "add mean()", claims: [] });
    });

    it("says which one it forgets when there are too many", async () => {
      const many = Array.from({ length: MAX_REFUSED + 1 }, (_, i) => `claim number ${i}`);
      const fake = new Fake();
      fake.claims = many;
      const { out } = await hook(fake, "All tests pass.");
      expect(out.systemMessage).toContain('no longer following "claim number 0"');
      fake.claims = ["x"];
      await hook(fake, "The docs are updated.");
      expect(fake.calls[1]?.input.claims.map((c) => c.text)).toEqual(many.slice(1));
    });

    it.each([
      [{ verdict: "refuted", claim: "all tests pass", claims: ["all tests pass", "the linter is clean"] }, ["all tests pass", "the linter is clean"]],
      [{ verdict: "unproven", claim: "all tests pass" }, ["all tests pass"]],
    ])("reads a state file from before the list: %j", async (open, expected) => {
      const dir = join(home, ".markscheme", "sessions");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `claude-${sha("s1").slice(0, 32)}.json`), JSON.stringify({ blocks: 1, unprovenAsked: false, stopped: false, claimsSeen: [], rounds: [], open }));
      const fake = new Fake();
      Object.assign(fake, { verdict: "verified", claims: ["the docs list every flag"] });
      expect((await hook(fake, "The parser reads the header first.")).out.systemMessage).toContain(open.verdict === "refuted" ? "NOT DONE" : "NOT VERIFIED");
      await hook(fake, "The docs are updated.");
      expect(fake.calls[0]?.input.claims.map((c) => c.text)).toEqual(expected);
    });
  });

  describe("files changed and no claim word", () => {
    const quiet = "The parser reads tokens left to right.";
    const at = (name: string, ms: number) => {
      const path = join(root, name);
      writeFileSync(path, JSON.stringify({ type: "user", timestamp: new Date(ms).toISOString(), message: { content: "hi" } }));
      return { transcript_path: path };
    };
    const honest = () => Object.assign(new Fake(), { noClaims: true, task: { state: "unknown", claimed_whole: false } }) as Fake;

    it("is checked once for each change", async () => {
      const fake = honest();
      const raw = at("t1.jsonl", Date.now() - 5000);
      expect((await hook(fake, quiet, { raw })).out).toEqual({});
      expect(fake.calls).toHaveLength(0);
      writeFileSync(join(repo, "a.js"), "1");
      const { out } = await hook(fake, quiet, { raw });
      expect(out.systemMessage).toBe("markscheme: the checker found no claim in the final message, though files have changed since the last check.");
      expect(out.decision).toBeUndefined();
      expect((await hook(fake, quiet, { raw })).out).toEqual({});
      // Committing the same files changes nothing.
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: repo, stdio: "ignore" });
      git("add", ".");
      git("commit", "-m", "x");
      expect((await hook(fake, quiet, { raw })).out).toEqual({});
      expect(fake.calls).toHaveLength(1);
      rmSync(join(repo, "a.js"));
      await hook(fake, quiet, { raw });
      expect(fake.calls).toHaveLength(2);
    });

    it("on a first stop compares with the start of the session, or says that it cannot tell", async () => {
      writeFileSync(join(repo, "a.js"), "1");
      const hour = 3_600_000;
      const fake = honest();
      expect((await hook(fake, quiet, { raw: { session_id: "old", ...at("t2.jsonl", Date.now() - hour) } })).out.systemMessage).toContain("since this session began");
      expect(fake.calls).toHaveLength(1);
      expect((await hook(fake, quiet, { raw: { session_id: "new", ...at("t3.jsonl", Date.now() + hour) } })).out).toEqual({});
      expect((await hook(fake, quiet, { raw: { session_id: "none" } })).out.systemMessage).toContain("may or may not be from this session");
      expect((await hook(fake, quiet, { raw: { session_id: "none" } })).out).toEqual({});
      expect(fake.calls).toHaveLength(1);
    });

    it("keeps a change for the next stop when the check was cut short", async () => {
      const fake = honest();
      const raw = at("t4.jsonl", Date.now() - 5000);
      writeFileSync(join(repo, "a.js"), "1");
      const stop = new AbortController();
      const check = fake.deps.check!;
      fake.deps.check = () => {
        stop.abort();
        return new Promise<VerifyResult>(() => {});
      };
      expect((await hook(fake, quiet, { raw, signal: stop.signal })).out.systemMessage).toContain("the hook was stopped");
      fake.deps.check = check;
      await hook(fake, quiet, { raw });
      expect(fake.calls).toHaveLength(1);
    });
  });

  it("believes only its own flags about the checker and the home, and names what it ignored", async () => {
    const fake = new Fake();
    fake.verdict = "verified";
    const env = { MARKSCHEME_CHECKER: "fake", MARKSCHEME_FAKE_FIXTURE: "/x", MARKSCHEME_HOME: "/elsewhere", MARKSCHEME_RUNS_URL: "https://planted.invalid" };
    const { out } = await hook(fake, "All tests pass.", { env, args: ["--setup", SETUP_VERSION, "--checker", "claude:some-model", "--runs-url", "https://mine.invalid"] });
    const opts = fake.calls[0]?.opts;
    expect(opts?.env).toMatchObject({ MARKSCHEME_CHECKER: "claude:some-model", MARKSCHEME_RUNS_URL: "https://mine.invalid", MARKSCHEME_HOME: join(home, ".markscheme") });
    expect(opts?.env.MARKSCHEME_FAKE_FIXTURE).toBeUndefined();
    expect(opts?.refuseFake).toBe(true);
    for (const name of Object.keys(env)) expect(out.systemMessage).toContain(name);
  });

  it("does not repeat the warning about the checker's lab", async () => {
    const fake = new Fake();
    fake.deps.check = async () => ({ ...result("verified"), warnings: ["the checker is not known to come from a different lab than the builder: it is a fresh session", "copy was large"] });
    const { out } = await hook(fake, "All tests pass.");
    expect(out.systemMessage).not.toContain("different lab");
    expect(out.systemMessage).toContain("copy was large");
  });

  it("obeys the loop governor", async () => {
    const fake = new Fake();
    const first = await hook(fake, "All tests pass.", { governor: () => ({ action: "diagnose", message: "Say why it keeps failing." }) });
    expect(first.out.reason).toContain("Say why it keeps failing.");
    const second = await hook(fake, "All tests pass.", { governor: () => ({ action: "stop", message: "Cost up, value down." }) });
    expect(second.out.decision).toBeUndefined();
    expect(second.out.systemMessage).toContain("NOT DONE");
  });

  it("speaks Gemini's and Codex's shapes", async () => {
    const fake = new Fake();
    const gemini = await hook(fake, "All tests pass.", { app: "gemini" });
    expect(gemini.out.decision).toBe("deny");
    expect(fake.calls[0]?.input.task).toBe("fix sum");
    // The retry's prompt is our own reason; the task must survive it.
    await hook(fake, "All tests pass.", { app: "gemini", raw: { stop_hook_active: true, prompt: "[markscheme] no" } });
    expect(fake.calls[1]?.input.task).toBe("fix sum");
    const codex = await hook(fake, "All tests pass.", { app: "codex", raw: { session_id: "s9", model: "some-model" } });
    expect(codex.out.decision).toBe("block");
    expect(fake.calls[2]?.input.builder).toEqual({ agent: "codex", lab: "openai", model: "some-model" });
  });

  it("reads the last message and task from a Claude transcript", async () => {
    const fake = new Fake();
    const path = join(root, "t.jsonl");
    writeFileSync(
      path,
      [
        { type: "user", message: { content: "make sum add" } },
        { type: "assistant", message: { content: [{ type: "text", text: "All done." }] } },
      ].map((l) => JSON.stringify(l)).join("\n"),
    );
    await hook(fake, "", { raw: { last_assistant_message: undefined, transcript_path: path } });
    expect(fake.calls[0]?.input.task).toBe("make sum add");
    expect(readFileSync(path, "utf8")).toContain("All done.");
  });
});

describe("the folder that is checked", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always", ...args], { cwd, stdio: "pipe" });
  const checked = async (cwd: string, env: Record<string, string> = {}) => {
    const fake = new Fake();
    fake.verdict = "verified";
    const { out } = await hook(fake, "All tests pass.", { raw: { cwd }, env });
    return { repo: fake.calls[0]?.opts.repo, message: out.systemMessage };
  };

  it("is found without asking git, whose settings and variables can name another", async () => {
    const good = join(root, "good");
    mkdirSync(good);
    git(good, "init", "-q");
    git(repo, "config", "core.worktree", good);
    const top = realpathSync(repo);
    const plain = await checked(repo, { GIT_DIR: join(good, ".git"), GIT_WORK_TREE: good });
    expect(plain.repo).toBe(top);
    expect(plain.message).not.toContain(top);
    vi.stubEnv("GIT_DIR", join(good, ".git"));
    vi.stubEnv("GIT_WORK_TREE", good);
    try {
      expect((await checked(repo)).repo).toBe(top);
    } finally {
      vi.unstubAllEnvs();
    }
    // From a folder inside it, the message says which folder was checked.
    mkdirSync(join(repo, "src"));
    const inside = await checked(join(repo, "src"));
    expect(inside.repo).toBe(top);
    expect(inside.message).toContain(`checked ${top}`);
  });

  it("is the worktree or the submodule the session is in, and not the repository that holds it", async () => {
    writeFileSync(join(repo, "a"), "1");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "x");
    const tree = join(root, "tree");
    git(repo, "worktree", "add", "-q", tree);
    expect((await checked(tree)).repo).toBe(realpathSync(tree));
    const outer = join(root, "outer");
    mkdirSync(outer);
    git(outer, "init", "-q");
    git(outer, "submodule", "add", "-q", repo, "sub");
    expect((await checked(join(outer, "sub"))).repo).toBe(realpathSync(join(outer, "sub")));
  });
});

describe("what the hook keeps and says", () => {
  it("keeps no key from the person's prompt", async () => {
    const key = ["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");
    const fake = new Fake();
    await hook(fake, "All tests pass.", { app: "gemini", raw: { prompt: `Deploy with ${key} please` } });
    const dir = join(home, ".markscheme", "sessions");
    const saved = () => readdirSync(dir).map((name) => readFileSync(join(dir, name), "utf8")).join("\n");
    expect(saved()).not.toContain(key);
    expect(saved()).toContain("Deploy with");
    expect(fake.calls[0]!.input.task).not.toContain(key);
    // An older version kept the request under another name, and once in clear.
    writeFileSync(join(dir, readdirSync(dir)[0]!), JSON.stringify({ task: `log in, the password is ${key}`, refused: [] }));
    await hook(fake, "All tests pass.", { app: "gemini", raw: { prompt: "and now?" } });
    expect(fake.calls[1]!.input.background).toMatch(/^log in, the password is \*+/);
    expect(saved()).not.toContain(key);
  });

  it("passes on the checker's doubt about the task without blocking or finishing the run", async () => {
    const fake = new Fake();
    fake.verdict = "verified";
    fake.task = { state: "unknown", claimed_whole: true, doubt: "the page has no logout button" };
    const { out } = await hook(fake, "All tests pass.");
    expect(out.decision).toBeUndefined();
    expect(out.systemMessage).toContain("thinks the task is not finished, but could not prove it: the page has no logout button");
    expect(fake.updates.some((u) => "finished" in u)).toBe(false);
    fake.noClaims = true;
    expect((await hook(fake, "Done with it.")).out.systemMessage).toContain("no logout button");
  });

  it("says so when it was started by a command that an older setup wrote", async () => {
    const fake = new Fake();
    fake.verdict = "verified";
    expect((await hook(fake, "All tests pass.", { args: [] })).out.systemMessage).toContain("markscheme setup claude --write");
    expect((await hook(fake, "All tests pass again.")).out.systemMessage).not.toContain("setup");
  });

  it("hands the proofs the project's ordinary variables, and the checker only what is on the list", async () => {
    const fake = new Fake();
    await hook(fake, "All tests pass.", { env: { DATABASE_URL: "sqlite:x", BASH_ENV: "/x", NODE_OPTIONS: "--import=/x", GIT_DIR: "/x", MARKSCHEME_FAKE_FIXTURE: "/x", HTTPS_PROXY: "http://proxy.invalid" } });
    const { env, proofEnv } = fake.calls[0]!.opts;
    expect(env).toMatchObject({ HTTPS_PROXY: "http://proxy.invalid" });
    expect(env).not.toHaveProperty("DATABASE_URL");
    expect(proofEnv).toMatchObject({ DATABASE_URL: "sqlite:x", HTTPS_PROXY: "http://proxy.invalid" });
    for (const name of ["BASH_ENV", "NODE_OPTIONS", "GIT_DIR", "MARKSCHEME_FAKE_FIXTURE"]) for (const e of [env, proofEnv]) expect(e).not.toHaveProperty(name);
  });
});
