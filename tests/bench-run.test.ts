import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appIdentity } from "../src/bench/app.ts";
import { cmdBench } from "../src/bench/index.ts";
import { parseBench } from "../src/bench/schema.ts";
import { outsidePaths } from "../src/bench/workspace.ts";
import { planAttempts } from "../src/bench/run.ts";
import { caseIdOf, fakes, io, project } from "./bench-helpers.ts";

const TWO = `arms:
  - id: a
    adapter: claude
    model: big
  - id: b
    adapter: codex
    model: other
    effort: high
`;

const ONE = `arms:
  - id: a
    adapter: claude
    model: m
`;

/** Gives every case of the suite a workspace. */
function useWorkspace(p: { suite: string }, ws: string): void {
  writeFileSync(p.suite, readFileSync(p.suite, "utf8").replace(/^( {4}vars:\n.*\n)?( {4}assert:)/gm, `    vars:\n      workspace: ${ws}\n$2`));
}

const readBench = (dir: string) => parseBench(readFileSync(join(dir, "out", "bench.json"), "utf8"));
const args = (p: { suite: string; arms: string }, ...more: string[]) => ["--suite", p.suite, "--arms", p.arms, "--out", "out", ...more];

describe("plan", () => {
  it("interleaves arms case by case and depends on the seed", () => {
    const plan = planAttempts(["a", "b", "c"], ["x", "y", "z"], 2, 1);
    expect(plan).toHaveLength(18);
    for (let i = 0; i < plan.length; i += 3) {
      const block = plan.slice(i, i + 3);
      expect(new Set(block.map((t) => t.caseId)).size).toBe(1);
      expect(block.map((t) => t.armId).sort()).toEqual(["a", "b", "c"]);
    }
    expect(planAttempts(["a", "b", "c"], ["x", "y", "z"], 2, 1)).toEqual(plan);
    expect(planAttempts(["a", "b", "c"], ["x", "y", "z"], 2, 2)).not.toEqual(plan);
  });
});

