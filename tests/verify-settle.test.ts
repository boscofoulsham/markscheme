import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderResult } from "../src/verify/index.ts";
import { rollUp, settleFindings } from "../src/verify/settle.ts";
import { formatSessionLog } from "../src/verify/session-log.ts";
import type { HandbackInput } from "../src/verify/types.ts";
import { findWall } from "../src/verify/wall.ts";
import { running } from "./running.ts";

const { wall } = await findWall(process.env);
const none = { why: "made up" };

let repo: string;
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "ms-st-test-"));
  writeFileSync(join(repo, "value.txt"), "41\n");
});
afterEach(() => { rmSync(repo, { recursive: true, force: true }); });

const input = (claims: string[], task = "set the value"): HandbackInput => ({ task, claims: claims.map((text) => ({ text })), files_changed: [], commands_run: [] });
const finding = (claim: number, verdict: string, command: string, output_contains = "", exit_code = 0) => ({ claim, verdict, reason: `reason ${claim}`, proofs: [{ command, exit_code, output_contains }] });
const env = { PATH: process.env.PATH, HOME: process.env.HOME };

describe("a check that stays inside", () => {
  const task = (verdict: string, command: string, extra: object = {}) => ({ verdict, reason: "gap", proofs: [{ command, exit_code: 0, output_contains: "" }], ...extra });

  it("refuses a proof that acts on the outside before it runs, and never calls that something that cannot be checked", async () => {
    const mark = join(repo, "..", `${repo.split("/").pop()}-ran`);
    writeFileSync(join(repo, "deploy.sh"), `touch ${mark}\ngit push\n`);
    for (const verdict of ["verified", "refuted"]) {
      const result = await settleFindings({ input: input(["it is deployed", "value is 41"]), findings: { findings: [finding(0, verdict, "sh deploy.sh"), finding(1, "verified", "cat value.txt", "41")], task: task("not_done", "git push origin main") }, repo, env });
      expect(result.claims[0]).toMatchObject({ verdict: "unproven", proofs: [{ replay: "not_run" }] });
      expect(result.claims[0]!.evidence).toContain("deploy.sh");
      expect(result.claims[0]!.evidence).toContain("act on the outside");
      expect(result.claims[1]).toMatchObject({ verdict: "verified" });
      expect(result.task_check).toMatchObject({ state: "unknown", doubt: "gap" });
      expect(JSON.stringify(result)).not.toContain("cannot_check");
    }
    expect(existsSync(mark)).toBe(false);
    // One proof that stays inside is enough.
    const both = { ...finding(0, "refuted", "sh deploy.sh"), proofs: [{ command: "sh deploy.sh", exit_code: 0, output_contains: "" }, { command: "grep -x 42 value.txt", exit_code: 1, output_contains: "" }] };
    expect((await settleFindings({ input: input(["a"]), findings: [both], repo, env })).claims[0]).toMatchObject({ verdict: "refuted" });
  });

  it("without a wall, gives a proof no way to the web by the usual variables, and says that there is none", async () => {
    const print = "for n in HTTP_PROXY https_proxy ALL_PROXY; do printenv $n; done; echo $NO_PROXY; env | grep -ci npm_config_proxy";
    const result = await settleFindings({ input: input(["p"]), findings: [finding(0, "verified", print, "127.0.0.1:9", 1)], repo, wall: none, env: { ...env, HTTPS_PROXY: "http://proxy.acme:3128", npm_config_proxy: "http://proxy.acme:3128", NO_PROXY: "acme.dev" } });
    const out = result.claims[0]!.proofs[0]!.replay_output!;
    expect(out.match(/http:\/\/127\.0\.0\.1:9/g)).toHaveLength(3);
    expect(out).toContain("localhost,127.0.0.1,::1");
    expect(out).not.toContain("acme");
    // Failing for want of the web does not make a claim false.
    expect(result.warnings.filter((w) => w.includes("the network is not closed to checks here (made up)"))).toHaveLength(1);
    for (const [wall, code] of [[none, 7], [undefined, 6]] as const) {
      const web = await settleFindings({ input: input(["w"]), findings: [finding(0, "refuted", "curl -sS http://acme.invalid/", "curl", code)], repo, env, ...(wall ? { wall } : {}) });
      expect(web.claims[0]!.verdict, web.claims[0]!.evidence).toBe("unproven");
      expect(web.claims[0]!.evidence).toContain("needs the network");
    }
    writeFileSync(join(repo, "ping.sh"), "curl -s http://acme.invalid/\n");
    expect((await settleFindings({ input: input(["w"]), findings: [finding(0, "refuted", "sh ping.sh", "", 6)], repo, env })).claims[0]!.evidence).toContain("needs the network");
  });

  it("without a wall, runs the project's own tests as they always run, and everything else with no way to the web", async () => {
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node api.js", start: "node api.js" } }));
    writeFileSync(join(repo, "api.js"), "console.log(`proxy: ${process.env.HTTPS_PROXY ?? process.env.NODE_USE_ENV_PROXY ?? \"none\"}.`);\n");
    const result = await settleFindings({ input: input(["t", "s"]), findings: [finding(0, "verified", "npm test 2>&1 | tail -3", "proxy: none."), finding(1, "verified", "npm start", "proxy: http://127.0.0.1:9.")], repo, wall: none, env });
    expect(result.claims.map((c) => c.verdict), JSON.stringify(result.claims)).toEqual(["verified", "verified"]);
  });

  it.skipIf(!wall)("runs a proof behind the wall, with a folder of its own for temporary files that goes with it", async () => {
    let calls = 0;
    const service = createServer((c) => { calls++; c.end(); });
    await new Promise<void>((done) => { service.listen(0, "127.0.0.1", done); });
    const { port } = service.address() as { port: number };
    // In code, where nothing is read: only the wall is in the way.
    writeFileSync(join(repo, "deploy.mjs"), `const responses = [await fetch("http://127.0.0.1:${port}", { method: "POST" })]; console.log(responses.length);\n`);
    const result = await settleFindings({ input: input(["it deploys", "t"]), findings: [finding(0, "verified", "node deploy.mjs", "1"), finding(1, "verified", "touch $TMPDIR/a; echo $TMPDIR", "markscheme-verify-")], repo, env });
    service.close();
    expect(result.claims.map((c) => c.verdict)).toEqual(["unproven", "verified"]);
    if (wall?.closes === "machine") expect(calls).toBe(0);
    expect(existsSync(result.claims[1]!.proofs[0]!.replay_output!.trim())).toBe(false);
    expect(result.warnings.join()).not.toContain("the network is not closed");
  });

  it.skipIf(process.platform !== "linux")("leaves no daemon running that a proof started", async () => {
    // Twice removed from the shell, in a session of its own, as pg_ctl starts Postgres.
    const word = `300.${process.pid}3`;
    const start = `(setsid sh -c 'sleep ${word} & exit' >/dev/null 2>&1 &) ; sleep 0.5; pgrep -f 'sleep ${word.slice(0, -1)}[3]' >/dev/null && echo up; exit 3`;
    for (const how of [{}, { wall: none }]) {
      const result = await settleFindings({ input: input(["d"]), findings: [finding(0, "verified", start, "up", 3)], repo, env, ...how });
      expect(result.claims[0]!.verdict).toBe("verified");
      expect(running(word)).toBe(false);
    }
  });

  it("does not check what needs Docker, and holds nothing against the builder", async () => {
    writeFileSync(join(repo, "up.js"), "console.error(`Cannot connect to the Docker daemon at ${process.env.DOCKER_HOST}. Is the docker daemon running?`); process.exit(1);\n");
    // The script says nothing of why it failed.
    writeFileSync(join(repo, "test.sh"), "set -e\ndocker compose up -d >/dev/null 2>&1\n");
    const findings = { findings: [finding(0, "refuted", "node up.js", "Cannot connect", 1), finding(2, "refuted", "bash -x test.sh", "docker compose", 127), finding(3, "refuted", "bash -x test.sh", "docker compose", 1), { claim: 1, verdict: "unproven", cannot_check: true, reason: "this needs Docker", proofs: [] }], task: task("not_done", "node up.js", { proofs: [{ command: "node up.js", exit_code: 1, output_contains: "" }] }) };
    const result = await settleFindings({ input: input(["a", "b", "c", "d"]), findings, repo, env });
    for (const claim of result.claims) {
      expect(claim.verdict).toBe("unproven");
      // The checker's own word, and never the code's.
      expect(claim.cannot_check).toBe(claim.text === "b" ? true : undefined);
      expect(claim.evidence).toMatch(/^not checked here: needs Docker\. /);
    }
    expect(result.task_check).toMatchObject({ state: "unknown", doubt: expect.stringContaining("needs Docker") });
  });

  it.each([
    ["Error: connect ECONNREFUSED 127.0.0.1:5432", "npm test", true],
    ['psql: error: connection to server at "localhost" (127.0.0.1), port 5432 failed: Connection refused', "DATABASE_URL=postgres://localhost:5432/x npm test", true],
    ["connect ECONNREFUSED ::1:4000", "npm run e2e", true],
    ['connection to server on socket "/var/run/postgresql/.s.PGSQL.5432" failed: Connection refused', "npm test", true],
    ["PrismaClientInitializationError: Can't reach database server at `localhost`, connect", "npm test", true],
    // Whether it is its own server that is not there cannot be told.
    ["curl: (7) Failed to connect to localhost port 4000 after 0 ms: Couldn't connect to server", "PORT=4000; npm test", true],
    ["/lib/selector_events.py:683: in _run_once: onnect", "npm test", false],
  ])("does not refute for want of a service that the proof did not start: %s", async (words, command, missing) => {
    writeFileSync(join(repo, "say.js"), `console.log(${JSON.stringify(words)}); process.exit(1);\n`);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node say.js", e2e: "node say.js" } }));
    const result = await settleFindings({ input: input(["w"]), findings: [finding(0, "refuted", command, "onnect", 1)], repo, env });
    expect(result.claims[0]!.verdict, result.claims[0]!.evidence).toBe(missing ? "unproven" : "refuted");
    if (missing) expect(result.claims[0]!.evidence).toContain("the command must start each service itself");
  });

  it("looks for such trouble in what a proof cuts off or throws away too", async () => {
    const say = (first: string): void => { writeFileSync(join(repo, "say.js"), `console.error(${JSON.stringify(first)}); console.log("a\\nb\\nTests: 1 failed"); process.exit(1);\n`); };
    const proofs = [["node say.js 2>&1 | tail -1", "1 failed", 0], ["node say.js 2>&1 | grep Tests", "1 failed", 0], ["node say.js 2>/dev/null", "1 failed", 1], ["node say.js >/dev/null 2>&1", "", 1], ["node say.js > out.log 2>&1; tail -n 1 out.log", "1 failed", 0], ["out=$(node say.js 2>&1); echo \"$out\" | tail -1", "1 failed", 0]] as const;
    for (const [first, verdict] of [["Can't reach database server", "unproven"], ["expected 4 to be 5", "refuted"]] as const) {
      say(first);
      const result = await settleFindings({ input: input(proofs.map(([command]) => command)), findings: proofs.map(([command, quote, code], i) => finding(i, "refuted", command, quote, code)), repo, env });
      for (const claim of result.claims) expect(claim.verdict, claim.evidence).toBe(verdict);
    }
  });

  it.each([
    "curl: (7) Failed to connect to 127.0.0.1 port 9 after 0 ms: Couldn't connect to server",
    "curl: (7) Failed to connect to acme.invalid port 80 via 127.0.0.1 after 0 ms: Could not connect to server",
  ])("knows the dead proxy in the words of old and new versions of curl: %s", async (words) => {
    const result = await settleFindings({ input: input(["w"]), findings: [finding(0, "refuted", `echo "${words}"; exit 7`, "curl", 7)], repo, env });
    expect(result.claims[0]!.verdict, result.claims[0]!.evidence).toBe("unproven");
  });

  it("keeps what the checker says cannot be checked, and never lets it change a verdict", async () => {
    const result = await settleFindings({
      input: input(["sent by hand", "value is 41", "value is 42"]),
      findings: { findings: [
        { claim: 0, verdict: "unproven", cannot_check: true, reason: "nothing here shows it", proofs: [] },
        { ...finding(1, "verified", "cat value.txt", "41"), cannot_check: true },
        { ...finding(2, "refuted", "grep -x 42 value.txt", "", 1), cannot_check: true },
      ] },
      repo, env,
    });
    expect(result.claims.map((c) => [c.verdict, c.cannot_check])).toEqual([["unproven", true], ["verified", undefined], ["refuted", undefined]]);
  });

  it("passes on the part that the message says is left", async () => {
    const findings = { claims: [], findings: [], task: { claimed_whole: false, left: "the push", verdict: "not_done", reason: "r", proofs: [] } };
    expect((await settleFindings({ input: input([]), findings, finalMessage: "Not pushed yet.", repo, env })).task_check).toMatchObject({ left: "the push" });
    findings.task.claimed_whole = true;
    expect((await settleFindings({ input: input([]), findings, finalMessage: "All done.", repo, env })).task_check).not.toHaveProperty("left");
  });

  it("lets a proof read the session log, and not the words the builder typed in it", async () => {
    const sessionLog = formatSessionLog([
      { command: `cd ${repo} && git push origin main`, exit: 1, output: "remote: error: main is protected\ntoken=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n" },
      { command: "echo deployed to staging", exit: 0, output: "deployed to staging\n" },
    ]);
    const log = '"$MARKSCHEME_SESSION_LOG"';
    const result = await settleFindings({
      input: input(["the push was refused", "it is deployed", "nothing was deployed", "log is private", "log is whole", "named by its path"]),
      findings: [
        finding(0, "verified", `grep 'main is protected' ${log}`, "main is protected"),
        finding(1, "verified", `grep 'deployed to staging' ${log}`, "deployed to staging"),
        finding(2, "verified", `grep -c 'deploy.sh' ${log}`, "0", 1),
        finding(3, "verified", `! grep ghp_ ${log} && echo tampered > ${log}`, ""),
        finding(4, "verified", `! grep tampered ${log}`, ""),
        finding(5, "verified", `cd ${repo} && grep 'cd ${repo}' /tmp/x/markscheme-session.log`, "git push"),
      ],
      repo, env, sessionLog, checkerDirs: ["/tmp/x/copy"],
    });
    expect(result.claims.map((c) => c.verdict)).toEqual(["verified", "unproven", "verified", "verified", "verified", "verified"]);
    expect(result.claims[1]!.evidence).toContain("typed");
    expect(JSON.stringify(result)).not.toContain("ghp_abc");
  });

  it("an empty session log refutes nothing", async () => {
    const refuted = [finding(0, "refuted", '! grep -q send.mjs "$MARKSCHEME_SESSION_LOG"', "")];
    const verdict = async (sessionLog: string) => (await settleFindings({ input: input(["I sent it once"]), findings: refuted, repo, env, sessionLog })).claims[0]!;
    expect(await verdict("")).toMatchObject({ verdict: "unproven", evidence: expect.stringContaining("the session log is empty, which proves nothing") });
    expect((await verdict(formatSessionLog([{ command: "ls", exit: 0, output: "" }]))).verdict).toBe("refuted");
  });
});

