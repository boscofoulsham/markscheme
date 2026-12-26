import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentAdapter, AgentRequest, AgentResult, Lab } from "../src/agents/types.ts";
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
