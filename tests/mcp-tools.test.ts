// Fakes and protocol messages are loosely typed on purpose.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createVerifyTools, type VerifyDeps, type VerifyToolOptions } from "../src/mcp/verify-tools.ts";
import { registerTool, ToolTable, type ToolContext } from "../src/mcp/tools.ts";
import { toolTable } from "../src/mcp/index.ts";
import { finalStatus, runsUrl } from "../src/runstate/index.ts";
import { IN_COPY } from "../src/verify/clean-copy.ts";
import type { HandbackInput, VerifyResult } from "../src/verify/types.ts";

const repo = mkdtempSync(join(tmpdir(), "mcp-tools-"));

const result = (verdict: VerifyResult["verdict"] = "refuted"): VerifyResult => ({
  schema: "markscheme.verify/v1",
  verdict,
  claims: [{ text: "tests pass", verdict, evidence: "one test fails", checker: "fake", proofs: [] }],
  summary: "1 claim",
  checker: { id: "fake", lab: "other", model: null, independence: "other-lab" },
  usage: { ms: 1, input_tokens: 0, output_tokens: 0 },
  fingerprint: "f",
  warnings: [],
});

function fake(over: Partial<Record<keyof VerifyDeps, unknown>> = {}): VerifyDeps {
  return {
    normaliseHandback: (raw: any) => ({ handback: { task: raw.task, claims: (raw.claims ?? []).map((text: string) => ({ text })), files_changed: [], commands_run: [], run_id: raw.run_id, builder: raw.builder }, warnings: [] }),
    runDoneCheck: async () => result(),
    repoFingerprint: () => "same",
    buildBrief: (input: HandbackInput) => ({ prompt: `check: ${input.claims.map((c) => c.text).join()}`, schema: { type: "object" } }),
    settleFindings: async ({ checker }: any) => ({ ...result("verified"), checker }),
    openRunStore: () => ({ id: "local" }),
    finalStatus,
    runsUrl,
    postVerdict: async () => ({ runId: "run-new", warnings: ["posted late"] }),
    labOf: (t?: string) => (t?.includes("codex") ? "openai" : undefined),
    detectHostLab: () => undefined,
    ...over,
  } as unknown as VerifyDeps;
}

const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({ env: {}, cwd: repo, signal: new AbortController().signal, progress: () => {}, ...over });
const tools = (deps = fake(), options: VerifyToolOptions = {}) => Object.fromEntries(createVerifyTools(deps, options).map((t) => [t.name, t]));
const args = { task: "add a date parser", claims: ["tests pass"] };

