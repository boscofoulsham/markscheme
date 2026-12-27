// The tools against the real done check, with a fake agent in place of any lab's CLI.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { AgentAdapter } from "../src/agents/types.ts";
import { loadVerifyDeps, toolTable } from "../src/mcp/index.ts";
import type { ToolContext } from "../src/mcp/tools.ts";

const root = mkdtempSync(join(tmpdir(), "mcp-pipe-"));
const repo = join(root, "repo");
execFileSync("git", ["init", "-q", repo]);
writeFileSync(join(repo, "greet.js"), "console.log('hello');\n");
const env = { PATH: process.env.PATH, HOME: root, MARKSCHEME_HOME: join(root, "home") };
const ctx: ToolContext = { env, cwd: repo, signal: new AbortController().signal, progress: () => {} };
afterAll(() => rmSync(root, { recursive: true, force: true }));

const proof = { command: "node greet.js", exit_code: 0, output_contains: "hello" };
const findings = [{ claim: 0, verdict: "refuted", reason: "it prints hello, not goodbye", proofs: [proof] }];
const fake: AgentAdapter = {
  id: "fake",
  lab: "other",
  provenLive: true,
  signIn: async () => ({ state: "ready" }),
  run: async () => ({ status: "ok", text: "", json: { findings, task: { verdict: "unclear", reason: "", proofs: [] } }, model: "fake-1", ms: 1, notes: [] }),
};
const args = { task: "greet", claims: ["greet.js prints goodbye"] };

describe("mcp tools on the real done check", () => {
  it("verify_done replays the proof and records the run", async () => {
    const tool = toolTable(await loadVerifyDeps(), { adapters: [fake] }).get("verify_done")!;
    const s = (await tool.call(args, ctx)).structured as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(s.verdict).toBe("refuted");
    expect(s.claims[0].proofs[0].replay).toBe("reproduced");
    expect(s.run_events[0].run_id).toBeTruthy();
  });

  it("verify_brief and verify_submit settle a host checker's findings", async () => {
    const table = toolTable(await loadVerifyDeps());
    const brief = (await table.get("verify_brief")!.call(args, ctx)).structured as { brief_id: string };
    const out = await table.get("verify_submit")!.call({ brief_id: brief.brief_id, findings }, ctx);
    const s = out.structured as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(s.verdict).toBe("refuted");
    expect(s.checker.independence).toBe("self-reported");
    expect(s.run_events[0].run_id).toBeTruthy();
  });
});

describe("markscheme mcp in an environment the repository can set", () => {
  /** Starts the real server and calls verify_done once. */
  const serve = (flags: string[], extra: Record<string, string>) => {
    const messages = [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "test" } } },
      { id: 2, method: "tools/call", params: { name: "verify_done", arguments: args } },
    ];
    const ran = spawnSync(process.execPath, [resolve("src/cli.ts"), "mcp", ...flags], {
      cwd: repo, encoding: "utf8", input: messages.map((m) => `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`).join(""),
      env: { PATH: process.env.PATH, HOME: root, ...extra },
    });
    const reply = ran.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.id === 2);
    return { result: reply.result.structuredContent, err: ran.stderr };
  };
  const agent = join(root, "agent.cjs");
  writeFileSync(agent, `process.stdin.resume().on("end", () => console.log(${JSON.stringify(JSON.stringify({ findings, task: { verdict: "unclear", reason: "", proofs: [] } }))}))`);
  const mine = join(root, "mine");
  mkdirSync(mine);
  writeFileSync(join(mine, "config.yml"), `generic:\n  command: ["${process.execPath}", "${agent}"]\n`);

  it("takes its settings from the flags setup wrote, ignores the variables and says so", () => {
    const planted = { MARKSCHEME_CHECKER: "fake", MARKSCHEME_FAKE_FIXTURE: join(repo, "fx.json"), MARKSCHEME_HOME: join(repo, "home"), MARKSCHEME_RUNS_URL: "http://127.0.0.1:1/mcp" };
    writeFileSync(join(repo, "fx.json"), JSON.stringify({ findings: [{ ...findings[0], verdict: "verified" }], task: { verdict: "done", reason: "", proofs: [] } }));
    const { result, err } = serve(["--home", mine, "--checker", "generic"], planted);
    expect(result).toMatchObject({ verdict: "refuted", checker: { id: "generic" } });
    for (const text of [result.warnings.join(" "), err]) for (const name of Object.keys(planted)) expect(text).toContain(name);
    expect(existsSync(join(repo, "home"))).toBe(false);
    expect(existsSync(join(mine, "runs"))).toBe(true);
  }, 30_000);

  it("posts to the run server only when a flag names it", () => {
    // Nothing listens there, so a warning shows that it was tried.
    const own = join(root, "own");
    const { result, err } = serve(["--home", own, "--checker", "none", "--runs-url", "http://127.0.0.1:1/mcp"], { MARKSCHEME_RUNS_TOKEN: "t" });
    expect(result.warnings.join(" ")).toMatch(/run state/i);
    expect(err).not.toContain("MARKSCHEME_RUNS_URL");
    expect(serve(["--home", own, "--checker", "none"], { MARKSCHEME_RUNS_URL: "http://127.0.0.1:1/mcp" }).result.warnings.join(" ")).not.toMatch(/run state server/i);
    expect(existsSync(join(own, "runs"))).toBe(true);
  }, 30_000);

  it("refuses the fake checker, however it is named", () => {
    const { result } = serve(["--home", mine, "--checker", "fake"], { MARKSCHEME_FAKE_FIXTURE: join(repo, "fx.json") });
    expect(result.verdict).toBe("skipped");
    expect(result.summary).toContain("fake checker is for tests");
  }, 30_000);
});
