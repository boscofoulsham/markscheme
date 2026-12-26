// The tools against the real done check, with a fake agent in place of any lab's CLI.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
