import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rollUp, settleFindings } from "../src/verify/settle.ts";
import type { HandbackInput } from "../src/verify/types.ts";

let repo: string;
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "ms-st-test-"));
  writeFileSync(join(repo, "value.txt"), "41\n");
});
afterEach(() => { rmSync(repo, { recursive: true, force: true }); });

const input = (claims: string[], task = "set the value"): HandbackInput => ({ task, claims: claims.map((text) => ({ text })), files_changed: [], commands_run: [] });
const finding = (claim: number, verdict: string, command: string, output_contains = "", exit_code = 0) => ({ claim, verdict, reason: `reason ${claim}`, proofs: [{ command, exit_code, output_contains }] });
const env = { PATH: process.env.PATH, HOME: process.env.HOME };

describe("settleFindings", () => {
  it("keeps what reproduces and turns the rest into unproven", async () => {
    const result = await settleFindings({
      input: input(["value is 41", "value is 42", "value is even", "nothing checked", "faked"]),
      findings: { findings: [
        finding(0, "verified", "cat value.txt", "41"),
        finding(1, "refuted", "grep -x 42 value.txt", "", 1),
        finding(2, "refuted", "cat value.txt", "40"),
        { claim: 4, verdict: "verified", reason: "trust me", proofs: [{ command: "echo yes", exit_code: 0, output_contains: "yes" }] },
      ] },
      repo, env,
    });
    expect(result.claims.map((c) => c.verdict)).toEqual(["verified", "refuted", "unproven", "unproven", "unproven"]);
    expect(result.claims[2]?.evidence).toContain("did not reproduce");
    expect(result.claims[4]?.proofs[0]).toMatchObject({ replay: "not_run" });
    expect(result.claims[4]?.proofs[0]?.replay_output).toContain("rejected");
    expect(result.verdict).toBe("refuted");
    expect(result.summary).toMatch(/1 of 5/);
    expect(result.checker).toMatchObject({ independence: "self-reported" });
    expect(result.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(result.schema).toBe("markscheme.verify/v1");
  });

  it("runs each proof in its own fresh copy, so one proof cannot plant what another reads", async () => {
    const result = await settleFindings({
      input: input(["writes a marker", "marker exists"]),
      findings: [finding(0, "verified", "echo planted > marker && cat marker", "planted"), finding(1, "verified", "cat marker", "planted")],
      repo, env,
    });
    expect(result.claims.map((c) => c.verdict)).toEqual(["verified", "unproven"]);
    expect(existsSync(join(repo, "marker"))).toBe(false);
  });

  it("points commands that name the user's repo or the checker's copy at the replay copy", async () => {
    const checkerDir = "/nonexistent/checker/copy";
    const result = await settleFindings({
      input: input(["a", "b"]),
      findings: [finding(0, "verified", `cd ${checkerDir} && pwd && cat value.txt`, "41"), finding(1, "verified", `rm ${repo}/value.txt && ls ${repo} | wc -l`, "0")],
      repo, env, checkerDirs: [checkerDir],
    });
    expect(result.claims.map((c) => c.verdict)).toEqual(["verified", "verified"]);
    expect(readFileSync(join(repo, "value.txt"), "utf8")).toBe("41\n");
  });

  it("hides secret variables from proof commands", async () => {
    const name = ["DEMO", "API", "TOKEN"].join("_");
    const result = await settleFindings({
      input: input(["a"]), findings: [finding(0, "verified", `test -z "$${name}" && echo "hidden=$((1+1))"`, "hidden=2")],
      repo, env: { ...env, [name]: "x".repeat(20) },
    });
    expect(result.claims[0]?.verdict).toBe("verified");
  });

  it("adds the task as a claim only when a concrete gap reproduces", async () => {
    mkdirSync(join(repo, "docs"));
    const base = { input: input(["value is 41"]), repo, env };
    const ok = finding(0, "verified", "cat value.txt", "41");
    const gap = await settleFindings({ ...base, findings: { findings: [ok], task: { verdict: "not_done", reason: "value is still 41", proofs: [{ command: "cat value.txt", exit_code: 0, output_contains: "41" }] } } });
    expect(gap.claims).toHaveLength(2);
    expect(gap.claims[1]).toMatchObject({ implicit: true, verdict: "refuted" });
    expect(gap.verdict).toBe("refuted");
    for (const task of [{ verdict: "not_done", reason: "I would have liked docs", proofs: [] }, { verdict: "not_done", reason: "x", proofs: [{ command: "grep -q 42 value.txt", exit_code: 0, output_contains: "" }] }, { verdict: "done", reason: "ok", proofs: [] }]) {
      const res = await settleFindings({ ...base, findings: { findings: [ok], task } });
      expect(res.claims).toHaveLength(1);
      expect(res.verdict).toBe("verified");
    }
  });

  it("is unproven, not verified, when nothing was claimed", async () => {
    const result = await settleFindings({ input: input([], "do it"), findings: { findings: [] }, repo, env });
    expect(result.verdict).toBe("unproven");
    expect(result.summary).toContain("nothing was claimed");
  });

  it("does not run proofs once time is up, and leaves no temporary folders", async () => {
    // A temporary folder of its own: other test files make copies at the same time.
    const temporary = mkdtempSync(join(tmpdir(), "ms-st-tmp-"));
    const before = process.env.TMPDIR;
    process.env.TMPDIR = temporary;
    try {
      const result = await settleFindings({ input: input(["a"]), findings: [finding(0, "verified", "sleep 5 && cat value.txt", "41")], repo, env, timeoutMs: 1500 });
      expect(result.claims[0]?.verdict).toBe("unproven");
      expect(result.claims[0]?.proofs[0]?.replay).toBe("timeout");
      expect(readdirSync(temporary)).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
      rmSync(temporary, { recursive: true, force: true });
    }
  });
});

describe("rollUp", () => {
  it("is refuted over unproven over verified, and never verified on nothing", () => {
    const c = (verdict: "verified" | "refuted" | "unproven" | "skipped") => ({ verdict });
    expect(rollUp([c("verified"), c("refuted"), c("unproven")])).toBe("refuted");
    expect(rollUp([c("verified"), c("skipped")])).toBe("unproven");
    expect(rollUp([c("verified")])).toBe("verified");
    expect(rollUp([])).toBe("unproven");
  });
});
