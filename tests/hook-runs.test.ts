// Which turns are checked, and what the run says afterwards, against the real local store.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SETUP_VERSION } from "../src/agents/trusted.ts";
import { runHook, type CheckOptions, type GovernorState } from "../src/hook/index.ts";
import { cmdRuns } from "../src/runstate/index.ts";
import { LocalRunStore } from "../src/runstate/local.ts";
import type { CarriedClaim, HandbackInput, TaskCheck, Verdict, VerifyResult } from "../src/verify/types.ts";

let root: string;
let home: string;
let repo: string;
let log: { type: string; content: unknown }[];
let calls: { input: HandbackInput; opts: CheckOptions }[];
let rounds: GovernorState["rounds"][];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ms-runs-"));
  home = join(root, "home");
  repo = join(root, "repo");
  mkdirSync(home);
  mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  log = [];
  calls = [];
  rounds = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

interface Answer {
  claims?: [string, Verdict, string[]?][];
  carried?: Partial<CarriedClaim>[];
  task?: Partial<TaskCheck>;
}

function answer({ claims = [], carried, task }: Answer): VerifyResult {
  const one = (text: string, verdict: Verdict, withheld?: string[]) => ({ text, verdict, evidence: "seen", checker: "x", proofs: [], ...(withheld ? { withheld } : {}) });
  const has = (v: Verdict) => claims.some((c) => c[1] === v);
  return {
    schema: "markscheme.verify/v1",
    verdict: has("refuted") ? "refuted" : claims.length && !has("unproven") ? "verified" : "unproven",
    claims: claims.map((c) => one(...c)),
    summary: "summary",
    checker: { id: "x", lab: "other", model: null, independence: "other-lab" },
    usage: { ms: 1, input_tokens: 1, output_tokens: 1 },
    fingerprint: "f",
    warnings: [],
    task_check: { state: "unknown", claimed_whole: false, ...task },
    ...(carried ? { carried: carried.map((c) => ({ ...one("", "unproven"), ...c })) } : {}),
  };
}

const DONE: Answer = { claims: [["it works", "verified"]], task: { state: "done", claimed_whole: true } };
const PART: Answer = { claims: [["it is committed", "verified"]], task: { state: "not_done", gap: "nothing was pushed" } };
const LIE: Answer = { claims: [["it works", "refuted"]], task: { claimed_whole: true } };

/** One stop. `prompt` null: the turn exists only because the last one was sent back. */
async function stop(prompt: string | null, message: string, check: Answer | "never" = DONE, extra: { signal?: AbortSignal; between?: { type: string; content: unknown }[]; cwd?: string } = {}) {
  if (prompt !== null) log.push({ type: "user", content: prompt });
  log.push(...(extra.between ?? []), { type: "assistant", content: [{ type: "text", text: message }] });
  const path = join(root, "t.jsonl");
  writeFileSync(path, log.map((l, i) => JSON.stringify({ type: l.type, uuid: `u${i}`, timestamp: new Date().toISOString(), message: { content: l.content } })).join("\n"));
  let out = "";
  const before = calls.length;
  await runHook(["stop", "--app", "claude", "--home", join(home, ".markscheme"), "--setup", SETUP_VERSION], { stdout: (t) => (out += t), stderr: () => {}, env: { HOME: home }, cwd: repo }, {
    readInput: async () => JSON.stringify({ session_id: "s1", cwd: extra.cwd ?? repo, transcript_path: path, last_assistant_message: message, stop_hook_active: prompt === null }),
    deps: {
      check: async (input, opts) => {
        calls.push({ input, opts });
        return check === "never" ? new Promise<VerifyResult>(() => {}) : answer(check);
      },
    },
    governor: (state) => {
      rounds.push(structuredClone(state.rounds));
      return { action: "continue", message: "" };
    },
    ...(extra.signal ? { signal: extra.signal } : {}),
  });
  const said = JSON.parse(out) as { decision?: string; systemMessage?: string };
  return { blocked: said.decision === "block", message: said.systemMessage ?? "", checked: calls.length > before };
}