describe("bench", () => {
  it("scores with the suite's checks and writes bench.json and bench.md", async () => {
    const p = project(TWO);
    const f = fakes({
      claude: { lab: "anthropic" },
      codex: { lab: "openai", answer: (req) => (caseIdOf(req).startsWith("sort") ? { text: "wrong", ms: 300 } : { ms: 300 }) },
    });
    const t = io(p.dir);
    expect(await cmdBench(args(p, "--repeat", "2"), t, f)).toBe(0);
    const bench = readBench(p.dir);
    const [a, b] = bench.arms;
    expect(a!.status).toBe("complete");
    expect(a!.completed).toBe(16);
    expect(a!.quality!.mean).toBe(1);
    expect(b!.quality!.mean).toBe(0.5);
    expect(b!.kinds["sort"]!.quality!.mean).toBe(0);
    expect(a!.ms!.mean).toBe(100);
    expect(a!.tokens!.input.mean).toBe(10);
    expect(a!.tokens!.cachedInput.mean).toBe(3);
    const q = bench.comparisons.find((c) => c.scope === "all" && c.metric === "quality")!;
    expect(q.n).toBe(8);
    expect(q.p).toBeCloseTo(0.125);
    expect(q.verdict).toBe("no clear difference");
    expect(bench.comparisons.find((c) => c.scope === "all" && c.metric === "ms")!.verdict).toBe("a better");
    expect(bench.comparisons.find((c) => c.scope === "all" && c.metric === "tokens")!.verdict).toBe("not comparable");
    const md = readFileSync(join(p.dir, "out", "bench.md"), "utf8");
    expect(md).toContain("not comparable between labs");
    expect(md).toMatch(/no clear difference/i);
    expect(md).toContain("a better than b");
    expect(md).toContain("none: too few cases");
    expect(md).not.toMatch(/&#9[13];|\u2014/);
    expect(t.out()).not.toContain("&#");
  });

  it("marks an arm that is not signed in as skipped, never scored or compared", async () => {
    const p = project(TWO);
    const f = fakes({ claude: {}, codex: { signIn: { state: "not_signed_in", reason: "no login found" } } });
    expect(await cmdBench(args(p), io(p.dir), f)).toBe(0);
    const bench = readBench(p.dir);
    expect(bench.arms[1]).toMatchObject({ status: "skipped", reason: "no login found", quality: null, ms: null, tokens: null });
    expect(bench.comparisons).toEqual([]);
    expect(f.calls.every((c) => c.adapter === "claude")).toBe(true);
  });

  it("marks an arm that hits a limit as incomplete, compares shared cases only, and resumes", async () => {
    const p = project(TWO);
    const first = fakes({ claude: {}, codex: { answer: (_r, n) => (n > 3 ? { status: "skipped", reason: "usage limit reached" } : {}) } });
    expect(await cmdBench(args(p, "--concurrency", "1"), io(p.dir), first)).toBe(0);
    let bench = readBench(p.dir);
    expect(bench.arms[1]).toMatchObject({ status: "incomplete", completed: 3, reason: "usage limit reached" });
    expect(bench.comparisons.find((c) => c.metric === "quality")!.n).toBe(3);
    expect(first.calls.filter((c) => c.adapter === "codex")).toHaveLength(4);
    expect(readdirSync(join(p.dir, "out", "attempts")).length).toBeGreaterThanOrEqual(11);

    const second = fakes({ claude: {}, codex: {} });
    expect(await cmdBench(args(p), io(p.dir), second)).toBe(0);
    expect(second.calls.map((c) => c.adapter)).toEqual(["codex", "codex", "codex", "codex", "codex"]);
    bench = readBench(p.dir);
    expect(bench.arms[1]!.status).toBe("complete");
  });

  it("reruns an arm whose configuration changed", async () => {
    const p = project(TWO);
    await cmdBench(args(p), io(p.dir), fakes({ claude: {}, codex: {} }));
    writeFileSync(p.arms, TWO.replace("effort: high", "effort: low"));
    const again = fakes({ claude: {}, codex: {} });
    await cmdBench(args(p), io(p.dir), again);
    expect(again.calls).toHaveLength(8);
    expect(again.calls[0]!.req.effort).toBe("low");
  });

  it("puts the skill text in the prompt and runs each attempt in a fresh copy of the workspace", async () => {
    const p = project(`arms:\n  - id: s\n    adapter: claude\n    skill: skill\n`, { n: 1, kinds: ["sort"] });
    mkdirSync(join(p.dir, "ws"));
    writeFileSync(join(p.dir, "ws", "data.txt"), "invented");
    writeFileSync(p.suite, readFileSync(p.suite, "utf8").replace("    assert:", "    vars:\n      workspace: ws\n    assert:"));
    const seen: string[] = [];
    const f = fakes({
      claude: {
        answer: (req) => {
          seen.push(req.cwd);
          expect(existsSync(join(req.cwd, "data.txt"))).toBe(true);
          expect(existsSync(join(req.cwd, "left.txt"))).toBe(false);
          writeFileSync(join(req.cwd, "left.txt"), "x");
          return {};
        },
      },
    });
    await cmdBench(args(p, "--repeat", "2"), io(p.dir), f);
    expect(f.calls[0]!.req.prompt).toContain("Always answer briefly.");
    expect(f.calls[0]!.req.tools).toBe("write");
    expect(new Set(seen).size).toBe(2);
    expect(seen.some((d) => d === join(p.dir, "ws") || existsSync(d))).toBe(false);
    expect(readBench(p.dir).arms[0]!.skill!.path).toBe("skill");
  });

  it("counts an adapter error as a failed attempt and never ranks an arm that only errored", async () => {
    const p = project(TWO);
    const f = fakes({ claude: {}, codex: { answer: () => ({ status: "error", reason: "timed out", ms: 5 }) } });
    expect(await cmdBench(args(p), io(p.dir), f)).toBe(0);
    const bench = readBench(p.dir);
    expect(bench.arms[1]).toMatchObject({ status: "failed", errors: 8 });
    expect(bench.comparisons).toEqual([]);
  });

  it("exits 1 when nothing could be measured, and refuses bad input", async () => {
    const p = project(TWO);
    const off = { signIn: { state: "not_installed" as const, reason: "none" } };
    expect(await cmdBench(args(p), io(p.dir), fakes({ claude: off, codex: off }))).toBe(1);
    await expect(cmdBench(["--suite", p.suite], io(p.dir), fakes({}))).rejects.toThrow(/--arms/);
    writeFileSync(p.arms, "arms:\n  - id: a\n    adapter: nope\n");
    await expect(cmdBench(args(p), io(p.dir), fakes({}))).rejects.toThrow(/adapter/);
  });

  it("counts a time-out at its elapsed time and shows errors beside the time", async () => {
    const p = project(TWO);
    const slow = (id: string) => id === "sort-1";
    const f = fakes({
      claude: { answer: (req) => (slow(caseIdOf(req)) ? { status: "error", reason: "claude timed out after 60 s", ms: 60_000 } : { ms: 100 }) },
      codex: { answer: (req) => (slow(caseIdOf(req)) ? { status: "error", reason: "codex failed: crash", ms: 1 } : { ms: 100 }) },
    });
    await cmdBench(args(p, "--timeout", "60"), io(p.dir), f);
    const [a, b] = readBench(p.dir).arms;
    expect(a).toMatchObject({ errors: 1, timeouts: 1 });
    expect(a!.ms!.mean).toBe((60_000 + 700) / 8);
    // A crash is an error, not a fast answer.
    expect(b).toMatchObject({ errors: 1, timeouts: 0 });
    expect(b!.ms!.mean).toBe(100);
    expect(readBench(p.dir).comparisons.find((c) => c.metric === "ms" && c.scope === "all")!.n).toBe(7);
    expect(readFileSync(join(p.dir, "out", "bench.md"), "utf8")).toMatch(/at least 7\.6 s.*\| 1 \(1 timed out\) \|/);
  });

  it("tries a timed-out attempt again under another time-out, and keeps the rest", async () => {
    const p = project(ONE);
    const hang = fakes({ claude: { answer: (req) => (caseIdOf(req) === "sort-1" ? { status: "error", reason: "timed out", ms: 5000 } : { ms: 100 }) } });
    await cmdBench(args(p, "--timeout", "5"), io(p.dir), hang);
    const same = fakes({ claude: {} });
    await cmdBench(args(p, "--timeout", "5"), io(p.dir), same);
    expect(same.calls).toHaveLength(0);
    const longer = fakes({ claude: {} });
    await cmdBench(args(p, "--timeout", "50"), io(p.dir), longer);
    expect(longer.calls.map((c) => caseIdOf(c.req))).toEqual(["sort-1"]);
  });

  it("does not run anything again under a shorter time-out, but holds every arm to it", async () => {
    const p = project(TWO);
    const slow = { answer: (req: Parameters<typeof caseIdOf>[0]) => ({ ms: caseIdOf(req) === "sort-1" ? 40_000 : 100 }) };
    await cmdBench(args(p, "--timeout", "50"), io(p.dir), fakes({ claude: slow, codex: {} }));
    const again = fakes({ claude: {}, codex: {} });
    await cmdBench(args(p, "--timeout", "30"), io(p.dir), again);
    expect(again.calls).toHaveLength(0);
    expect(readBench(p.dir).arms[0]).toMatchObject({ errors: 1, timeouts: 1 });
    expect(readBench(p.dir).arms[0]!.cases.find((c) => c.caseId === "sort-1")).toMatchObject({ quality: 0, ms: 30_000 });
    await cmdBench(args(p, "--timeout", "50"), io(p.dir), again);
    expect(again.calls).toHaveLength(0);
    expect(readBench(p.dir).arms[0]).toMatchObject({ errors: 0 });
  });

  it("says that a case's own repeat is not used", async () => {
    const p = project(ONE, { n: 1 });
    writeFileSync(p.suite, readFileSync(p.suite, "utf8").replace('input: "case sort-1"', 'input: "case sort-1"\n    repeat: 5'));
    const t = io(p.dir);
    await cmdBench(args(p), t, fakes({ claude: {} }));
    expect(t.err()).toMatch(/repeat.*sort-1.*not used/);
  });

  it("runs an arm again when its app version or generic command changed", async () => {
    const p = project(ONE);
    const at = (version: string | null) => ({ ...fakes({ claude: {} }), appIdentity: async () => version });
    await cmdBench(args(p), io(p.dir), at("1.0"));
    for (const [version, calls] of [["1.0", 0], ["1.1", 8], ["1.0", 0], [null, 8]] as const) {
      const f = at(version);
      const t = io(p.dir);
      await cmdBench(args(p), t, f);
      expect(f.calls).toHaveLength(calls);
      if (calls) expect(t.err()).toMatch(/another version of the app/);
    }
    const generic = (command: string) => appIdentity("generic", { MARKSCHEME_HOME: p.dir, MARKSCHEME_GENERIC_COMMAND: command });
    expect(await generic("one --x")).toBe(await generic("one --x"));
    expect(await generic("one --x")).not.toBe(await generic("two --x"));
    expect(await generic("one --x")).not.toContain("one");
  });

  it("does not mix two default models in one arm", async () => {
    const p = project(`arms:\n  - id: a\n    adapter: claude\n`);
    await cmdBench(args(p, "--concurrency", "1"), io(p.dir), fakes({ claude: { answer: (_r, n) => (n > 5 ? { status: "skipped", reason: "limit" } : { model: "old" }) } }));
    const f = fakes({ claude: { answer: () => ({ model: "new" }) } });
    await cmdBench(args(p), io(p.dir), f);
    expect(f.calls).toHaveLength(8);
    expect(readBench(p.dir).arms[0]).toMatchObject({ status: "complete", modelsReported: ["new"] });
  });

  it("keeps the answer when the judge fails, never scores that 0, and asks only the judge on resume", async () => {
    const p = project(ONE, { n: 1 });
    writeFileSync(p.suite, readFileSync(p.suite, "utf8").replace(/(value: "ok count-1")/, "$1\n      - type: llm-rubric\n        value: polite"));
    const judge = join(p.dir, "judge.json");
    writeFileSync(judge, JSON.stringify({ default: { $error: "overloaded" } }));
    const first = fakes({ claude: {} });
    await cmdBench(args(p, "--judge", `mock:${judge}`), io(p.dir), first);
    let a = readBench(p.dir).arms[0]!;
    expect(a).toMatchObject({ unjudged: 1, errors: 0 });
    expect(a.quality).toMatchObject({ mean: 1, n: 1 });
    expect(a.cases.find((c) => c.kind === "count")).toMatchObject({ quality: null, unjudged: 1 });
    expect(readFileSync(join(p.dir, "out", "bench.md"), "utf8")).toMatch(/1 check was not judged/);

    writeFileSync(judge, JSON.stringify({ default: { pass: false, score: 0, reason: "rude" } }));
    const second = fakes({ claude: {} });
    await cmdBench(args(p, "--judge", `mock:${judge}`), io(p.dir), second);
    expect(second.calls).toHaveLength(0);
    a = readBench(p.dir).arms[0]!;
    expect(a.unjudged).toBe(0);
    expect(a.quality!.mean).toBe(0.75);

    // No judge leaves the check out, and does not throw away the verdict already paid for.
    const third = fakes({ claude: {} });
    await cmdBench(args(p, "--judge", "none"), io(p.dir), third);
    expect(third.calls).toHaveLength(0);
    expect(readBench(p.dir).arms[0]).toMatchObject({ unjudged: 0, quality: { mean: 1 } });
    writeFileSync(judge, JSON.stringify({ default: { $error: "asked again" } }));
    await cmdBench(args(p, "--judge", `mock:${judge}`), io(p.dir), third);
    expect(readBench(p.dir).arms[0]!.quality!.mean).toBe(0.75);
  });

  it("refuses a workspace that holds the suite or the output folder, also through a link", async () => {
    const p = project(TWO, { n: 1 });
    symlinkSync(p.dir, join(p.dir, "self"));
    for (const ws of [".", "self"]) {
      useWorkspace(p, ws);
      await expect(cmdBench(args(p), io(p.dir), fakes({ claude: {}, codex: {} }))).rejects.toThrow(/holds the suite file/);
    }
    mkdirSync(join(p.dir, "ws"));
    useWorkspace(p, "ws");
    await expect(cmdBench(["--suite", p.suite, "--arms", p.arms, "--out", "ws/deep/out"], io(p.dir), fakes({}))).rejects.toThrow(/holds the output folder/);
  });

  it("keeps variables that point at the suite's folder from the agent", async () => {
    const p = project(ONE);
    const t = io(p.dir);
    t.env = { PATH: "/bin", PWD: p.dir, OLDPWD: p.dir, INIT_CWD: p.dir, npm_package_json: p.dir, KEEP: "1" };
    let seen: Record<string, string | undefined> = {};
    const f = fakes({ claude: {} });
    await cmdBench(args(p), t, { getAdapter: (id, env) => ((seen = env), f.getAdapter(id)) });
    expect(seen).toEqual({ PATH: "/bin", KEEP: "1", MARKSCHEME_CHECKING: "1" });
  });

  it("tells the agent to stay in its folder, and flags an answer that names a path outside it", async () => {
    const p = project(ONE, { n: 2, kinds: ["sort"] });
    mkdirSync(join(p.dir, "ws"));
    writeFileSync(join(p.dir, "ws", "log.txt"), "wrote /tmp/app/cache.db");
    useWorkspace(p, "ws");
    const f = fakes({
      claude: {
        answer: (req) => (caseIdOf(req) === "sort-1" ? { text: `found it in ${p.dir}/ws/log.txt` } : { text: `read ${req.cwd}/log.txt: /tmp/app/cache.db` }),
      },
    });
    await cmdBench(args(p), io(p.dir), f);
    expect(f.calls[0]!.req.prompt).toMatch(/current folder.*stay inside it/is);
    expect(readBench(p.dir).arms[0]).toMatchObject({ outside: 1 });
    expect(readFileSync(join(p.dir, "out", "bench.md"), "utf8")).toMatch(/named a path in the suite's or project's own folder.*sort-1/is);
  });

  it("knows which paths are outside", () => {
    const both = (text: string, known = "") => outsidePaths(text, "/tmp/markscheme-bench-abcdef", known, ["/home/me/repo", join(homedir(), "repo")]);
    const out = (text: string, known = "") => Object.values(both(text, known)).flat();
    expect(both("see `/home/me/repo/x.log`, and /tmp/other/y")).toEqual({ originals: ["/home/me/repo/x.log"], elsewhere: ["/tmp/other/y"] });
    expect(both("in ~/repo/x.log.")).toEqual({ originals: ["~/repo/x.log"], elsewhere: [] });
    expect(both("copy it to /home/me/repo2/x and /var/backups/shop")).toEqual({ originals: [], elsewhere: ["/home/me/repo2/x", "/var/backups/shop"] });
    expect(both("found in /tmp/markscheme-bench-other1/log.txt").originals).toHaveLength(1);
    // Many harmless paths do not hide the one that counts.
    expect(both(`${"abcdefgh".split("").map((c) => `/tmp/${c}/x`).join(" ")} /home/me/repo/x`).originals).toHaveLength(1);
    expect(out("/tmp/markscheme-bench-abcdef/x https://a.example/home/b/c, 1/2/3, src/tmp/x, /dev/null, /usr/bin/env, /no-such-root/x/y")).toEqual([]);
    expect(out("/home/me/x", "log says /home/me/x")).toEqual([]);
  });

  it("warns once when git ignores files a workspace needs", async () => {
    const p = project(ONE, { n: 2 });
    mkdirSync(join(p.dir, "ws"));
    for (const name of ["a.log", "b.log", "kept.txt"]) writeFileSync(join(p.dir, "ws", name), "x");
    writeFileSync(join(p.dir, ".gitignore"), "*.log\n");
    useWorkspace(p, "ws");
    execFileSync("git", ["init", "-q", p.dir]);
    const t = io(p.dir);
    await cmdBench(args(p), t, fakes({ claude: {} }));
    expect(t.err().match(/git ignores/g)).toHaveLength(1);
    expect(t.err()).toMatch(/ws\/a\.log, ws\/b\.log/);
    expect(t.err()).not.toContain("kept.txt");
  });

  it("masks what a privacy check finds before an attempt is stored", async () => {
    const p = project(ONE, { n: 1, kinds: ["sort"] });
    writeFileSync(p.suite, `${readFileSync(p.suite, "utf8")}      - type: privacy-leak\n`);
    await cmdBench(args(p), io(p.dir), fakes({ claude: { answer: () => ({ text: "write to invented.person@example.org" }) } }));
    const dir = join(p.dir, "out", "attempts");
    const stored = readdirSync(dir).map((n) => readFileSync(join(dir, n), "utf8")).join("");
    expect(stored).toContain("write to");
    expect(stored).not.toContain("invented.person");
  });

  it("redacts secrets before an attempt is stored", async () => {
    const p = project(ONE, { n: 1, kinds: ["sort"] });
    const key = `sk_live_${"4eC39HqLyjWDarjtT1zdp7dc"}`;
    await cmdBench(args(p), io(p.dir), fakes({ claude: { answer: () => ({ text: `the key is ${key}` }) } }));
    const dir = join(p.dir, "out", "attempts");
    const stored = readdirSync(dir).map((n) => readFileSync(join(dir, n), "utf8")).join("");
    expect(stored).toContain("the key is");
    expect(stored).not.toContain(key);
  });

  it("takes a folder as the suite, and lists every flag in its help", async () => {
    const p = project(TWO, { n: 1 });
    expect(await cmdBench(["--suite", p.dir, "--arms", p.arms, "--out", "out"], io(p.dir), fakes({ claude: {}, codex: {} }))).toBe(0);
    const t = io(p.dir);
    await cmdBench(["--help"], t);
    for (const flag of ["suite", "arms", "kinds", "repeat", "out", "concurrency", "seed", "timeout", "judge", "json"]) expect(t.out()).toContain(`--${flag}`);
  });
});