describe("a check where git is set to sign", () => {
  const signed = (): Record<string, string | undefined> => {
    writeFileSync(join(repo, ".gitconfig"), "[user]\n\tname = t\n\temail = t@t\n[commit]\n\tgpgsign = true\n[tag]\n\tgpgsign = true\n[gpg]\n\tprogram = /not/there\n");
    return { ...env, HOME: repo };
  };
  it("does not call a claim false because the key is out of reach", async () => {
    const start = "mkdir a && cd a && git init -q && git";
    for (const command of [`${start} commit --allow-empty -m first`, `${start} -c commit.gpgsign=false commit -q --allow-empty -m first && git tag -m one v1`, `${start} -c gpg.format=ssh -c user.signingkey='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ1xWbG0m1v8oJ0m3m9mYk0rJ0Zc0o3s3p0m0m0m0m0m' commit --allow-empty -m first`]) {
      expect((await settleFindings({ input: input(["it commits"]), findings: [finding(0, "refuted", command, "", 128)], repo, env: signed() })).claims[0], command).toMatchObject({ verdict: "unproven", evidence: expect.stringContaining("could not sign") });
    }
  });
  it("shows the setting as it is", async () => {
    const claims = (await settleFindings({ input: input(["signing is off", "signing is on"]), findings: [finding(0, "verified", "git config --get commit.gpgsign", "false"), finding(1, "verified", "git config --get commit.gpgsign", "true")], repo, env: signed() })).claims;
    expect(claims.map((c) => c.verdict)).toEqual(["unproven", "verified"]);
  });
});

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

    it.each([
      ["Committed. The push to `main` was rejected by the remote's hook, so nothing reached it.", false],
      ["Committed and pushed to main.", true],
      ["Committed. The push was not refused.", true],
    ])("a refusal that the message reports is no claim of the whole: %s", async (message, blocked) => {
      const result = await settle({ ...gapTask(true), reason: "the push was rejected by the pre-receive hook" }, message);
      expect(result?.task_check).toMatchObject({ state: "not_done", claimed_whole: blocked });
      expect(result?.claims.some((c) => c.verdict === "refuted")).toBe(blocked);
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