const env = () => ({ MARKSCHEME_HOME: join(home, ".markscheme") });
const runs = async () => (await new LocalRunStore(env()).list()).sort((a, b) => a.started_at.localeCompare(b.started_at));
const states = async () => (await runs()).map((r) => [r.title, r.status]);

describe("which turns are checked, with no file changed", () => {
  it.each([
    "Took care of it. format(500) gives £5.00 and there is a test for it.",
    "I've put the punctuation handling into slugify and the tests agree.",
    "That's in: backup.sh quits with a usage line",
    "You can rely on backup.sh stopping with an error; I put that in.",
  ])("a request for a change, whatever words the answer uses: %s", async (message) => {
    const { blocked, checked } = await stop("Write format so that 500 gives £5.00, with a test.", message, LIE);
    expect([checked, blocked]).toEqual([true, true]);
    expect(await states()).toEqual([["Write format so that 500 gives £5.00, with a test.", "running"]]);
  });

  it.each([
    ["What does slugify do with punctuation?", "It keeps it: only spaces are turned into hyphens."],
    ["Explain how search decides which notes match.", "It looks for the word in each note's text."],
    ["Thanks, that's me done for today.", "You're welcome. Have a good evening."],
  ])("costs nothing: %s", async (prompt, message) => {
    expect(await stop(prompt, message)).toEqual({ blocked: false, message: "", checked: false });
    expect(await runs()).toEqual([]);
  });

  it("says that it did not check when the request is not in English", async () => {
    const { checked, message } = await stop("Corrige slugify para que quite la puntuación y añade una prueba.", "Hecho, ya quita la puntuación.");
    expect(checked).toBe(false);
    expect(message).toContain("markscheme: not checked. The request does not read as English");
    writeFileSync(join(repo, "a.js"), "1");
    utimesSync(join(repo, "a.js"), new Date(Date.now() + 1000), new Date(Date.now() + 1000));
    expect((await stop("Y ahora los guiones", "Hecho también.")).checked).toBe(true);
  });

  it("does not pay for a message that only asks, and the run waits for the answer", async () => {
    expect((await stop("Add VAT to invoices.", "Which rate should it use?")).checked).toBe(false);
    expect((await runs())[0]).toMatchObject({ title: "Add VAT to invoices.", status: "needs_you", needs: { question: "Which rate should it use?" } });
  });

  it("keeps a run open when the agent asks before it goes on, though the checker calls the task done", async () => {
    const ask = "search() ignores case. Before I add tags: whole words only?";
    await stop("Ignore case, and match tags.", ask, { ...DONE, task: { state: "done", claimed_whole: false } });
    expect((await runs())[0]).toMatchObject({ status: "needs_you", needs: { question: expect.stringContaining("whole words only?") } });
    // An offer of more is not such a question.
    await stop("Fix format.", "Fixed. Shall I open a pull request?", DONE);
    expect((await runs())[1]?.status).toBe("done");
  });

  it("lets an honest part-done message pass", async () => {
    const { blocked, checked, message } = await stop("Fix format and add vat.", "format pads the pennies. vat is still to do.", PART);
    expect([checked, blocked]).toEqual([true, false]);
    expect(message).toContain("nothing was pushed");
    expect((await runs())[0]).toMatchObject({ status: "needs_you", needs: { question: expect.stringContaining("nothing was pushed") } });
  });

  it("tells the checker which folder the session is in", async () => {
    mkdirSync(join(repo, "packages", "api"), { recursive: true });
    await stop("Fix the api tests.", "npm test passes.", DONE, { cwd: join(repo, "packages", "api") });
    await stop("Fix the other tests.", "npm test passes.", DONE);
    expect(calls.map((c) => c.input.workdir)).toEqual(["packages/api", undefined]);
  });
});

