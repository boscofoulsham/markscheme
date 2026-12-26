import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { finalStatus, openRunStore, postVerdict } from "../src/runstate/index.ts";
import { startFakeCommonplace, type FakeCommonplace, type FakeOptions } from "./fixtures/runstate/fake-commonplace.ts";
import { result } from "./runstate-result.ts";
import type { HandbackInput } from "../src/verify/types.ts";

// Built at run time so that no key-shaped literal sits in the file.
const TOKEN = ["runs", "tok", "7hQ2", "zz91"].join("-");
let fake: FakeCommonplace | undefined;
const closers: (() => void)[] = [];
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  closers.splice(0).forEach((c) => c());
});

async function open(options: FakeOptions = {}, timeoutMs?: number) {
  fake = await startFakeCommonplace({ token: TOKEN, ...options });
  return openRunStore({ MARKSCHEME_RUNS_URL: fake.url, MARKSCHEME_RUNS_TOKEN: TOKEN }, timeoutMs === undefined ? {} : { timeoutMs });
}

const input: HandbackInput = { task: "Fix the parser\nand more", claims: [{ text: "tests pass" }], files_changed: [], commands_run: [], builder: { agent: "claude-code" } };

describe("commonplace run store", () => {
  for (const [reply, session] of [["json", false], ["sse", true]] as const) {
    it(`speaks streamable HTTP with ${reply} replies${session ? " and a session" : ""}`, async () => {
      const store = await open({ reply, session });
      expect(store.id).toBe(`commonplace:${fake!.url}`);
      const run = await store.start({ title: "t", agent: "a" });
      await store.update({ id: run.id, event: { kind: "progress", text: "x", data: null } });
      await store.finish(run.id, "done", "ok");
      expect((await store.list())[0]).toMatchObject({ id: run.id, status: "done", result: "ok" });
      expect((await store.events(run.id)).map((e) => e.text)).toEqual(["x"]);
      const rpc = fake!.requests.filter((r) => r.rpc);
      expect(rpc.map((r) => r.rpc!.method)).toEqual(["initialize", "notifications/initialized", "tools/call", "tools/call", "tools/call", "tools/call"]);
      expect(rpc.every((r) => r.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
      if (session) expect(new Set(rpc.slice(1).map((r) => r.headers["mcp-session-id"])).size).toBe(1);
    });
  }

  it("keeps to the server's sizes, one-line titles and plain characters", async () => {
    const store = await open();
    const { id } = await store.start({ title: `Fix it ${"\u{1F642}".repeat(300)}\nand more`, agent: "a".repeat(300), chat_url: "file:///x" });
    const evidence = "\u001b[31mred\u001b[0m\u0007".repeat(3000);
    await store.update({ id, status: "checking", event: { kind: "check", text: evidence, data: { claim: "c".repeat(9000), verdict: "refuted", evidence, checker: "k" } } });
    await store.update({ id, event: { kind: "progress", text: "", data: null } });
    await store.update({ id, status: "needs_you", needs: { question: "q".repeat(5000), options: ["a\nb", "o".repeat(900), ""], url: null } });
    expect(fake!.events[0]).toMatchObject({ text: expect.stringMatching(/^redred/), data: { verdict: "refuted", evidence: expect.stringMatching(/^redred/) } });
    expect(fake!.runs.get(id)).toMatchObject({ status: "needs_you", needs: { options: ["a b", expect.any(String)] } });
  });

  it("reopens a finished run to give it another status or result", async () => {
    const store = await open();
    const { id } = await store.start({ title: "t", agent: "a" });
    await store.finish(id, "done", "ok");
    await store.finish(id, "failed", "not ok");
    expect(fake!.runs.get(id)).toMatchObject({ status: "failed", result: "not ok" });
    await store.update({ id, status: "checking" });
    expect(fake!.runs.get(id)).toMatchObject({ status: "checking" });
  });

  it("keeps the status and the verdict when the server's privacy filter refuses the words", async () => {
    const store = await open();
    const { id } = await store.start({ title: "PRIVATE", agent: "a" });
    await store.update({ id, status: "needs_you", needs: { question: "PRIVATE?", options: [], url: null }, event: { kind: "check", text: "x", data: { claim: "PRIVATE", verdict: "refuted", evidence: "e", checker: "k" } } });
    expect(fake!.runs.get(id)).toMatchObject({ status: "needs_you" });
    expect(fake!.events[0]).toMatchObject({ kind: "check", data: { verdict: "refuted" } });
    await store.finish(id, "failed", "PRIVATE");
    expect(fake!.runs.get(id)).toMatchObject({ status: "failed" });
  });

  it("starts a new session when the server has forgotten it", async () => {
    const store = await open({ session: true });
    const run = await store.start({ title: "t", agent: "a" });
    fake!.dropSessions();
    await store.update({ id: run.id, status: "checking" });
    expect(fake!.runs.get(run.id)!.status).toBe("checking");
  });

  it("retries once on a server error, then gives up", async () => {
    let failures = 1;
    const store = await open({ intercept: (_r, res) => (failures-- > 0 ? (res.writeHead(503).end(), true) : false) });
    await store.start({ title: "t", agent: "a" });
    failures = 100;
    const before = fake!.requests.length;
    await expect(store.list()).rejects.toThrow(/HTTP 503/);
    expect(fake!.requests.length - before).toBe(2);
  });

  it("does not retry a refused token and never shows it", async () => {
    const store = await open({ intercept: (_r, res) => (res.writeHead(401).end(`bad ${TOKEN}`), true) });
    const error = await store.list().catch((e: Error) => e);
    expect(String(error)).toMatch(/HTTP 401/);
    expect(`${String(error)}${(error as Error).stack}`).not.toContain(TOKEN);
    expect(fake!.requests).toHaveLength(1);
  });

  it("redacts the token when a tool error echoes it", async () => {
    const store = await open({
      intercept: (r, res) => {
        if (r.rpc?.method !== "tools/call") return false;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: r.rpc.id, result: { isError: true, content: [{ type: "text", text: `no: ${TOKEN}` }] } }));
        return true;
      },
    });
    const error = await store.list().catch((e: Error) => e);
    expect(String(error)).toMatch(/run_list/);
    expect(String(error)).not.toContain(TOKEN);
  });

  it("never follows a redirect, so the token stays on its host", async () => {
    let elsewhere = 0;
    const other = createServer((_q, res) => (elsewhere++, res.end()));
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    closers.push(() => other.close());
    const port = (other.address() as { port: number }).port;
    const store = await open({ intercept: (_r, res) => (res.writeHead(307, { location: `http://127.0.0.1:${port}/mcp` }).end(), true) });
    await expect(store.list()).rejects.toThrow(/redirect/);
    expect(elsewhere).toBe(0);
  });

  it("times out a server that never answers", async () => {
    const store = await open({ intercept: () => true }, 100);
    await expect(store.list()).rejects.toThrow(/did not answer/);
    expect(fake!.requests).toHaveLength(2);
  });

  it("refuses plain http to another machine, and logins in the URL, without contacting anything", async () => {
    for (const url of ["http://runs.example.test/mcp", "ftp://runs.example.test/", "not a url", `https://u:${TOKEN}@runs.example.test/mcp`]) {
      const store = openRunStore({ MARKSCHEME_RUNS_URL: url, MARKSCHEME_RUNS_TOKEN: TOKEN });
      const error = await store.list().catch((e: Error) => e);
      expect(String(error)).toMatch(/MARKSCHEME_RUNS_URL/);
      expect(`${String(error)} ${store.id}`).not.toContain(TOKEN);
      const posted = await postVerdict(store, undefined, result("verified"), input);
      expect(posted.warnings.join()).toMatch(/not posted/);
    }
  });
});

