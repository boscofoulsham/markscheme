import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cmdLoop, governorFor, loopTools } from "../src/loop/index.ts";
import type { CliIo } from "../src/types.ts";

let dir: string;
let env: Record<string, string | undefined>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loop-"));
  env = { MARKSCHEME_HOME: join(dir, "home") };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function run(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const io: CliIo = { env, cwd: dir, stdout: (t) => (out += t), stderr: (t) => (err += t) };
  return { code: await cmdLoop(args, io), out, err };
}
function roundFile(...failures: string[]): string {
  const path = join(dir, `r${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(path, JSON.stringify({ failures: failures.map((text) => ({ text })) }));
  return path;
}
const A = "Missing null check on customer record in src/a.ts line 4";
const B = "Missing null check on customer record in src/b.ts line 9";
const DIAGNOSIS = ["--why", "Callers build the customer object by hand so nothing guarantees it exists", "--change", "Load customers through one checked function", "--kind", "fix_cause"];

describe("markscheme loop", () => {
  it("takes a clean round while a diagnosis is owed, because the loop has converged", async () => {
    await run("record", "--loop", "clean", "--round", roundFile(A));
    expect((await run("record", "--loop", "clean", "--round", roundFile(B))).code).toBe(1);
    expect((await run("record", "--loop", "clean", "--round", roundFile())).code).toBe(0);
  });

  it("records, blocks, refuses further rounds, takes a diagnosis and resets", async () => {
    expect((await run("record", "--loop", "orders", "--round", roundFile(A))).code).toBe(0);
    const blocked = await run("record", "--loop", "orders", "--round", roundFile(B));
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain("loop diagnose --loop orders");

    const refused = await run("record", "--loop", "orders", "--round", roundFile("Something else entirely"), "--json");
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.out)).toMatchObject({ recorded: false, rounds: 2, action: "diagnose" });

    const bad = await run("diagnose", "--loop", "orders", "--why", A, "--change", "Load customers through one checked function", "--kind", "fix_cause");
    expect(bad.code).toBe(1);
    expect((await run("diagnose", "--loop", "orders", ...DIAGNOSIS)).code).toBe(0);
    expect((await run("diagnose", "--loop", "orders", ...DIAGNOSIS)).code).toBe(1);
    expect((await run("check", "--loop", "orders")).code).toBe(0);
    expect((await run("status", "--loop", "orders")).out).toContain("2 rounds");
    expect((await run("reset", "--loop", "orders")).code).toBe(0);
    expect((await run("check", "--loop", "orders")).code).toBe(2);
  });
  it("exits 2 on bad usage and unsafe ids, and writes nothing", async () => {
    for (const args of [[], ["nope"], ["record", "--loop", "../x", "--round", roundFile(A)], ["record", "--loop", "x"], ["diagnose", "--loop", "x"]])
      expect((await run(...args)).code, args.join(" ")).toBe(2);
    const junk = join(dir, "junk.json");
    writeFileSync(junk, "{not json");
    expect((await run("record", "--loop", "x", "--round", junk)).code).toBe(2);
    writeFileSync(junk, JSON.stringify({ failures: "none" }));
    expect((await run("record", "--loop", "x", "--round", junk)).code).toBe(2);
  });
  it("does not treat a damaged store as an empty loop", async () => {
    await run("record", "--loop", "d", "--round", roundFile(A));
    writeFileSync(join(dir, "home", "loops", "d.json"), "{");
    expect((await run("check", "--loop", "d")).code).toBe(2);
    expect((await run("record", "--loop", "d", "--round", roundFile(A))).code).toBe(2);
    expect(readFileSync(join(dir, "home", "loops", "d.json"), "utf8")).toBe("{");
  });
  it("reads a round from stdin", () => {
    const module = new URL("../src/loop/index.ts", import.meta.url).href;
    const code = `const { cmdLoop } = await import(${JSON.stringify(module)}); process.exitCode = await cmdLoop(["record","--loop","s","--round","-"], { env: process.env, cwd: process.cwd(), stdout: (t) => process.stdout.write(t), stderr: (t) => process.stderr.write(t) });`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", code], { input: JSON.stringify({ failures: [] }), env: { ...process.env, ...env }, encoding: "utf8" });
    expect(out).toContain("continue");
  });
});

describe("governorFor", () => {
  const state = (rounds: string[][]) => ({
    app: "claude",
    sessionId: "session ../../1",
    request: "r1",
    repo: dir,
    blocks: rounds.length - 1,
    rounds: rounds.map((failures, i) => ({ at: `2026-03-01T10:0${i}:00Z`, verdict: failures.length ? ("refuted" as const) : ("verified" as const), failures, tokens: 10, ms: 10 })),
  });
  it("diagnoses a claim refuted twice and stops at the third with no diagnosis", () => {
    const governor = governorFor(env);
    expect(governor(state([["all tests pass"]])).action).toBe("continue");
    const second = governor(state([["all tests pass"], ["all tests pass"]]));
    expect(second.action).toBe("diagnose");
    expect(second.message).toContain("loop diagnose --loop hook-claude-");
    expect(governor(state([["all tests pass"], ["all tests pass"], ["all tests pass"]])).action).toBe("stop");
    expect(readdirSync(join(dir, "home", "loops"))).toHaveLength(1);
  });
  it("prints a command that runs as it stands, in a shell that knows nothing of the hook's home", () => {
    const governor = governorFor({ MARKSCHEME_HOME: join(dir, "it's home") });
    governor(state([["all tests pass"]]));
    const { message } = governor(state([["all tests pass"], ["all tests pass"]]));
    expect(message).toContain("loop_check");
    const line = message.split("\n").find((l) => l.includes("loop diagnose")) as string;
    const command = line
      .replace('--why "..."', '--why "The suite was never run after the last edit"')
      .replace('--change "..."', '--change "Run the suite from a script before handing back"')
      .replace(/--kind .*/, "--kind fix_cause");
    expect(execFileSync("bash", ["-c", command], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, MARKSCHEME_HOME: join(dir, "other") }, encoding: "utf8" })).toContain("continue");
  });
  it("sees a diagnosis recorded between checks", async () => {
    const governor = governorFor(env);
    governor(state([["all tests pass"]]));
    const message = governor(state([["all tests pass"], ["all tests pass"]])).message;
    const id = /--loop (hook-claude-[0-9a-f]+)/.exec(message)?.[1] as string;
    expect((await run("diagnose", "--loop", id, "--why", "The suite was never run after the last edit", "--change", "Run the suite from a script before handing back", "--kind", "fix_cause")).code).toBe(0);
    expect(governor(state([["all tests pass"], ["all tests pass"], ["all tests pass"]])).action).toBe("redesign");
  });
});

describe("loop_check tool", () => {
  it("records rounds and diagnoses and returns the decision", async () => {
    const tool = loopTools[0];
    expect(tool?.name).toBe("loop_check");
    const ctx = { env, cwd: dir, signal: new AbortController().signal, progress: () => {} };
    await tool?.call({ loop: "m", round: { failures: [{ text: A }] } }, ctx);
    const second = await tool?.call({ loop: "m", round: { failures: [{ text: B }] } }, ctx);
    expect(second?.structured).toMatchObject({ action: "diagnose", recorded: true });
    expect(second?.text).toContain(`--home ${join(dir, "home")}`);
    const third = await tool?.call({ loop: "m", diagnosis: { why: "Callers build the customer by hand so nothing guarantees it", change: "Load customers through one checked function", kind: "fix_cause" } }, ctx);
    expect(third?.structured).toMatchObject({ action: "continue" });
    expect((await tool?.call({ loop: "../bad" }, ctx))?.isError).toBe(true);
  });
});
