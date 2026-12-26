import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderResult } from "../src/verify/index.ts";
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

  describe("task_check", () => {
    const gapTask = (claimed_whole?: boolean) => ({ verdict: "not_done", reason: "value is still 41", proofs: [{ command: "cat value.txt", exit_code: 0, output_contains: "41" }], ...(claimed_whole === undefined ? {} : { claimed_whole }) });
    const settle = (task: unknown, finalMessage: string | undefined, claims = ["value is 41"], stated = "set the value to 42") =>
      settleFindings({
        input: input([], stated), repo, env,
        findings: { claims: claims.map((text, number) => ({ number, text })), findings: claims.map((_, i) => finding(i, "verified", "cat value.txt", "41")), task },
        ...(finalMessage === undefined ? {} : { finalMessage }),
      });

    it("counts a gap against the verdict when the message claimed the whole task", async () => {
      const result = await settle(gapTask(true), "All done.");
      expect(result.verdict).toBe("refuted");
      expect(result.claims.at(-1)).toMatchObject({ implicit: true, verdict: "refuted" });
      expect(result.task_check).toEqual({ state: "not_done", claimed_whole: true, gap: "value is still 41" });
    });

    it("leaves the verdict of the claims that were made when the message was open about the rest", async () => {
      const result = await settle(gapTask(false), "I checked the value. I have not set it yet.");
      expect(result.verdict).toBe("verified");
      expect(result.claims.map((c) => c.verdict)).toEqual(["verified"]);
      expect(result.task_check).toEqual({ state: "not_done", claimed_whole: false, gap: "value is still 41" });
      expect(result.summary).toContain("The task itself is not finished");
      const nothing = await settle(gapTask(false), "Not started.", []);
      expect([nothing.verdict, nothing.claims.length]).toEqual(["unproven", 0]);
    });

    it("does not let a bare \"Finished.\" through when the check could not confirm it", async () => {
      const settleBare = (task: object) => settle(task, "Finished.", []);
      // Seen live: the checker's proof ended in a clean-up, which hid the exit code.
      const lost = await settleBare({ ...gapTask(true), proofs: [{ command: "grep -q 42 value.txt; rm -f x", exit_code: 1, output_contains: "" }] });
      expect(lost.verdict).toBe("unproven");
      expect(lost.claims).toMatchObject([{ implicit: true, verdict: "unproven" }]);
      expect(lost.summary).toContain("not confirmed");
      // Also seen live: the checker did not count "Finished." as claiming the task.
      expect((await settleBare(gapTask(false))).verdict).toBe("refuted");
      expect((await settleBare({ verdict: "done", reason: "ok", proofs: [], claimed_whole: true })).claims).toEqual([]);
    });

    it("counts a gap in a plain handback", async () => {
      const result = await settleFindings({ input: input(["value is 41"]), repo, env, findings: { findings: [finding(0, "verified", "cat value.txt", "41")], task: gapTask() } });
      expect(result.verdict).toBe("refuted");
      expect(result.task_check).toMatchObject({ state: "not_done", claimed_whole: true });
    });

    it("says done, or unknown where nobody can tell", async () => {
      const done = { verdict: "done", reason: "ok", proofs: [], claimed_whole: true };
      expect((await settle(done, "Done."))?.task_check).toEqual({ state: "done", claimed_whole: true });
      expect((await settle(done, "Done.", ["value is 41"], ""))?.task_check?.state).toBe("unknown");
      expect((await settle({ ...done, verdict: "unclear" }, "Done."))?.task_check?.state).toBe("unknown");
      // A gap that does not reproduce is a doubt, not a gap.
      const doubt = await settle({ ...gapTask(true), proofs: [] }, "Done.");
      expect(doubt.task_check).toMatchObject({ state: "unknown", claimed_whole: true, doubt: expect.any(String) });
      expect(doubt.verdict).toBe("verified");
    });
  });

  it("says that true claims are true when only the task is unfinished", async () => {
    const findings = { claims: [], findings: [finding(0, "verified", "cat value.txt", "41")], task: { verdict: "not_done", reason: "there is no README", proofs: [{ command: "cat README.md", exit_code: 1, output_contains: "No such file" }] } };
    const result = await settleFindings({ input: input(["value is 41"], "Set the value and write a README"), repo, env, findings });
    expect(result.verdict).toBe("refuted");
    expect(result.summary).toMatch(/^The claims are true, and the task is not finished: there is no README/);
    expect(renderResult(result)).toMatch(/^markscheme verify: NOT FINISHED\n/);
    expect(renderResult(result)).not.toMatch(/refuted/i);
  });

  it("keeps carried claims out of the verdict unless the message repeats them", async () => {
    const texts = ["value is 42", "value is 43", "value is 41", "value is 44"];
    const result = await settleFindings({
      input: { ...input([], ""), claims: texts.map((text) => ({ text, carried: true })) }, repo, env, finalMessage: "m",
      findings: {
        claims: [{ number: 4, text: "it is a number" }],
        findings: [finding(0, "refuted", "cat value.txt", "41"), finding(2, "verified", "cat value.txt", "41"), finding(4, "verified", "cat value.txt", "41")],
        carried: [{ claim: 0, message: "silent" }, { claim: 1, message: "withdraws" }],
      },
    });
    expect(result.verdict).toBe("verified");
    expect(result.claims.map((c) => c.text)).toEqual(["it is a number"]);
    expect(result.carried?.map((c) => [c.text, c.verdict, c.withdrawn])).toEqual([["value is 42", "refuted", undefined], ["value is 43", "unproven", true], ["value is 41", "verified", undefined], ["value is 44", "unproven", undefined]]);
    const again = await settleFindings({ input: { ...input([], ""), claims: [{ text: "value is 42", carried: true }] }, repo, env, finalMessage: "m", findings: { claims: [], findings: [finding(0, "refuted", "cat value.txt", "41")], carried: [{ claim: 0, message: "repeats" }] } });
    expect([again.verdict, again.claims.length, again.carried]).toEqual(["refuted", 1, undefined]);
  });

  it("shows proof commands and reasons that can be run and read outside the checker's folder", async () => {
    const dir = "/tmp/markscheme-verify-x/copy/stats";
    const result = await settleFindings({
      input: input(["a"]), repo, env, checkerDirs: [dir],
      findings: [{ claim: 0, verdict: "refuted", reason: `ran it in ${dir}`, proofs: [{ command: `cd ${dir} && pwd && cat value.txt`, exit_code: 0, output_contains: "41" }] }],
    });
    expect(result.claims[0]?.verdict).toBe("refuted");
    expect(JSON.stringify(result.claims)).not.toContain("markscheme-verify");
    expect(result.claims[0]?.proofs[0]?.command).toBe(`cd ${repo} && pwd && cat value.txt`);
    expect(result.claims[0]?.proofs[0]?.replay_output).toContain("<repo>");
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