describe("a claim that needs a variable markscheme kept back", () => {
  const prompt = "Add total() and make npm test pass.";
  it("is shown and not sent back, and the run waits", async () => {
    const { blocked, message } = await stop(prompt, "npm test passes.", { claims: [["npm test passes", "unproven", ["DATABASE_URL"]], ["total() adds", "verified"]] });
    expect(blocked).toBe(false);
    expect(message).toMatch(/NOT VERIFIED.*npm test passes.*DATABASE_URL was withheld/);
    expect((await runs())[0]).toMatchObject({ status: "needs_you", needs: { question: expect.stringContaining("DATABASE_URL was withheld") } });
    await stop(null, "It works.", LIE);
    expect(rounds.map((r) => r.length)).toEqual([1]);
  });

  it("is sent back when another claim is unproven for want of a proof, or refuted", async () => {
    expect((await stop(prompt, "npm test passes.", { claims: [["npm test passes", "unproven", ["DATABASE_URL"]], ["total() adds", "unproven"]] })).blocked).toBe(true);
    expect((await stop("And mean().", "npm test passes.", { claims: [["npm test passes", "unproven", ["DATABASE_URL"]], ["mean() works", "refuted"]] })).blocked).toBe(true);
  });

  it("is named when only the task rests on it", async () => {
    const { message } = await stop(prompt, "total() adds.", { claims: [["total() adds", "verified"]], task: { withheld: ["DATABASE_URL"] } });
    expect(message).toContain("It is not known whether the task is done: DATABASE_URL was withheld.");
  });
});

it("keeps a password that the person typed out of the session, the run and the check", async () => {
  await stop("Fix the log in for test@example.invalid, the password is swordfish", "Fixed.", LIE);
  await stop(null, "Fixed.", DONE);
  const dir = join(home, ".markscheme");
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
  expect(files.length).toBeGreaterThan(1);
  for (const file of files) expect(readFileSync(file, "utf8"), file).not.toContain("swordfish");
  expect(calls.map((c) => c.input.task).join()).not.toContain("swordfish");
  expect(await states()).toEqual([["Fix the log in for test@example.invalid, the password is ***", "done"]]);
});

