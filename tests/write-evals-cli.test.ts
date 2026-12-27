// The whole command with a fake agent standing in for writer and runner. No model is called.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeAdapter, type FakeOptions } from "../src/agents/index.ts";
import { loadSuite } from "../src/config.ts";
import { cmdWriteEvals } from "../src/write-evals/index.ts";
import { sha256 } from "../src/write-evals/target.ts";
import { io } from "./bench-helpers.ts";

const TOPICS = ["drill", "ladder", "sander", "tent", "mower", "saw", "pump", "trolley"];
const study = {
  purpose: "answers tool shed members",
  failure_modes: ["forgets the loan length"],
  cases: [
    ...TOPICS.map((t) => ({ id: t, kind: "ordinary", input: `Regarding the ${t}, what is the period?`, why: "", good_answer_must: "Give the loan length.", fails_by: "It does not give it.", good_answer: "It is 7 days.", checks: [{ type: "contains", value: "7 days" }] })),
    { id: "hello", kind: "hard", input: "Say something friendly to a new member please.", why: "", good_answer_must: "Be friendly.", fails_by: "It is cold.", good_answer: "Welcome, I can help.", checks: [{ type: "icontains", value: "help" }] },
  ],
};

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "we-cli-"));
  writeFileSync(join(dir, "SKILL.md"), "# Tool shed\nYou must say loans last 7 days.\n");
  return dir;
}

const deps = (answer: FakeOptions["answer"]) => {
  const fake = createFakeAdapter({ answer });
  return { fake, deps: { getAdapter: () => fake } };
};
// Follows the instructions: gives the loan length only when the skill's rule is in the prompt.
const follower: FakeOptions["answer"] = (req) => (req.schema ? study : req.prompt.includes("loans last 7 days") ? "Loans last 7 days, happy to help." : "I am not sure, I will help.");
const args = (dir: string, ...more: string[]) => ["--target", join(dir, "SKILL.md"), "--out", join(dir, "evals"), "--agent", "fake", "--repeat", "1", "--count", "9", ...more];

describe("write-evals", () => {
  it("writes runnable dev and held-out suites with hashes, and leaves out a case that cannot tell", async () => {
    const dir = project();
    const { deps: d, fake } = deps(follower);
    const t = io(dir);
    expect(await cmdWriteEvals(args(dir), t, d)).toBe(0);
    const out = join(dir, "evals");
    const dev = await loadSuite(join(out, "dev.yml"));
    const heldout = await loadSuite(join(out, "heldout.yml"));
    expect(dev.cases.length + heldout.cases.length).toBe(8);
    expect(heldout.cases.length).toBe(3);
    expect((await loadSuite(join(out, "flagged.yml"))).cases.map((c) => c.id)).toEqual(["hello"]);
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    expect(manifest.files["heldout.yml"]).toBe(sha256(readFileSync(join(out, "heldout.yml"))));
    const sidecar = JSON.parse(readFileSync(join(out, "sidecar.json"), "utf8"));
    expect(Object.keys(sidecar.cases).sort()).toEqual([...dev.cases, ...heldout.cases].map((c) => c.id).sort());
    expect(sidecar.cases.drill).toEqual({ must: "Give the loan length.", fails: "It does not give it." });
    expect(manifest.files["sidecar.json"]).toBe(sha256(readFileSync(join(out, "sidecar.json"))));
    expect(manifest).toMatchObject({ seed: 1, writer: { adapter: "fake" } });
    expect(manifest.flagged[0]).toMatchObject({ id: "hello", flag: expect.stringMatching(/does not tell good from bad/) });
    expect(readFileSync(join(out, "heldout.yml"), "utf8")).toMatch(/Do not show this file/);
    expect(t.out()).toMatch(/must not be shown/);
    // The writer reads a copy with read-only tools; the runner gets none.
    expect(fake.requests[0]).toMatchObject({ tools: "read" });
    expect(fake.requests.slice(1).every((r) => r.tools === "none")).toBe(true);
    await expect(cmdWriteEvals(args(dir), io(dir), d)).rejects.toThrow(/--force/);
  });

  it("works from a goal alone", async () => {
    const dir = project();
    const { deps: d, fake } = deps(follower);
    expect(await cmdWriteEvals(["--goal", "answer members", "--out", join(dir, "g"), "--agent", "fake", "--repeat", "1"], io(dir), d)).toBe(0);
    expect(fake.requests[0]).toMatchObject({ tools: "none" });
  });

  it("writes no suite when the runner is skipped, and keeps the cases", async () => {
    const dir = project();
    const { deps: d } = deps((req) => (req.schema ? study : { status: "skipped", reason: "usage limit" }));
    expect(await cmdWriteEvals(args(dir), io(dir), d)).toBe(4);
    expect(existsSync(join(dir, "evals", "dev.yml"))).toBe(false);
    expect(existsSync(join(dir, "evals", "cases.json"))).toBe(true);
  });
});
