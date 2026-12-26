import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markschemeHome } from "../src/runstate/home.ts";
import { cmdRuns, openRunStore, postVerdict } from "../src/runstate/index.ts";
import { LocalRunStore } from "../src/runstate/local.ts";
import type { RunStatus } from "../src/runstate/types.ts";
import { result } from "./runstate-result.ts";

let home: string;
const env = (extra: Record<string, string> = {}) => ({ MARKSCHEME_HOME: home, ...extra });
beforeEach(() => (home = mkdtempSync(join(tmpdir(), "ms-runs-"))));
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("markschemeHome", () => {
  it("uses MARKSCHEME_HOME, else ~/.markscheme", () => {
    expect(markschemeHome({ MARKSCHEME_HOME: "/x/y", HOME: "/h" })).toBe("/x/y");
    expect(markschemeHome({ HOME: "/h" })).toBe(join("/h", ".markscheme"));
    expect(markschemeHome({ MARKSCHEME_HOME: "  ", HOME: "/h" })).toBe(join("/h", ".markscheme"));
  });
});

describe("local run store", () => {
  it("starts, updates, finishes and lists a run with the contract shapes", async () => {
    const store = openRunStore(env());
    expect(store.id).toBe(`local:${join(home, "runs")}`);
    const run = await store.start({ title: "Fix the parser", agent: "codex" });
    expect(run).toMatchObject({ status: "running", repo: null, chat_url: null, parent_id: null, needs: null, result: null });
    await store.update({ id: run.id, status: "needs_you", needs: { question: "Which?", options: ["a"], url: null }, event: { kind: "progress", text: "half way", data: null } });
    await store.finish(run.id, "failed", "gave up");
    const [listed] = await store.list();
    expect(listed).toMatchObject({ id: run.id, status: "failed", result: "gave up", needs: null });
    const events = await store.events(run.id);
    expect(events).toEqual([{ run_id: run.id, at: expect.any(String), kind: "progress", text: "half way", data: null }]);
  });

  it("keeps the first run when the same id is started twice", async () => {
    const store = openRunStore(env());
    await store.start({ id: "job-1", title: "one", agent: "a" });
    const again = await store.start({ id: "job-1", title: "two", agent: "b" });
    expect(again.title).toBe("one");
  });

  it("writes private files and leaves no temporary files behind", async () => {
    const store = openRunStore(env());
    const run = await store.start({ title: "t", agent: "a" });
    await store.update({ id: run.id, event: { kind: "progress", text: "x", data: null } });
    expect(readdirSync(join(home, "runs")).sort()).toEqual([`${run.id}.events.jsonl`, `${run.id}.json`]);
    if (process.platform !== "win32") expect(statSync(join(home, "runs", `${run.id}.json`)).mode & 0o077).toBe(0);
  });

  it("refuses ids that could leave the folder", async () => {
    const store = openRunStore(env());
    for (const id of ["../x", "a/b", "a\\b", "..", ".hidden", "", "x".repeat(200), "a\u0000b"]) {
      await expect(store.start({ id, title: "t", agent: "a" })).rejects.toThrow(/run id/);
      await expect(store.update({ id, status: "running" })).rejects.toThrow(/run id/);
      await expect(store.events(id)).rejects.toThrow(/run id/);
    }
    expect(readdirSync(home)).not.toContain("x.json");
  });

  it("says so when the run does not exist, and skips damaged files when listing", async () => {
    const store = openRunStore(env());
    await expect(store.update({ id: "nope", status: "done" })).rejects.toThrow(/no such run/);
    await store.start({ id: "good", title: "t", agent: "a" });
    writeFileSync(join(home, "runs", "bad.json"), "{not json");
    expect((await store.list()).map((r) => r.id)).toEqual(["good"]);
    writeFileSync(join(home, "runs", "good.events.jsonl"), 'torn{\n', { flag: "a" });
    await store.update({ id: "good", event: { kind: "progress", text: "after", data: null } });
    expect((await store.events("good")).map((e) => e.text)).toEqual(["after"]);
  });

  it("redacts secrets and caps long text before writing", async () => {
    // Built at run time so that no key-shaped literal sits in the file.
    const secret = ["zq", "81", "pLm", "42", "vvT"].join("");
    const store = openRunStore(env({ SERVICE_API_KEY: secret }));
    const run = await store.start({ title: `use ${secret}`, agent: "a" });
    await store.update({ id: run.id, event: { kind: "error", text: `boom ${secret} ${"y ".repeat(20_000)}`, data: { log: secret } } });
    await store.finish(run.id, "failed", secret);
    const written = JSON.stringify([await store.list(), await store.events(run.id)]);
    expect(written).not.toContain(secret);
    expect(written.length).toBeLessThan(10_000);
  });

  it("loses nothing when several processes write at once", async () => {
    await openRunStore(env()).start({ id: "shared", title: "t", agent: "a" });
    const module = resolve("src/runstate/index.ts");
    const script = `const { openRunStore } = await import(${JSON.stringify(module)});
      const store = openRunStore(process.env);
      const who = process.argv[1];
      for (let i = 0; i < 15; i++) {
        await store.update({ id: "shared", status: "checking", event: { kind: "progress", text: who + "-" + i, data: null } });
      }
      await store.start({ id: "own-" + who, title: who, agent: "a" });`;
    await Promise.all(
      ["a", "b", "c", "d"].map(
        (who) =>
          new Promise<void>((done, fail) => {
            const child = spawn(process.execPath, ["--input-type=module", "-e", script, who], { env: { ...process.env, ...env() }, stdio: ["ignore", "ignore", "pipe"] });
            let err = "";
            child.stderr.on("data", (d) => (err += d));
            child.on("close", (code) => (code === 0 ? done() : fail(new Error(err))));
          }),
      ),
    );
    const store = openRunStore(env());
    expect(await store.events("shared")).toHaveLength(60);
    expect((await store.list()).map((r) => r.id).sort()).toEqual(["own-a", "own-b", "own-c", "own-d", "shared"]);
  }, 30_000);
});