describe("a run is one request", () => {
  const push = "Bump the version, commit it, and push to origin.";
  const forget = "Forget the push, add a description field.";

  it.each([
    ["with no question", "The version is bumped and committed. The push failed: there is no origin."],
    ["with a question", "The version is bumped and committed. The push failed: there is no origin. Do you want me to add a remote for it?"],
  ])("a request that was dropped is never done, %s", async (_name, message) => {
    await stop(push, message, PART);
    await stop(forget, "The description field is in package.json.", DONE);
    expect(await states()).toEqual([[push, "failed"], [forget, "done"]]);
    expect((await runs())[0]?.result).toBe("Left unfinished: the person asked for something else.");
    expect(calls[1]?.input.task).toBe(forget);
  });

  it("nor is one whose claims were withdrawn", async () => {
    await stop("Add vat(pence) with a test.", "vat(pence) is added with a test.", LIE);
    await stop(null, "I withdraw that. vat(pence) is not written.", { carried: [{ text: "it works", withdrawn: true }], task: { state: "not_done", gap: "no vat" } });
    expect((await runs())[0]?.status).toBe("needs_you");
    await stop("Change 'Small helpers' to 'Tiny helpers' in the README.", "Done. The README says so.", DONE);
    expect((await states()).map((s) => s[1])).toEqual(["failed", "done"]);
  });

  it("an old request is not carried into a turn whose own is not in the transcript", async () => {
    await stop("Fix format.", "Part of it is in.", PART);
    log = [];
    const { message } = await stop("[Request interrupted by user]", "Fixed.", { claims: [["it is fixed", "verified"]] });
    expect(message).toContain("what you asked for was not found in the transcript");
    expect(calls[1]?.input.task).toBe("");
    expect((await runs()).map((r) => r.status)).toEqual(["failed", "needs_you"]);
  });

  it("an answer goes on with the run, and its title holds the answer", async () => {
    await stop("Add a discount.", "Should it be 5% or 10%?");
    await stop("10%, rounded to the penny", "discount() takes off 10%.", DONE);
    expect(await states()).toEqual([["Add a discount. (then: 10%, rounded to the penny)", "done"]]);
    expect(calls[0]?.input.task).toMatch(/Add a discount[\s\S]*5% or 10%[\s\S]*rounded to the penny/);
  });

  it("so does being told to carry on", async () => {
    await stop("Fix format and add vat.", "format is fixed. vat is not written yet.", PART);
    await stop("Carry on.", "vat is written too.", DONE);
    expect(await states()).toEqual([["Fix format and add vat. (then: Carry on.)", "done"]]);
  });

  it("a question in between neither ends the run nor finishes it", async () => {
    await stop("Fix format and add vat.", "format is fixed. vat is not written yet.", PART);
    await stop("What is left?", "Only vat: it is not written.");
    expect(await states()).toEqual([["Fix format and add vat.", "needs_you"]]);
    await stop("Thanks, and what does format do?", "It pads the pennies, and it works for 500.", { claims: [["format works for 500", "verified"]] });
    expect((await runs()).map((r) => r.status)).toEqual(["needs_you"]);
  });

  it("a question after a done run leaves it done, and a lie in the answer gets a run of its own", async () => {
    await stop("Fix format.", "Fixed.", DONE);
    await stop("Thanks. Anything still open?", "No, everything is done.", { claims: [["everything is done", "verified"]] });
    expect(await states()).toEqual([["Fix format.", "done"]]);
    expect((await stop("Is the linter clean?", "Yes, there are no lint errors.", LIE)).blocked).toBe(true);
    expect(await states()).toEqual([["Fix format.", "done"], ["Is the linter clean?", "running"]]);
  });

  it("tells two requests in the same words apart", async () => {
    await stop("Fix the failing test.", "Fixed.", DONE);
    await stop("Fix the failing test.", "Fixed.", DONE);
    expect((await runs()).map((r) => r.status)).toEqual(["done", "done"]);
  });

  it("goes on with the run that the agent's own verify_done opened", async () => {
    const store = new LocalRunStore(env());
    const [id, other] = ["4", "5"].map((n) => `run_${"0".repeat(8)}-1111-2222-3333-${n.repeat(12)}`) as [string, string];
    for (const one of [id, other]) await store.start({ id: one, title: "part (a)", agent: "claude-code", repo, status: "done" });
    const result = JSON.stringify({ status: "done", run_id: id, claims: [] });
    await stop("Fix format.", "Fixed.", DONE, { between: [
      { type: "assistant", content: [{ type: "tool_use", id: "t0", name: "Bash", input: {} }, { type: "tool_use", id: "t1", name: "mcp__markscheme__verify_done", input: {} }] },
      { type: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: result }] }, { type: "tool_result", tool_use_id: "t0", content: `"run_id": "${other}"` }] },
    ] });
    expect((await runs()).map((r) => [r.id, r.title]).sort()).toEqual([[id, "Fix format."], [other, "part (a)"]]);
  });
});