describe("finalStatus", () => {
  it("calls a run done only when the claims are true and the task is done", () => {
    const status = (verdict: "verified" | "refuted" | "skipped", state?: "done" | "not_done" | "unknown", task = "t") =>
      finalStatus({ ...input, task }, { ...result(verdict), ...(state ? { task_check: { state, claimed_whole: false, ...(state === "not_done" ? { gap: "no tax()" } : {}) } } : {}) });
    expect(status("verified", "done")).toEqual({ status: "done" });
    expect(status("verified", "not_done")).toMatchObject({ status: "needs_you", needs: { question: expect.stringContaining("no tax()") } });
    expect(status("verified", "unknown").status).toBe("needs_you");
    expect(status("verified", "unknown", "").status).toBe("done"); // no task was given, so the claims are all there is
    expect(status("refuted").status).toBe("failed");
    expect(status("skipped").status).toBe("needs_you");
  });
});

describe("postVerdict", () => {
  it("starts a run, marks it checking, posts one check per claim and hands back to running", async () => {
    const store = await open();
    const posted = await postVerdict(store, undefined, result("refuted"), input);
    expect(posted.warnings).toEqual([]);
    const run = fake!.runs.get(posted.runId!)!;
    expect(run).toMatchObject({ title: "Fix the parser", agent: "claude-code", status: "running" });
    expect(fake!.events).toEqual([
      expect.objectContaining({ kind: "check", data: { claim: "tests pass", verdict: "refuted", evidence: "npm test exited 1", checker: "codex" } }),
    ]);
    const statuses = fake!.requests.flatMap((r) => (r.rpc?.method === "tools/call" ? [(r.rpc.params as { arguments: { status?: string } }).arguments.status] : [])).filter(Boolean);
    expect(statuses).toEqual(["checking", "running"]);
  });

  it("never sets done for a refuted, unproven or skipped result", async () => {
    const store = await open();
    for (const verdict of ["refuted", "unproven", "skipped"] as const) {
      const posted = await postVerdict(store, undefined, result(verdict), input, { status: "done" });
      expect(fake!.runs.get(posted.runId!)!.status).toBe("running");
      expect(posted.warnings.join()).toMatch(/not set to done/);
    }
  });

  it("finishes a verified run when the caller asks, and passes needs_you through", async () => {
    const store = await open();
    const done = await postVerdict(store, undefined, result("verified"), input, { status: "done" });
    expect(fake!.runs.get(done.runId!)).toMatchObject({ status: "done", result: "1 claim verified" });
    const needs = { question: "Still not done. Look?", options: ["yes"], url: null };
    const stuck = await postVerdict(store, undefined, result("refuted"), input, { status: "needs_you", needs });
    expect(fake!.runs.get(stuck.runId!)).toMatchObject({ status: "needs_you", needs });
  });

  it("uses the given run id, and opens a new run if the store has not heard of it", async () => {
    const store = await open();
    const existing = await store.start({ title: "job", agent: "longrun" });
    expect((await postVerdict(store, existing.id, result("verified"), input)).runId).toBe(existing.id);
    // The server names its own runs.
    const posted = await postVerdict(store, undefined, result("verified"), { ...input, run_id: "job-7" });
    expect(posted.warnings).toEqual([]);
    expect(posted.runId).toMatch(/^run_/);
    expect(fake!.runs.get(posted.runId!)).toMatchObject({ title: "Fix the parser" });
  });

  it("turns a dead server into a warning and leaves the result alone", async () => {
    const store = await open({ intercept: (_r, res) => (res.writeHead(500).end(), true) });
    const given = result("refuted");
    const copy = structuredClone(given);
    const posted = await postVerdict(store, undefined, given, input);
    expect(posted.runId).toBeUndefined();
    expect(posted.warnings).toEqual([expect.stringMatching(/run state not posted.*HTTP 500/)]);
    expect(given).toEqual(copy);
  });

  it("works against the local store too, with a progress event when nothing was checked", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const home = mkdtempSync(`${tmpdir()}/ms-post-`);
    closers.push(() => rmSync(home, { recursive: true, force: true }));
    const store = openRunStore({ MARKSCHEME_HOME: home });
    const posted = await postVerdict(store, "from-elsewhere", { ...result("skipped"), claims: [] }, input);
    expect(posted).toEqual({ runId: "from-elsewhere", warnings: [] });
    expect((await store.events("from-elsewhere")).map((e) => e.kind)).toEqual(["progress"]);
    const bad = await postVerdict(store, "../escape", result("verified"), input);
    expect(bad.warnings.join()).toMatch(/run id/);
  });
});
