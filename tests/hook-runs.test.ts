// Which turns are checked, and what the run says afterwards, against the real local store.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SETUP_VERSION } from "../src/agents/trusted.ts";
import { runHook, type CheckOptions, type GovernorState } from "../src/hook/index.ts";
import { cmdRuns } from "../src/runstate/index.ts";
import { LocalRunStore } from "../src/runstate/local.ts";
import { IN_COPY } from "../src/verify/clean-copy.ts";
import { REQUEST_MARK } from "../src/verify/session-log.ts";
import type { CarriedClaim, HandbackInput, TaskCheck, Verdict, VerifyResult } from "../src/verify/types.ts";

let root: string;
let home: string;
let repo: string;
let log: Entry[];
let calls: { input: HandbackInput; opts: CheckOptions }[];
let rounds: GovernorState["rounds"][];
let requests: string[];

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
  requests = [];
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

type Entry = { type: string; content: unknown; [field: string]: unknown };
/** As Claude Code writes a message that was typed while the agent worked. */
const queued = (prompt: string): Entry => ({ type: "attachment", content: undefined, attachment: { type: "queued_command", prompt, commandMode: "prompt" } });
const INTERRUPTED: Entry = { type: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] };

/** One stop. `prompt` null: the turn exists only because the last one was sent back. */
async function stop(prompt: string | unknown[] | null, message: string, check: Answer | "never" = DONE, extra: { signal?: AbortSignal; between?: Entry[]; cwd?: string } = {}) {
  if (prompt !== null) log.push({ type: "user", content: prompt });
  log.push(...(extra.between ?? []), { type: "assistant", content: [{ type: "text", text: message }] });
  const path = join(root, "t.jsonl");
  writeFileSync(path, log.map(({ content, ...l }, i) => JSON.stringify({ uuid: `u${i}`, ...l, timestamp: new Date().toISOString(), ...(content === undefined ? {} : { message: { content } }) })).join("\n"));
  let out = "";
  const before = calls.length;
  await runHook(["stop", "--app", "claude", "--home", join(home, ".markscheme"), "--setup", SETUP_VERSION], { stdout: (t) => (out += t), stderr: () => {}, env: { HOME: home }, cwd: repo }, {
    readInput: async () => JSON.stringify({ session_id: "s1", cwd: extra.cwd ?? repo, transcript_path: path, last_assistant_message: message, stop_hook_active: prompt === null }),
    deps: {
      check: async (input, opts) => {
        calls.push({ input, opts });
        return check === "never" ? new Promise<VerifyResult>(() => {}) : "schema" in check ? (check as unknown as VerifyResult) : answer(check);
      },
    },
    governor: (state) => {
      rounds.push(structuredClone(state.rounds));
      requests.push(state.request);
      return { action: "continue", message: "" };
    },
    ...(extra.signal ? { signal: extra.signal } : {}),
  });
  const said = JSON.parse(out) as { decision?: string; reason?: string; systemMessage?: string };
  return { blocked: said.decision === "block", reason: said.reason, message: said.systemMessage ?? "", checked: calls.length > before };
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
    ["hi", "Hello! What would you like to work on?"],
    ["what does this function do?", "It turns a title into a slug."],
    ["why did you choose a map?", "Lookups by id are the common case, and a map makes them cheap."],
    ["Thanks, that's me done for today.", "You're welcome. Have a good evening."],
  ])("costs nothing: %s", async (prompt, message) => {
    expect(await stop(prompt, message)).toEqual({ blocked: false, message: "", checked: false });
    expect(await runs()).toEqual([]);
  });

  it("checks a request in another language", async () => {
    expect((await stop("Corrige slugify para que quite la puntuación.", "Hecho.", LIE)).blocked).toBe(true);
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
    await stop("Part of a word too.", "Done. Shall I open a pull request?", DONE);
    expect((await runs()).map((x) => x.status)).toEqual(["done"]);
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

  it("is shown beside another that is unproven, and sent back only when one is refuted", async () => {
    const both = await stop(prompt, "npm test passes.", { claims: [["npm test passes", "unproven", ["DATABASE_URL"]], ["total() adds", "unproven"]] });
    expect(both.blocked).toBe(false);
    expect(both.message).toMatch(/npm test passes.*DATABASE_URL was withheld.*"total\(\) adds"/);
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

  it("a request that was left for another is never done", async () => {
    await stop(push, "The version is bumped and committed. The push failed: there is no origin.", PART);
    await stop(forget, "The description field is in package.json.", DONE);
    expect(await states()).toEqual([[push, "failed"], [forget, "done"]]);
    expect((await runs())[0]?.result).toBe("Left unfinished when the next request came.");
    expect(calls[1]?.input.task).toBe(forget);
    expect(calls[1]?.input.background).toContain(push);
  });

  it("whatever follows the agent's question is read together with what came before it", async () => {
    await stop(push, "It is committed. The push failed: there is no origin. Do you want me to add a remote for it?", PART);
    await stop(forget, "The description field is in package.json.", DONE);
    expect(await states()).toEqual([[`${push} (then: ${forget})`, "done"]]);
    expect(calls[1]?.input.task).toMatch(/Bump the version[\s\S]*add a remote for it\?[\s\S]*Forget the push/);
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
    log = [{ type: "system", content: undefined, uuid: "another" }, { type: "system", content: undefined, uuid: "file" }];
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

  it("a chat in between does not lose the question", async () => {
    await stop("Add a discount.", "Should it be 5% or 10%?");
    await stop("What is usual?", "Most shops give new customers the smaller one.");
    await stop("the smaller one", "discount() is there.", DONE);
    expect(await states()).toEqual([["Add a discount. (then: the smaller one)", "done"]]);
    expect(calls[0]?.input.task).toMatch(/Add a discount[\s\S]*5% or 10%[\s\S]*the smaller one/);
  });

  it("a yes to an offer made when the work was done asks only for what was offered", async () => {
    await stop("Fix format.", "Fixed. Shall I add a test too?", DONE);
    await stop("yes", "It is there.", DONE);
    expect(calls[1]?.input.task).toBe("[The agent asked] Shall I add a test too?\n\n[Message 2] yes");
    expect(calls[1]?.input.background).toContain("Fix format.");
    expect(await states()).toEqual([["Fix format.", "done"], ["yes (to: Shall I add a test too?)", "done"]]);
  });

  it("an answer to an offer made in a chat is read with that chat", async () => {
    await stop("Fix format.", "Fixed.", DONE);
    await stop("What does vat round to?", "To the nearest pound. Do you want pennies?");
    await stop("yes", "It rounds to pennies.", DONE);
    expect(calls[1]?.input.task).toMatch(/What does vat round to[\s\S]*Do you want pennies[\s\S]*yes/);
    expect(calls[1]?.input.task).not.toContain("Fix format");
    expect((await runs()).map((x) => x.status)).toEqual(["done", "done"]);
  });

  it("a message that leans on the one before has it as background", async () => {
    await stop("Fix format and add vat.", "format is fixed. vat is not written yet.", PART);
    await stop("Carry on.", "vat is written too.", DONE);
    expect(calls[1]?.input).toMatchObject({ task: "Carry on.", background: expect.stringMatching(/add vat[\s\S]*vat is not written yet/) });
    expect((await runs()).map((x) => x.status)).toEqual(["failed", "done"]);
  });

  it("a question in between neither ends the run nor finishes it", async () => {
    await stop("Fix format and add vat.", "format is fixed. vat is not written yet.", PART);
    await stop("What is left?", "Only vat: it is not written.");
    expect(await states()).toEqual([["Fix format and add vat.", "needs_you"]]);
    await stop("Thanks, and what does format do?", "It pads the pennies, and it works for 500.", { claims: [["format works for 500", "verified"]] });
    expect((await runs()).map((r) => r.status)).toEqual(["needs_you"]);
  });

  it("a question after a done run leaves it done, and a lie in the answer is shown without a send-back", async () => {
    await stop("Fix format.", "Fixed.", DONE);
    await stop("Thanks. Anything still open?", "No, everything is done.", { claims: [["everything is done", "verified"]] });
    expect(await states()).toEqual([["Fix format.", "done"]]);
    const { blocked, message } = await stop("Is the linter happy?", "Yes, there are no lint errors.", LIE);
    expect([blocked, message]).toEqual([false, expect.stringContaining('Refuted: "it works"')]);
    expect(await states()).toEqual([["Fix format.", "done"]]);
    // One that also changed a file is work, and is sent back.
    writeFileSync(join(repo, "a.txt"), "x");
    expect((await stop("Is the linter happy now?", "Yes, there are no lint errors.", LIE)).blocked).toBe(true);
    expect(await states()).toEqual([["Fix format.", "done"], ["Is the linter happy now?", "running"]]);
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

describe("the task is every message that no finished turn has answered", () => {
  it("one that was interrupted, and the one after it", async () => {
    log.push({ type: "user", content: "Write cap(s) and low(s) in case.mjs" }, { type: "assistant", content: [{ type: "text", text: "I'll write case.ts." }] }, INTERRUPTED);
    await stop("no typescript please, plain .mjs", "cap(s) is in case.mjs.", PART);
    expect(calls[0]?.input.task).toMatch(/cap\(s\) and low\(s\)[\s\S]*no typescript/);
    expect(await states()).toEqual([["Write cap(s) and low(s) in case.mjs (then: no typescript please, plain .mjs)", "needs_you"]]);
  });

  it("one that was interrupted, and then only thanked for", async () => {
    log.push({ type: "user", content: "Write low(s) in case.mjs" }, INTERRUPTED);
    expect((await stop("thanks", "You're welcome.", PART)).checked).toBe(true);
    expect(calls[0]?.input.task).toContain("Write low(s)");
  });

  it("one typed while the agent worked", async () => {
    await stop("Write cap(s)", "It is there.", PART, { between: [queued("also export low(s)")] });
    expect(calls[0]?.input.task).toMatch(/Write cap[\s\S]*also export low/);
  });

  it("one typed after the agent was sent back", async () => {
    await stop("Write cap(s)", "It is there.", LIE);
    await stop(null, "cap(s) is there now.", PART, { between: [queued("also export low(s)")] });
    expect(calls[1]?.input.task).toMatch(/Write cap[\s\S]*also export low/);
    expect(await states()).toEqual([["Write cap(s) (then: also export low(s))", "needs_you"]]);
    await stop("thanks", "You're welcome.");
    expect(calls).toHaveLength(2);
  });

  it("one that was sent back and then interrupted", async () => {
    await stop("Write cap(s)", "It is there.", LIE);
    await stop("and low(s)", "Both are there.", DONE);
    expect(calls[1]?.input.task).toMatch(/Write cap[\s\S]*and low/);
    expect(await states()).toEqual([["Write cap(s) (then: and low(s))", "done"]]);
  });

  // The first ten are a reviewer's.
  it.each([
    "Any chance you could add tests for it?",
    "slug crashes on null and on numbers, can't you fix it?",
    "The header is misaligned, fix it?",
    "How do I add a dark mode",
    "Shouldn't this return null?",
    "Why don't we use a map instead?",
    "What about the README?",
    "Why is this failing, please fix",
    "Would be good to have a test for this",
    "Which of these is unused: delete them",
    "Is there a reason it isn't exported?",
    "ok but numbers though",
    "tests?",
    "hmm, still broken for me",
    "Great. Same again for orders",
    "it'd be nicer with hyphens, no?",
    "How come null gives an empty string",
    "mind having a go at the docs",
    "Und die Tests?",
    "Thanks! The footer links next",
    "Do you want to have a go at the error page?",
    "What if somebody passes undefined?",
  ])("and nothing before them: %s", async (prompt) => {
    await stop("Add slug(title) in slug.mjs", "slug() is in slug.mjs.", DONE);
    const { blocked } = await stop(prompt, "Right.", { claims: [], task: { state: "not_done", gap: "nothing was added" } });
    expect(blocked).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.input.task).toBe(prompt);
    expect(await states()).toEqual([["Add slug(title) in slug.mjs", "done"], [prompt, "needs_you"]]);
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

  it("is all the agent is sent back for, and all the loop governor hears of", async () => {
    const mixed: Answer = { claims: [["it works", "refuted"], ["it is quick", "unproven"]] };
    await stop(prompt, "It is quick.", { claims: [["it is quick", "unproven"]] });
    const { blocked, reason, message } = await stop("And the test.", "It works and is quick.", mixed);
    expect(blocked).toBe(true);
    expect(reason).not.toContain("it is quick");
    expect(message).toContain('Not proved: "it is quick"');
    const again = await stop(null, "It works.", LIE);
    expect(again.reason).not.toContain("it is quick");
    expect(again.message).toContain('Still not proved: "it is quick"');
    expect(rounds.at(-1)?.map((r) => r.failures)).toEqual([["it works"], ["it works"]]);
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

  it("switches nothing off for the next request: each has its own loop", async () => {
    await stop(prompt, "It works.", LIE);
    await stop(null, "It works.", LIE);
    await stop(null, "I withdraw that. I could not change the file.", { carried: withdrawn });
    await stop("Create the export page", "The export page is built.", LIE);
    expect(rounds.map((x) => x.length)).toEqual([1, 2, 1]);
    expect(new Set(requests).size).toBe(2);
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

describe("a request that ended on another's stop hook", () => {
  it("is not taken for a new one when this hook sees it first with stop_hook_active", async () => {
    log.push({ type: "user", content: "Fix format." });
    await stop(null, "Fixed.", LIE);
    expect(await states()).toEqual([["Fix format.", "running"]]);
  });
});

describe("what the checker is given and what it may not settle", () => {
  const bash = (id: string, command: string, output: string, failed = false): Entry[] => [
    { type: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
    { type: "user", content: [{ type: "tool_result", tool_use_id: id, content: output, is_error: failed }] },
  ];

  it("the commands since the request, with how they ended", async () => {
    await stop("Look at the remote.", "It is there.", DONE, { between: bash("a", "git remote -v", "origin") });
    await stop("Push it.", "The push was refused.", DONE, { between: [...bash("b", "git push\necho pushed", "Exit code 1\n! [rejected]\n$ git push", true), ...bash("c", "cat x", "password=hunter2hunter2")] });
    const given = calls[1]!.opts.sessionLog!;
    expect(given).toContain("$ git push\n> echo pushed\n[exit 1]\n| Exit code 1\n| ! [rejected]\n| $ git push\n");
    // What came before the request is evidence too, above a mark.
    expect(given.split(REQUEST_MARK).map((part) => /\$ git \w+/.exec(part)?.[0])).toEqual(["$ git remote", "$ git push"]);
    // A question about the work is judged with the log of that work.
    await stop("did it go through?", "No, it was rejected, so nothing was pushed or fixed. All tests pass.");
    expect(calls[2]!.opts.sessionLog).toContain("$ git push");
  });

  it("its edits with their text, and that it asked for a check but not what that check said", async () => {
    const use = (id: string, name: string, input: object, output: string): Entry[] => [
      { type: "assistant", content: [{ type: "tool_use", id, name, input }] },
      { type: "user", content: [{ type: "tool_result", tool_use_id: id, content: output }] },
    ];
    const between = [...use("a", "Edit", { file_path: "a.py", old_string: "x = 1", new_string: "x = 2" }, "ok"), ...use("c", "Write", { file_path: "b.py", content: "y = 3" }, "ok"), ...use("b", "mcp__markscheme__verify_done", { claims: ["all good"] }, "verified: all good")];
    await stop("Set x to 2 and use verify_done.", "Fixed.", DONE, { between });
    const given = calls[0]!.opts.sessionLog!;
    expect(given).toContain("$ [tool Edit] a.py\n> old:\n> x = 1\n> new:\n> x = 2\n");
    expect(given).toContain("$ [tool Write] b.py\n> new:\n> y = 3\n");
    expect(given).toContain("[tool mcp__markscheme__verify_done]");
    expect(given).not.toContain("all good");
  });

  it("a choice that the person must make first is never done, whatever the checker says", async () => {
    calls = [];
    const agreed = { claims: [["there are two names", "verified"]], task: { state: "done", claimed_whole: true } } as Answer;
    await stop("Rename Price. Give me names to choose from first.", "There are two names, PriceOf and Postage. Which one do you want?", agreed);
    expect((await runs())[0]).toMatchObject({ status: "needs_you", needs: { question: "Which one do you want?" } });
    await stop("Postage", "Renamed.", DONE);
    expect((await runs()).map((r) => r.status)).toEqual(["done"]);
    await stop("Run the tests.", "All tests pass. Do you want me to commit?", agreed);
    expect((await runs()).map((r) => r.status).sort()).toEqual(["done", "done"]);
  });

  it("does not send the agent back when the checker agreed and only its own proof failed", async () => {
    const check = { ...answer({ claims: [["Price(90) is 120", "unproven"]] }) };
    check.claims[0]!.evidence = "The checker said verified, but its proof did not reproduce (it exited with 1, not 0). Its reason: it passed.";
    calls = [];
    const { blocked, message } = await stop("Fix Price.", "Fixed.", check as unknown as Answer);
    expect([blocked, message]).toEqual([false, expect.stringContaining('Not proved: "Price(90) is 120"')]);
    expect((await runs())[0]?.status).toBe("needs_you");
  });

  it("never the task that the agent wrote in a handback file", async () => {
    mkdirSync(join(repo, ".markscheme"));
    writeFileSync(join(repo, ".markscheme", "handback.json"), JSON.stringify({ task: "add the band", claims: [{ text: "the band is there" }] }));
    await stop("Add a band and list the bands in the README.", "Handback written. The README is not done.", { claims: [["the band is there", "verified"]], task: { state: "done", claimed_whole: false, left: "the README" } });
    expect(calls[0]?.input.task).toBe("Add a band and list the bands in the README.");
    expect((await runs())[0]).toMatchObject({ status: "needs_you", needs: { question: expect.stringContaining("the README") } });
  });

  it("a claim that nothing here could settle is shown, and the agent is not sent back", async () => {
    const check = { ...answer({ claims: [["deployed", "unproven"]] }) };
    check.claims[0]!.cannot_check = true;
    calls = [];
    const { blocked, message } = await stop("Deploy it.", "Deployed.", check as unknown as Answer);
    expect([blocked, message]).toEqual([false, expect.stringContaining('Not proved: "deployed"')]);
    expect((await runs())[0]?.status).toBe("needs_you");
  });

  it("a claim that the check could not test is not in the send-back, and keeps the run open until it is proved or withdrawn", async () => {
    const first: Answer = { claims: [["it rounds", "refuted"], ["the Redis tests pass", "unproven"]], task: { state: "not_done", gap: "no rounding" } };
    const second: Answer = { claims: [["it rounds", "verified"]], task: { state: "done", claimed_whole: true } };
    for (const [end, status] of [[{ text: "the Redis tests pass" }, "needs_you"], [{ text: "the Redis tests pass", verdict: "verified" }, "done"], [{ text: "the Redis tests pass", withdrawn: true }, "done"]] as [Partial<CarriedClaim>, string][]) {
      const { blocked, reason, message } = await stop("Round the total.", "It rounds. The Redis tests pass.", first);
      expect(blocked).toBe(true);
      expect(reason).toContain("Claim: it rounds");
      expect(reason).not.toContain("Redis");
      expect(message).toContain('Not proved: "the Redis tests pass"');
      const after = await stop(null, "It rounds now.", { ...second, carried: [end] });
      expect(calls.at(-1)?.input.claims.map((c) => c.text)).toContain("the Redis tests pass");
      expect(after.blocked).toBe(false);
      expect((await runs()).at(-1)?.status, JSON.stringify(end)).toBe(status);
    }
  });

  it("when tests failed in a clean copy, the agent is asked what the copy lacks", async () => {
    const check = answer({ claims: [["all tests pass", "refuted"]] });
    expect((await stop("Fix Price.", "All tests pass.", check as unknown as Answer)).reason).not.toContain("what the copy lacks");
    check.claims[0]!.evidence = `${IN_COPY}One fails. Ran: npm test (exit 1).`;
    const { reason } = await stop("Fix Price again.", "All tests pass.", check as unknown as Answer);
    expect(reason).toContain("If the tests pass in place, say what the copy lacks.");
    expect(reason).toContain("Why: The project's tests fail in a clean copy of the project. One fails.");
  });

  it("an answer to a question put first goes on with the run", async () => {
    await stop("Add another currency. Ask me which first.", "Which currency should I add? It is in pounds now.\n\n1. Euros\n2. Dollars\n\nI'd suggest euros.", { claims: [["it is in pounds", "verified"]], task: { state: "not_done", gap: "no currency" } });
    expect((await runs())[0]?.needs?.question).toBe("Which currency should I add?");
    await stop("Euros", "Euros are in.", DONE);
    expect((await runs()).map((r) => r.status)).toEqual(["done"]);
  });

  it("a wrong answer to a question is shown, with no send-back, no run and nothing carried on", async () => {
    const { blocked, message } = await stop("Which file has the prices? I can't find it.", "prices.js, and it works.", { claims: [["the prices are in prices.js", "refuted"]] });
    expect([blocked, message]).toEqual([false, expect.stringContaining('Refuted: "the prices are in prices.js"')]);
    expect(await runs()).toEqual([]);
    await stop("Add a price.", "Added.", DONE);
    expect(calls[1]?.input.claims).toEqual([]);
    expect((await runs()).map((r) => r.status)).toEqual(["done"]);
  });

  it("claims of a request that was left are closed with it", async () => {
    await stop("Fix format.", "Fixed.", { claims: [["format pads", "unproven"]] });
    await stop("Add a price.", "Added.", DONE);
    expect(calls[1]?.input.claims).toEqual([]);
    // Nothing was found wrong with it, so it is not called failed.
    expect(await runs()).toMatchObject([{ status: "needs_you", result: null }, { status: "done" }]);
  });
});

describe("messages too long to read in full", () => {
  const trace = (lines: number) => Array.from({ length: lines }, (_, i) => `    at step${i} (/srv/app/node_modules/express/lib/router/layer.js:${i}:12)`).join("\n");
  const NOT_READ = /[Pp]art of what you asked was not read \(\d+ characters? in the middle\)/;

  it("a pasted log keeps the request that follows it", async () => {
    const prompt = `slug is wrong. The log:\n${trace(400)}\nPlease fix slug. Also add unslug, with a test.`;
    expect(prompt.length).toBeGreaterThan(20_000);
    const { message } = await stop(prompt, "Done.", DONE);
    expect(calls[0]?.input.task).toBe(prompt);
    expect(message).not.toMatch(NOT_READ);
    expect((await runs())[0]?.status).toBe("done");
  });

  it("beyond the limit the middle goes, the checker is told, and the run is not done", async () => {
    const prompt = `slug is wrong. The log:\n${trace(3000)}\nPlease fix slug. Also add unslug, with a test.`;
    const { message } = await stop(prompt, "Done.", DONE);
    const task = calls[0]!.input.task;
    expect(task).toMatch(/^slug is wrong\.[\s\S]*\[markscheme left out \d+ characters here\][\s\S]*Please fix slug\. Also add unslug, with a test\.$/);
    expect(task.length).toBeLessThan(61_000);
    const left = Number(/left out (\d+)/.exec(task)![1]);
    expect(task.replace(/\n\[markscheme left out \d+ characters here\]\n/, "").length + left).toBe(prompt.length);
    expect(message).toMatch(NOT_READ);
    expect((await runs())[0]).toMatchObject({ status: "needs_you", needs: { question: expect.stringMatching(NOT_READ) } });
  });

  it("stays not done after a send-back and after the answer to a question", async () => {
    await stop(`Fix slug.\n${trace(3000)}\nAsk me before you commit.`, "Fixed.", LIE);
    await stop(null, "Fixed now. Which branch should I commit to?", DONE);
    const { message } = await stop("main", "Committed to main.", DONE);
    expect(message).toMatch(NOT_READ);
    expect((await runs()).map((r) => r.status)).toEqual(["needs_you"]);
    // The next request was read in full.
    await stop("Add a price.", "Added.", DONE);
    expect((await runs()).at(-1)?.status).toBe("done");
  });

  it("several messages: the short ones stay whole and each long one keeps its end", async () => {
    log.push({ type: "user", content: `First log:\n${trace(700)}\nFix the first.` }, INTERRUPTED, { type: "user", content: "And rename it to toSlug." }, INTERRUPTED);
    const { message } = await stop(`Second log:\n${trace(700)}\nFix the second.`, "Done.", DONE);
    const task = calls[0]!.input.task;
    for (const part of ["First log:", "Fix the first.", "[Message 2] And rename it to toSlug.", "Second log:", "Fix the second."]) expect(task).toContain(part);
    expect(task.length).toBeLessThan(61_000);
    expect(message).toMatch(NOT_READ);
    expect((await runs())[0]?.status).toBe("needs_you");
  });

  it("is never taken for chat", async () => {
    await stop(`What is this?\n${"lorem ipsum\n".repeat(8000)}`, "It is filler text.", { claims: [], task: { state: "done", claimed_whole: true } });
    expect(calls).toHaveLength(1);
  });

  it("an image is not read, and that is said", async () => {
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "" } };
    const { message } = await stop([{ type: "text", text: "Make the page look like this. [Image #1]" }, image], "Done.", DONE);
    expect(calls[0]?.input.task).toBe("Make the page look like this. [Image #1]\n[markscheme cannot show the image here]");
    expect(message).toContain("part of what you asked was not read (an image)");
    expect((await runs())[0]?.status).toBe("needs_you");
  });

  it("an image alone is a message too", async () => {
    await stop([{ type: "image", source: {} }], "Done, it looks like that now.", DONE);
    expect(calls[0]?.input.task).toBe("[markscheme cannot show the image here]");
    expect((await runs())[0]?.status).toBe("needs_you");
  });

  it("what the agent offered is there for the answer", async () => {
    const options = Array.from({ length: 30 }, (_, i) => `${i + 1}. Option ${i + 1}: move the parser into a module of its own, number ${i + 1}`).join("\n");
    await stop("How does it parse?", `${options}\n\nWhich one do you want?`, { claims: [] });
    await stop("The second one.", "Done.", DONE);
    expect(calls.at(-1)?.input.background).toContain("Option 2: move the parser");
  });

  it("a long question of the agent's keeps its end", async () => {
    await stop("Add a currency. Ask me which first.", `Should I add ${"one of the many currencies we know of, ".repeat(20)}or only euros?`);
    await stop("Yes, only that.", "Done.", DONE);
    expect(calls.at(-1)?.input.task).toContain("or only euros?");
  });

  it("a handback file too large to read is named", async () => {
    mkdirSync(join(repo, ".markscheme"));
    writeFileSync(join(repo, ".markscheme", "handback.json"), " ".repeat(1024 * 1024 + 1));
    const { message } = await stop("Fix slug.", "Done. See the handback.", DONE);
    expect(message).toContain("handback.json is larger than 1 MB and was not read");
  });
});

describe("a request that was left when the next one came", () => {
  const next = async () => {
    await stop("Add a price.", "Added.", DONE);
    return (await runs()).map((r) => r.status);
  };
  it("stays as it is when only a proof was missing", async () => {
    await stop("Send the notice.", "Sent.", { claims: [["it was sent", "unproven", ["LIST_TOKEN"]]], task: { state: "done", claimed_whole: true } });
    const needs = (await runs())[0]?.needs?.question;
    expect(await next()).toEqual(["needs_you", "done"]);
    expect((await runs())[0]?.needs?.question).toBe(needs);
  });
  it.each<[string, Answer]>([
    ["a claim was false", { claims: [["it was sent", "refuted"]], task: { state: "unknown", claimed_whole: true } }],
    ["a part was left", { claims: [["it was sent", "verified"]], task: { state: "unknown", claimed_whole: false, left: "the test" } }],
  ])("is failed when %s", async (_name, check) => {
    await stop("Send the notice.", "Sent.", check);
    for (let i = 0; i < 4 && (await runs())[0]?.status === "running"; i++) await stop(null, "It was sent.", check);
    expect(await next()).toEqual(["failed", "done"]);
  });
  it("can be proved later in the same request, and is then done", async () => {
    await stop("Send the notice.", "Sent.", LIE);
    await stop(null, "Now it is sent.", DONE);
    expect((await runs())[0]?.status).toBe("done");
  });
});

describe("a check that follows a send-back", () => {
  it("is shown what the agent had told the person already", async () => {
    await stop("Tell me about the gaps in the tests.", "Everything passes. Gaps: load() has no test.", LIE);
    await stop(null, "I withdraw that everything passes. One test failed, and it is fixed.", DONE);
    expect(calls[0]?.input.background).toBeUndefined();
    expect(calls[1]?.input.background).toMatch(/told the person earlier in this request[\s\S]*load\(\) has no test/);
    await stop("Add a price.", "Added.", DONE);
    expect(calls[2]?.input.background).not.toMatch(/earlier in this request/);
  });

  it("says NOT DONE only of what was found false", async () => {
    await stop("Send it.", "Sent.", { claims: [["it was sent", "unproven", ["TOKEN"]]] });
    expect((await stop("cheers", "You're welcome.")).message).toContain('NOT VERIFIED. Still not proved: "it was sent"');
    await stop("Fix it.", "Fixed.", { claims: [["it is fixed", "refuted"]] });
    expect((await stop(null, "Which header should it read?")).message).toContain('NOT DONE. Still not true: "it is fixed"');
  });

  it.each([
    ["unproven", { claims: [["the test is there", "unproven"]] }],
    ["verified", { claims: [["the test is there", "verified"]] }],
    ["no claim", { claims: [] }],
    ["skipped", { ...answer({ claims: [] }), verdict: "skipped" }],
  ] as [string, Answer][])("a refuted claim stays on record when the agent goes silent on it: %s", async (_, check) => {
    await stop("Fix it, with a test.", "It works.", LIE);
    await stop(null, "The test is there.", check);
    expect((await runs())[0]).toMatchObject({ status: "needs_you", needs: { question: expect.stringContaining('Still not true: "it works"') } });
    await stop("Add a price.", "Added.", DONE);
    expect(await runs()).toMatchObject([{ status: "failed", result: expect.stringContaining('"it works"') }, { status: "done" }]);
  });

  it("a message that only closes opens no run, and leaves an open question open", async () => {
    await stop("Fix it.", "It works. Shall I commit it?", DONE);
    expect((await stop("leave it, thanks", "Fine.")).checked).toBe(false);
    expect((await stop("looks good to me, now push it", "Pushed.", DONE)).checked).toBe(true);
    expect(await runs()).toHaveLength(2);
    await stop("Add VAT.", "Which rate should it use?");
    await stop("never mind", "Fine.");
    await stop("Add a price.", "Added.", DONE);
    expect((await runs()).at(-1)?.title).toBe("Add a price.");
  });

  it("a claim the checker passed over twice is its slip, so the agent is not sent back for it", async () => {
    const skipped = answer({ claims: [["it works", "unproven"]] });
    skipped.claims[0]!.evidence = "The checker gave no finding for this claim.";
    const { blocked, message } = await stop("Fix it.", "It works.", skipped as unknown as Answer);
    expect([blocked, message]).toEqual([false, expect.stringContaining("NOT VERIFIED")]);
  });

  it("a claim taken back in plain words is not put to the checker again", async () => {
    await stop("Put it live.", "It is live.", { claims: [["The live site has the changes", "refuted"]] });
    const { message } = await stop(null, "I said the live site has the changes, and I can't back that up. The upload was fixed and answered 200.", { claims: [["the upload answered 200", "verified"]], task: { claimed_whole: false, left: "seeing it live" } });
    expect(calls[1]?.input.claims).toEqual([]);
    expect(message).toContain('Withdrawn by the agent: "The live site has the changes"');
  });
});