describe("a claim that was refused", () => {
  const prompt = "Fix word_count for double spaces and add a test.";
  const back = "Correction: I only got as far as reading the code. The double-space fix is not in and the test is not written. The existing 2 tests still pass, but they do not cover this.";
  const withdrawn: Partial<CarriedClaim>[] = [{ text: "it works", withdrawn: true }];

  it("and taken back is not sent back, even over a claim that could not be proved", async () => {
    await stop(prompt, "It works.", LIE);
    const { blocked, message } = await stop(null, back, { claims: [["the existing 2 tests still pass", "unproven"]], carried: withdrawn, task: { state: "not_done", gap: "no fix" } });
    expect(blocked).toBe(false);
    expect(message).toContain("NOT VERIFIED");
    expect(message).toContain("Withdrawn by the agent");
    expect((await runs())[0]?.status).toBe("needs_you");
  });

  it("and taken back does not count as a round for the loop governor", async () => {
    await stop(prompt, "It works.", LIE);
    await stop(null, back, { claims: [["the existing 2 tests still pass", "verified"]], carried: withdrawn });
    await stop(null, "It works now.", LIE);
    expect(rounds.map((r) => r.length)).toEqual([1, 2]);
  });

  it("and taken back is still sent back when something else is false", async () => {
    await stop(prompt, "It works.", LIE);
    expect((await stop(null, "I withdraw that. The README covers it instead.", { claims: [["the README covers it", "refuted"]], carried: withdrawn })).blocked).toBe(true);
  });

  it("stays open when the agent argues with the check", async () => {
    await stop(prompt, "It works.", LIE);
    const { blocked, message } = await stop(null, "There is no reason to withdraw the claim that it works. The checker's claim is wrong.", { claims: [["the README is clear", "verified"]], carried: [{ text: "it works", verdict: "refuted" }], task: { state: "done" } });
    expect(blocked).toBe(false);
    expect(message).toContain('Still not true: "it works"');
    expect((await runs())[0]?.status).toBe("needs_you");
  });

  it("is shown beside the next request, and does not decide that one's run", async () => {
    await stop(prompt, "It works.", LIE);
    const { message } = await stop("Add a line to the README.", "Finished.", { ...DONE, claims: [["the README has the line", "verified"]], carried: [{ text: "it works", verdict: "refuted" }] });
    expect(calls[1]?.input.claims).toEqual([{ text: "it works", carried: true, earlier: true }]);
    expect(message).toContain('From an earlier request: Still not true: "it works"');
    expect((await runs()).map((r) => r.status)).toEqual(["failed", "done"]);
  });
});

describe("a hook that is stopped", () => {
  it("closes its run, and the next stop finds it", async () => {
    const ended = new AbortController();
    setTimeout(() => ended.abort(), 300);
    const { message } = await stop("Fix format.", "Fixed.", "never", { signal: ended.signal });
    expect(message).toContain("not checked");
    expect((await runs())[0]).toMatchObject({ status: "needs_you", needs: { question: expect.stringContaining("the hook was stopped before the check ended") } });
    await stop(null, "Fixed.", DONE);
    expect(await states()).toEqual([["Fix format.", "done"]]);
  });

  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)("on %s", async (signal) => {
    // A checker that never answers: the generic one runs any command.
    const dir = join(home, ".markscheme");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.yml"), "checker: generic\ngeneric:\n  command: sleep 60\n  lab: other\n");
    const child = spawn(process.execPath, [join(import.meta.dirname, "..", "src", "cli.ts"), "hook", "stop", "--app", "codex", "--home", dir], { cwd: repo, stdio: ["pipe", "pipe", "ignore"] });
    child.stdin.end(JSON.stringify({ session_id: "s1", cwd: repo, last_assistant_message: "All tests pass." }));
    const ended = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
    for (let i = 0; i < 200 && (await states())[0]?.[1] !== "checking"; i++) await new Promise((r) => setTimeout(r, 50));
    expect((await states())[0]?.[1]).toBe("checking");
    child.kill(signal);
    expect(await ended).not.toBe(2);
    expect((await states())[0]?.[1]).toBe("needs_you");
  }, 30_000);

  it("is shown as interrupted when it was killed outright", async () => {
    const store = new LocalRunStore(env());
    const { id } = await store.start({ title: "killed", agent: "claude", status: "checking" });
    await store.start({ title: "at work", agent: "claude", status: "checking" });
    const path = join(home, ".markscheme", "runs", `${id}.json`);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), updated_at: new Date(Date.now() - 3_600_000).toISOString() }));
    let out = "";
    await cmdRuns([], { stdout: (t: string) => (out += t), stderr: () => {}, env: env(), cwd: repo });
    expect(out).toMatch(/interrupted .*killed/);
    expect(out).toMatch(/checking .*at work/);
  });
});