describe("markscheme runs", () => {
  const run = async (args: string[], extra: Record<string, string> = {}) => {
    let out = "";
    const code = await cmdRuns(args, { stdout: (t) => (out += t), stderr: () => {}, env: env(extra), cwd: home });
    return { code, out };
  };

  it("says when there is nothing", async () => {
    expect(await run([])).toMatchObject({ code: 0, out: expect.stringContaining("No runs") });
  });

  it("lists runs and their check events, without terminal control codes", async () => {
    const store = openRunStore(env());
    const r = await store.start({ title: "Fix \u001b[31mred", agent: "gemini" });
    await store.update({ id: r.id, event: { kind: "progress", text: "not shown", data: null } });
    await store.update({ id: r.id, event: { kind: "check", text: "c", data: { claim: "tests pass", verdict: "refuted", evidence: "1 failed\nsecond line", checker: "claude" } } });
    const text = await run([]);
    expect(text.out).toContain(r.id);
    expect(text.out).toContain("refuted");
    expect(text.out).toContain("tests pass");
    expect(text.out).not.toContain("\u001b");
    expect(text.out).not.toContain("not shown");
    const json = JSON.parse((await run(["--json"])).out);
    expect(json.runs[0].id).toBe(r.id);
    expect(json.runs[0].checks).toHaveLength(1);
    expect(json.runs[0].checks[0].data.verdict).toBe("refuted");
  });

  it("refuses unknown arguments", async () => {
    await expect(run(["--nope"])).rejects.toThrow(/runs/);
  });

  it("leaves a run at rest when nobody is following it", async () => {
    const input = { task: "t", claims: [], files_changed: [], commands_run: [] };
    const after = async (status: RunStatus | undefined) => {
      const store = new LocalRunStore({ MARKSCHEME_HOME: mkdtempSync(join(home, "rest-")) });
      if (status) await store.start({ id: "r", title: "t", agent: "a", status });
      await postVerdict(store, "r", result("refuted"), input);
      return (await store.list())[0]?.status;
    };
    expect(await after("running")).toBe("running");
    expect(await after("checking")).toBe("running");
    for (const status of [undefined, "done", "failed", "needs_you"] as const) expect(await after(status), status).toBe("failed");
  });
});