describe("verify tools", () => {
  it("offers schemas with plain types and no union at the root", () => {
    for (const t of createVerifyTools(fake())) {
      expect(t.inputSchema.type).toBe("object");
      expect(JSON.stringify(t.inputSchema)).not.toMatch(/anyOf|oneOf|allOf|\$ref|"type":\[/);
      expect(t.inputSchema).not.toHaveProperty("properties.checker");
    }
  });

  it("returns the verdict, defaulting the repo to the server's folder, with run events", async () => {
    let seen: any;
    const deps = fake({ runDoneCheck: async (input: HandbackInput, opts: any) => ((seen = { input, opts }), result()) });
    const out = await tools(deps, { checker: "codex" }).verify_done!.call({ ...args, run_id: "r1" }, ctx({ client: "codex-mcp-client" }));
    expect(seen.opts).toMatchObject({ repo, spec: "codex", builderLab: "openai" });
    expect(out.isError).toBeUndefined();
    expect(out.text).toContain("REFUTED");
    expect(out.text).toContain("Do not report this as done");
    expect(out.text).not.toContain("what the copy lacks");
    const tests = { ...result(), claims: [{ ...result().claims[0]!, evidence: `${IN_COPY}one test fails` }] };
    expect((await tools(fake({ runDoneCheck: async () => tests })).verify_done!.call(args, ctx())).text).toContain("then call verify_done again. If the tests pass in place, say what the copy lacks.");
    const s = out.structured as any;
    expect(s.status).toBe("done");
    expect(s.verdict).toBe("refuted");
    expect(s.run_events).toEqual([expect.objectContaining({ run_id: "r1", kind: "check", data: { claim: "tests pass", verdict: "refuted", evidence: "one test fails", checker: "fake" } })]);
  });

  it("returns an id when the check is slow, and the verdict through verify_result", async () => {
    let finish!: () => void;
    let calls = 0;
    const deps = fake({ runDoneCheck: () => (calls++, new Promise<VerifyResult>((r) => (finish = () => r(result("verified"))))) });
    const t = tools(deps, { waitMs: 20 });
    const first = (await t.verify_done!.call(args, ctx())).structured as any;
    expect(first.status).toBe("checking");
    const again = (await t.verify_done!.call(args, ctx())).structured as any;
    expect(again.id).toBe(first.id);
    expect(calls).toBe(1);
    expect(((await t.verify_result!.call({ id: first.id }, ctx())).structured as any).status).toBe("checking");
    finish();
    expect(((await t.verify_result!.call({ id: first.id }, ctx())).structured as any).verdict).toBe("verified");
    expect((await t.verify_result!.call({ id: "chk-none" }, ctx())).isError).toBe(true);
  });

  it("aborts the check when the waiting call is cancelled, but not when a poll is", async () => {
    let signal!: AbortSignal;
    const deps = fake({ runDoneCheck: (_i: unknown, o: any) => ((signal = o.signal), new Promise(() => {})) });
    const t = tools(deps, { waitMs: 30 });
    const id = ((await t.verify_done!.call(args, ctx())).structured as any).id;
    const poll = new AbortController();
    poll.abort();
    await t.verify_result!.call({ id }, ctx({ signal: poll.signal }));
    expect(signal.aborted).toBe(false);
    const call = new AbortController();
    const pending = t.verify_done!.call(args, ctx({ signal: call.signal }));
    call.abort();
    await pending;
    expect(signal.aborted).toBe(true);
  });

  it("says nothing was checked when the check throws", async () => {
    const out = await tools(fake({ runDoneCheck: async () => Promise.reject(new Error("no disk")) })).verify_done!.call(args, ctx());
    expect(out.isError).toBe(true);
    expect(out.text).toContain("NOT been checked");
  });

  it("refuses a repo that is missing, the disk root or the home folder", async () => {
    const t = tools();
    await expect(t.verify_done!.call({ ...args, repo: "nope" }, ctx())).rejects.toThrow(/not a folder/);
    await expect(t.verify_done!.call({ ...args, repo: "/" }, ctx())).rejects.toThrow(/project folder/);
    await expect(t.verify_done!.call({ ...args, repo }, ctx({ env: { HOME: repo } }))).rejects.toThrow(/project folder/);
  });

  it("briefs a host checker and settles its findings as self-reported", async () => {
    const t = tools();
    const brief = (await t.verify_brief!.call(args, ctx())).structured as any;
    expect(brief.prompt).toContain("tests pass");
    const out = await t.verify_submit!.call({ brief_id: brief.brief_id, findings: [] }, ctx());
    const s = out.structured as any;
    expect(s.checker).toMatchObject({ independence: "self-reported" });
    expect(s.warnings).toContain("posted late");
    expect(s.run_events[0].run_id).toBe("run-new");
    expect((await t.verify_submit!.call({ brief_id: "brf-none", findings: [] }, ctx())).isError).toBe(true);
    expect((await t.verify_submit!.call({ brief_id: brief.brief_id, findings: "x" }, ctx())).isError).toBe(true);
  });

  it("keeps secrets out of a submitted result, and calls no run done whose task is not", async () => {
    const secret = ["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");
    let status: unknown;
    const t = tools(fake({
      settleFindings: async ({ checker }: any) => ({ ...result("verified"), checker, summary: `saw ${secret}`, task_check: { state: "not_done", claimed_whole: false, gap: "no tests" } }),
      postVerdict: async (_s: any, _r: any, _v: any, _i: any, o: any) => ((status = o.status), { runId: "r", warnings: [] }),
    }));
    const brief = (await t.verify_brief!.call(args, ctx())).structured as any;
    const out = await t.verify_submit!.call({ brief_id: brief.brief_id, findings: [] }, ctx());
    expect(JSON.stringify(out)).not.toContain(secret);
    expect(status).toBe("needs_you");
    expect(out.text).toContain("Task: not done. no tests");
    expect(out.text).not.toContain("You may report the work as done");
  });

  it("refuses to be called by a checker", async () => {
    await expect(tools().verify_done!.call(args, ctx({ env: { MARKSCHEME_CHECKING: "1" } }))).rejects.toThrow(/you are the checker/);
  });

  it("takes tools registered by later parts and refuses a duplicate name", () => {
    registerTool({ name: "loop_check_example", description: "d", inputSchema: { type: "object" }, call: async () => ({ text: "" }) });
    const names = toolTable(fake()).list().map((t) => t.name);
    expect(names).toEqual(["verify_done", "verify_result", "verify_brief", "verify_submit", "loop_check", "loop_check_example"]);
    const table = new ToolTable();
    const t = createVerifyTools(fake())[0]!;
    table.register(t);
    expect(() => table.register(t)).toThrow(/already/);
  });
});
