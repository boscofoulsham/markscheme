// What makes an arm's results doubtful, that `choose` never picks such an arm, and that that what is stored stands.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { appIdentity, filesNamed } from "../src/bench/app.ts";
import { loadArms } from "../src/bench/arms.ts";
import { cmdBench, cmdChoose } from "../src/bench/index.ts";
import { isFloating, modelMatches } from "../src/bench/problems.ts";
import { runBench } from "../src/bench/run.ts";
import { parseBench } from "../src/bench/schema.ts";
import { loadSuite } from "../src/config.ts";
import type { Judge, JudgeRequest } from "../src/types.ts";
import { caseIdOf, fakes, io, project, type FakeArm, type Project } from "./bench-helpers.ts";

const BOTH = `arms:
  - id: clean
    adapter: codex
    model: other
  - id: doubtful
    adapter: claude
    model: claude-opus-5-6
`;
const ONE = BOTH.slice(0, BOTH.indexOf("  - id: doubtful"));
const args = (p: Project, ...more: string[]) => ["--suite", p.suite, "--arms", p.arms, "--out", "out", "--concurrency", "1", ...more];
const read = (p: Project, name = "bench.json") => parseBench(readFileSync(join(p.dir, "out", name), "utf8"));
const names = (p: Project, folder = "") => readdirSync(join(p.dir, "out", folder)).sort();
const contents = (p: Project) => new Map(names(p, "attempts").map((n) => [n, readFileSync(join(p.dir, "out", "attempts", n), "utf8")]));

/** A killed process that nothing has reaped yet (a zombie) counts as stopped. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0] !== "Z";
  } catch {
    return process.platform !== "linux";
  }
}

async function choose(p: Project, ...more: string[]) {
  const t = io(p.dir);
  await cmdChoose(["--bench", "out/bench.json", "--kind", "sort", "--json", ...more], t);
  return JSON.parse(t.out()) as { arm: string | null; reason: string; confidence: string; alternatives: Array<{ arm: string; reason: string }>; judge: string | null };
}

/** The clean arm gets one case wrong; the doubtful one gets everything right but for what `answer` changes. */
const clean: FakeArm = { lab: "openai", answer: (req) => (caseIdOf(req) === "sort-2" ? { text: "wrong" } : {}) };
const last = (req: Parameters<NonNullable<FakeArm["answer"]>>[0]) => caseIdOf(req) === "sort-8";
/** The suite's folder in the test that is running. */
let here = "";
const ways: Array<[string, RegExp, FakeArm, { arms?: string; more?: string[] }?]> = [
  ["was not signed in", /none of the 8 attempts.*no login/, { signIn: { state: "not_signed_in", reason: "no login" } }],
  ["hit a usage limit before the end", /1 of 8 attempts.*usage limit/, { answer: (_r, n) => (n === 8 ? { status: "skipped", reason: "usage limit reached" } : {}) }],
  ["hit a limit on a repeat", /1 of 16 attempts.*usage limit/, { answer: (_r, n) => (n === 16 ? { status: "skipped", reason: "usage limit reached" } : {}) }, { more: ["--repeat", "2"] }],
  ["broke the judge on one answer", /not judged on 1 answer/, { answer: (req) => (last(req) ? { text: `ok ${caseIdOf(req)} JUDGEBREAK` } : {}) }],
  ["broke the judge on one repeat", /not judged on 1 answer/, { answer: (req, n) => ({ text: `ok ${caseIdOf(req)}${n === 16 ? " JUDGEBREAK" : ""}` }) }, { more: ["--repeat", "2"] }],
  ["was answered by another model", /claude-opus-5-6.*asked.*claude-sonnet-5-6 answered 1 of/, { answer: (req) => (last(req) ? { model: "claude-sonnet-5-6" } : {}) }],
  ["was answered by another version", /asked/, { answer: () => ({ model: "claude-opus-5-5" }) }],
  ["was answered by another family than its alias", /asked/, { answer: () => ({ model: "claude-sonnet-5-6" }) }, { arms: BOTH.replace("claude-opus-5-6", "opus") }],
  ["did not say which model answered", /asked.*did not say/, { answer: () => ({ model: "claude-default" }) }],
  ["had two default models", /more than one model/, { answer: (_r, n) => ({ model: n > 4 ? "new-1" : "old-1" }) }, { arms: BOTH.replace("    model: claude-opus-5-6\n", "") }],
  ["had its effort ignored", /not applied.*Unknown --effort/, { answer: (req) => (last(req) ? { notApplied: ["Warning: Unknown --effort value"] } : {}) }],
  ["looked in the suite's own folder", /own folder.*sort-8/, { answer: (req) => (last(req) ? { text: `ok ${caseIdOf(req)} from ${here}/markscheme.yml` } : {}) }],
  ["looked in another attempt's folder", /own folder.*sort-8/, { answer: (req) => (last(req) ? { text: `ok ${caseIdOf(req)} from /tmp/markscheme-bench-other1/x.txt` } : {}) }],
  ["failed every time", /every attempt failed.*crashed/, { answer: () => ({ status: "error", reason: "crashed", ms: 1 }) }, { more: ["--min-quality-0"] }],
];

describe("an arm with doubtful attempts", () => {
  it.each(ways)("that %s is never chosen over a slightly worse clean arm", async (_name, problem, doubtful, extra = {}) => {
    const p = project(extra.arms ?? BOTH, { kinds: ["sort"], n: 8 });
    here = p.dir;
    mkdirSync(join(p.dir, "ws"));
    writeFileSync(join(p.dir, "ws", "a.txt"), "x");
    writeFileSync(
      p.suite,
      readFileSync(p.suite, "utf8")
        .replace(/ {4}assert:/g, "    vars:\n      workspace: ws\n    assert:")
        .replace(/type: equals\n(.*)/g, "type: contains\n$1\n      - type: llm-rubric\n        value: is right"),
    );
    writeFileSync(join(p.dir, "judge.json"), JSON.stringify({ bySubstring: { JUDGEBREAK: { $error: "broken" } }, default: { pass: true, score: 1, reason: "fine" } }));
    const more = (extra.more ?? []).filter((m) => m !== "--min-quality-0");
    await cmdBench(args(p, "--judge", `mock:${join(p.dir, "judge.json")}`, ...more), io(p.dir), fakes({ codex: clean, claude: { lab: "anthropic", ...doubtful } }));
    const arm = read(p).arms.find((a) => a.id === "doubtful")!;
    expect(arm.kinds["sort"]!.problems.join("; ")).toMatch(problem);
    expect(read(p).arms.find((a) => a.id === "clean")!.kinds["sort"]!.problems).toEqual([]);
    for (const prefer of ["quality", "speed", "tokens"]) {
      const c = await choose(p, "--prefer", prefer, "--min-quality", "0");
      expect(c.arm).toBe("clean");
      expect(c.alternatives.find((a) => a.arm === "doubtful")!.reason).toMatch(problem);
    }
    expect(readFileSync(join(p.dir, "out", "bench.md"), "utf8")).toMatch(/choose` will not pick[^#]*doubtful/);
  });

  /** Every way an attempt can end, beside those in `ways`. */
  const ends: typeof ways = [
    ...ways,
    ["was right every time", /^$/, {}],
    ["was wrong", /^$/, { answer: (req) => (last(req) ? { text: "wrong" } : {}) }],
    ["errored", /^$/, { answer: (req) => (last(req) ? { status: "error", reason: "crashed", ms: 1 } : {}) }],
    ["errored while the app was overloaded", /^$/, { answer: (req) => (last(req) ? { status: "error", reason: "claude failed: request timed out", ms: 5 } : {}) }],
    ["timed out", /^$/, { answer: (req) => (last(req) ? { status: "error", reason: "timed out", ms: 600_000 } : {}) }],
    ["hit a limit half way", /5 of 8 attempts.*usage limit/, { answer: (_r, n) => (n > 3 ? { status: "skipped", reason: "usage limit reached" } : {}) }],
  ];
  it.each(ends)("that %s is no better for running the same command again, but for gaps that are counted", async (_name, problem, doubtful, extra = {}) => {
    const p = project(extra.arms ?? BOTH, { kinds: ["sort"], n: 8 });
    here = p.dir;
    writeFileSync(p.suite, readFileSync(p.suite, "utf8").replace(/type: equals\n(.*)/g, "type: contains\n$1\n      - type: llm-rubric\n        value: is right"));
    const judge = join(p.dir, "judge.json");
    writeFileSync(judge, JSON.stringify({ bySubstring: { JUDGEBREAK: { $error: "broken" } }, default: { pass: true, score: 1, reason: "fine" } }));
    const same = args(p, "--judge", `mock:${judge}`, ...(extra.more ?? []).filter((m) => m !== "--min-quality-0"));
    const first = fakes({ codex: clean, claude: doubtful });
    await cmdBench(same, io(p.dir), first);
    const arm = () => read(p).arms.find((a) => a.id === "doubtful")!;
    const before = arm();
    expect(before.kinds["sort"]!.problems.join("; ")).toMatch(problem);
    const stored = contents(p);

    writeFileSync(judge, JSON.stringify({ default: { pass: true, score: 1, reason: "fine" } }));
    const again = fakes({ codex: {}, claude: {} });
    for (let i = 0; i < 2; i++) await cmdBench(same, io(p.dir), again);
    const [after, kind] = [arm(), arm().kinds["sort"]!];
    for (const [name, text] of stored) expect(contents(p).get(name)).toBe(text);
    // Only what has no outcome is run, and each start after the first is counted.
    expect(again.calls).toHaveLength(before.planned - before.completed);
    const judgedAgain = before.unjudged;
    expect(kind.rerun).toBe(first.calls.filter((c) => c.adapter === "claude").length - before.completed + judgedAgain);
    if (before.completed === before.planned && judgedAgain === 0) {
      expect(after.quality?.mean ?? 0).toBeLessThanOrEqual(before.quality?.mean ?? 0);
      expect(kind.problems).toEqual(before.kinds["sort"]!.problems);
    }
    const c = await choose(p, "--min-quality", "0");
    expect(c.judge).toBe(read(p).judge);
    expect(readFileSync(join(p.dir, "out", "bench.md"), "utf8")).toContain("Judge: mock");
    if (kind.rerun > 0) {
      expect(c.confidence).toBe("weak");
      expect(c.reason).toMatch(new RegExp(`doubtful had ${kind.rerun} attempts? .*second`));
      expect(readFileSync(join(p.dir, "out", "bench.md"), "utf8")).toMatch(/doubtful: \d+ attempts?.*second/);
    }
  });

  it("whose attempt keeps meeting a usage limit has it not made, never as a 0, and may go on after the reset", async () => {
    const p = project(BOTH, { kinds: ["sort"], n: 8 });
    const limited: FakeArm = { answer: (req) => (caseIdOf(req) === "sort-1" ? { status: "skipped", reason: "claude has reached a usage limit" } : {}) };
    for (let i = 0; i < 4; i++) {
      const t = io(p.dir);
      await cmdBench(args(p), t, fakes({ codex: clean, claude: limited }));
      expect(t.err()).toMatch(/doubtful.*wait until the limit resets, then run the same command again/i);
    }
    const arm = () => read(p).arms[1]!;
    expect(arm()).toMatchObject({ status: "incomplete", errors: 0, kinds: { sort: { rerun: 1 } } });
    expect(arm().kinds["sort"]!.problems.join()).toMatch(/not made.*usage limit/);
    expect(arm().quality!.mean).toBe(1);
    expect(readFileSync(join(p.dir, "out", "bench.md"), "utf8")).toMatch(/doubtful.*wait until the limit resets, then run the same command again/i);
    await cmdBench(args(p), io(p.dir), fakes({ codex: {}, claude: {} }));
    expect(arm()).toMatchObject({ status: "complete", errors: 0, kinds: { sort: { problems: [], rerun: 1 } } });
    expect((await choose(p)).confidence).toBe("weak");
  });

  it("is seen to name the suite's folder without a workspace too", async () => {
    const p = project(BOTH, { kinds: ["sort"], n: 8 });
    await cmdBench(args(p), io(p.dir), fakes({ codex: clean, claude: { answer: () => ({ text: `see ${p.dir}/markscheme.yml` }) } }));
    expect(read(p).arms[1]!.kinds["sort"]!.problems.join()).toMatch(/own folder.*on 8 answers/);
  });

  it("is not one that only suggests a path somewhere else", async () => {
    const p = project(BOTH, { kinds: ["sort"], n: 8 });
    mkdirSync(join(p.dir, "ws"));
    writeFileSync(join(p.dir, "ws", "a.txt"), "x");
    writeFileSync(p.suite, readFileSync(p.suite, "utf8").replace(/ {4}assert:/g, "    vars:\n      workspace: ws\n    assert:").replace(/type: equals/g, "type: contains"));
    await cmdBench(args(p), io(p.dir), fakes({ codex: clean, claude: { answer: (req) => ({ text: `ok ${caseIdOf(req)}, keep them in /var/backups/shop` }) } }));
    expect(read(p).arms[1]).toMatchObject({ outside: 0, kinds: { sort: { problems: [] } } });
    expect((await choose(p)).arm).toBe("doubtful");
    const md = readFileSync(join(p.dir, "out", "bench.md"), "utf8");
    expect(md).toMatch(/doubtful: named a path outside its folder.*\/var\/backups\/shop/);
    expect(md).not.toMatch(/## Problems/);
  });

  it("is left out for a problem choose has never heard of", async () => {
    const p = project(BOTH, { kinds: ["sort"], n: 8 });
    await cmdBench(args(p), io(p.dir), fakes({ codex: clean, claude: {} }));
    expect((await choose(p)).arm).toBe("doubtful");
    const file = join(p.dir, "out", "bench.json");
    const bench = JSON.parse(readFileSync(file, "utf8"));
    bench.arms[1].kinds.sort.problems = ["the moon was full"];
    writeFileSync(file, JSON.stringify(bench));
    const c = await choose(p);
    expect(c.arm).toBe("clean");
    expect(c.alternatives[0]!.reason).toContain("the moon was full");
  });

  it("is not one that errored: that is a failure, which scores 0", async () => {
    const p = project(BOTH, { kinds: ["sort"], n: 8 });
    await cmdBench(args(p), io(p.dir), fakes({ codex: clean, claude: { answer: (req) => (Number(caseIdOf(req).at(-1)) < 4 ? { status: "error", reason: "timed out", ms: 600_000 } : {}) } }));
    const arm = read(p).arms[1]!;
    expect(arm.kinds["sort"]).toMatchObject({ problems: [], quality: { mean: 5 / 8 } });
    expect((await choose(p)).arm).toBe("clean");
  });

  it("cannot push a clean arm out through its cases of another kind", async () => {
    const p = project(BOTH, { kinds: ["count", "sort"], n: 8 });
    // Both right on sort. On count the second is right, but looked outside, and the first is wrong.
    const f = fakes({
      codex: { answer: (req) => (caseIdOf(req).startsWith("count") ? { text: "wrong" } : {}) },
      claude: { answer: (req) => (caseIdOf(req).startsWith("count") ? { notApplied: ["ignored effort"] } : { ms: 900 }) },
    });
    await cmdBench(args(p), io(p.dir), f);
    expect(read(p).comparisons.find((c) => c.scope === "all" && c.metric === "quality")!.verdict).toBe("b better");
    expect((await choose(p)).arm).toBe("clean");
  });

  it("without a judge, has no full score for anyone", async () => {
    const p = project(ONE, { kinds: ["sort"], n: 8 });
    writeFileSync(p.suite, readFileSync(p.suite, "utf8").replace(/(value: "ok sort-1")/, "$1\n      - type: llm-rubric\n        value: polite"));
    await cmdBench(args(p, "--judge", "none"), io(p.dir), fakes({ codex: {} }));
    expect((await choose(p)).reason).toMatch(/problem/);
    expect(read(p).arms[0]!.kinds["sort"]!.problems.join()).toMatch(/not judged on 1 answer/);
  });
});

describe("models", () => {
  it.each([
    ["claude-opus-5-6", "claude-opus-5-6", true],
    ["claude-opus-5-6", "claude-opus-5-6-20260901", true],
    ["claude-opus-5-6[1m]", "claude-opus-5-6", true],
    ["anthropic/claude-opus-5.6", "claude-opus-5-6", true],
    ["claude-opus-5-6-20260901", "claude-opus-5-6-20261001", false],
    ["claude-opus-5-6", "claude-opus-5", false],
    ["claude-opus-5", "claude-opus-5-6", false],
    ["claude-opus-5-6", "claude-sonnet-5-6", false],
    ["haiku", "claude-haiku-5-5", true],
    ["sonnet[1m]", "claude-sonnet-5-6", true],
    ["haiku", "claude-sonnet-5-6", false],
    ["sonnet[1m]", "claude-haiku-5-5", false],
    ["default", "claude-sonnet-5-6", true],
  ])("asked for %s, %s answered: %s", (asked, reported, same) => {
    expect(modelMatches(asked, reported)).toBe(same);
  });
});

describe("names that may move", () => {
  it.each([[undefined, true], ["sonnet", true], ["sonnet[1m]", true], ["claude-sonnet-latest", true], ["claude-sonnet-5-6", false], ["claude-sonnet-5-6[1m]", false]])("%s: %s", (model, floating) => {
    expect(isFloating(model)).toBe(floating);
  });
});

describe("settings an app does not have", () => {
  it.each([
    ["claude", "effort: minimal", /doubtful.*claude has no effort level "minimal".*low, medium/],
    ["gemini", "effort: low", /gemini has no effort setting/],
  ])("%s with %s is refused before anything is spent", async (adapter, setting, message) => {
    const p = project(BOTH.replace("adapter: claude\n    model: claude-opus-5-6", `adapter: ${adapter}\n    ${setting}`));
    const f = fakes({ codex: {}, claude: {}, gemini: {} });
    await expect(cmdBench(args(p), io(p.dir), f)).rejects.toThrow(message);
    expect(f.calls).toHaveLength(0);
  });

  it("refuses a model or effort that the generic command has no place for", async () => {
    const p = project("arms:\n  - { id: a, adapter: generic, effort: low }\n");
    const t = io(p.dir);
    t.env = { MARKSCHEME_HOME: p.dir, MARKSCHEME_GENERIC_COMMAND: "node agent.mjs {model}" };
    await expect(cmdBench(args(p), t, fakes({ generic: {} }))).rejects.toThrow(/\{effort\}/);
    writeFileSync(p.arms, "arms:\n  - { id: a, adapter: generic, model: x }\n");
    expect(await cmdBench(args(p), t, fakes({ generic: {} }))).toBe(0);
  });

  it("does not pass on what points at the suite, its project or the current folder", async () => {
    const p = project(ONE);
    mkdirSync(join(p.dir, "bin"));
    symlinkSync(join(p.dir, "bin"), join(p.dir, "..", `${basename(p.dir)}-link`));
    const t = io(p.dir);
    t.env = { PATH: ["/usr/bin", join(p.dir, "bin"), join(p.dir, "..", `${basename(p.dir)}-link`), "bin", process.cwd(), "/bin"].join(delimiter), GIT_DIR: "/x", GIT_CONFIG_COUNT: "0", NODE_OPTIONS: "--import=/x" };
    let seen: Record<string, string | undefined> = {};
    const f = fakes({ codex: {} });
    await cmdBench(args(p), t, { getAdapter: (id, env) => ((seen = env), f.getAdapter(id)) });
    expect(seen).toEqual({ PATH: ["/usr/bin", "/bin"].join(delimiter), MARKSCHEME_CHECKING: "1" });
  });

  it("does not pass on an effort level from the environment", async () => {
    const p = project(ONE);
    const t = io(p.dir);
    t.env = { CLAUDE_CODE_EFFORT_LEVEL: "max", KEEP: "1" };
    let seen: Record<string, string | undefined> = {};
    const f = fakes({ codex: {} });
    await cmdBench(args(p), t, { getAdapter: (id, env) => ((seen = env), f.getAdapter(id)) });
    expect(seen).toEqual({ KEEP: "1", MARKSCHEME_CHECKING: "1" });
  });
});

describe("what is stored", () => {
  const at = (version: string | null) => ({ ...fakes({ codex: {} }), appIdentity: async () => version });

  it("belongs to one comparison: any difference stops bench before it runs anything, and says what it is", async () => {
    const p = project(ONE);
    await cmdBench(args(p), io(p.dir), at("1.0"));
    const before = contents(p);
    const [suite, arms] = [p.suite, p.arms].map((f) => readFileSync(f, "utf8")) as [string, string];
    const stops = async (what: RegExp, deps: ReturnType<typeof at>, ...more: string[]) => {
      const run = cmdBench(args(p, ...more), io(p.dir), deps);
      await expect(run).rejects.toThrow(what);
      await expect(run).rejects.toThrow(/--out/);
      expect(deps.calls).toHaveLength(0);
      writeFileSync(p.suite, suite);
      writeFileSync(p.arms, arms);
    };
    const same = () => at("1.0");
    await stops(/codex.*1\.0.*1\.1/, at("1.1"));
    await stops(/codex.*1\.0.*not known/, at(null));
    await stops(/--timeout.*600.*900/, same(), "--timeout", "900");
    await stops(/--timeout.*600.*30/, same(), "--timeout", "30");
    await stops(/--repeat.*1.*2/, same(), "--repeat", "2");
    writeFileSync(p.suite, suite.replace("name: invented", "name: another"));
    await stops(/suite.*invented.*another/, same());
    writeFileSync(p.suite, suite.replace('input: "case sort-1"', 'input: "case sort-9"'));
    await stops(/case "sort-1"/, same());
    writeFileSync(p.arms, arms.replace("model: other", "model: newer"));
    await stops(/arm "clean".*other.*newer/, same());
    writeFileSync(p.arms, `${arms}  - id: more\n    adapter: codex\n`);
    await stops(/arm "more"/, same());
    expect(contents(p)).toEqual(before);
    const f = same();
    await cmdBench(args(p), io(p.dir), f);
    expect(f.calls).toHaveLength(0);
  });

  it("holds each verdict as it arrives, and only the check without one is asked again", async () => {
    const p = project(ONE, { kinds: ["sort"], n: 1 });
    writeFileSync(p.suite, `${readFileSync(p.suite, "utf8")}      - type: llm-rubric\n        value: is polite\n      - type: llm-rubric\n        value: is BREAK short\n`);
    const asked: string[] = [];
    let [pass, down] = [false, true];
    const run = async (id: string) => {
      const judge: Judge = {
        id,
        available: () => true,
        async judge<T>({ rubric }: JudgeRequest) {
          asked.push(rubric.includes("BREAK") ? "short" : "polite");
          if (down && asked.at(-1) === "short") return { status: "error", reason: "down" };
          return { status: "ok", output: { pass, score: Number(pass), reason: "so" } as T, model: "m", cached: false };
        },
      };
      const bench = await runBench({
        suite: await loadSuite(p.suite), suiteDir: p.dir, suiteFile: p.suite, arms: loadArms(p.arms), kinds: new Map(), outDir: join(p.dir, "out"),
        repeat: 1, seed: 1, concurrency: 1, timeoutMs: 60_000, judge, getAdapter: fakes({ codex: {} }).getAdapter, appIdentity: async () => null, filesNamed: () => ({}),
      });
      return { arm: bench.arms[0]!, asked: asked.splice(0) };
    };
    const first = await run("one");
    expect(first).toMatchObject({ arm: { unjudged: 1 }, asked: ["polite", "short"] });
    pass = true;
    expect(await run("one")).toMatchObject({ arm: { unjudged: 1 }, asked: ["short"] });
    down = false;
    for (const more of [["short"], []]) {
      const { arm, asked: now } = await run("one");
      expect(now).toEqual(more);
      expect(arm).toMatchObject({ unjudged: 0, quality: { mean: 2 / 3 }, passRate: { mean: 0 }, kinds: { unspecified: { rerun: 1 } } });
    }
    // Another judge starts afresh, and the first one's verdicts are still there.
    expect(await run("two")).toMatchObject({ arm: { quality: { mean: 1 }, kinds: { unspecified: { rerun: 0 } } }, asked: ["polite", "short"] });
    expect(await run("one")).toMatchObject({ arm: { quality: { mean: 2 / 3 } }, asked: [] });
  });

  it("is regrouped, at no cost, when the kinds are named or changed later", async () => {
    const p = project(ONE, { kinds: ["sort"], n: 4 });
    const kinds = readFileSync(join(p.dir, "kinds.yml"), "utf8");
    rmSync(join(p.dir, "kinds.yml"));
    await cmdBench(args(p), io(p.dir), at("1.0"));
    expect(Object.keys(read(p).arms[0]!.kinds)).toEqual(["unspecified"]);
    for (const [text, expected] of [[kinds, ["sort"]], [kinds.replace("sort-1: sort", "sort-1: other"), ["other", "sort"]]] as const) {
      writeFileSync(join(p.dir, "kinds.yml"), text);
      const f = at("1.0");
      await cmdBench(args(p), io(p.dir), f);
      expect(f.calls).toHaveLength(0);
      expect(Object.keys(read(p).arms[0]!.kinds)).toEqual(expected);
    }
  });

  it("allows another token weight, and an app that has made no attempt yet to appear", async () => {
    const p = project(BOTH, { kinds: ["sort"], n: 2 });
    const versions: Record<string, string | null> = { codex: "1.0", claude: null };
    const run = async (claude: FakeArm) => {
      const f = fakes({ codex: {}, claude });
      await cmdBench(args(p), io(p.dir), { ...f, appIdentity: async (id) => versions[id] ?? null });
      return f.calls.length;
    };
    expect(await run({ signIn: { state: "not_installed", reason: "not there" } })).toBe(2);
    versions["claude"] = "3.0";
    writeFileSync(p.arms, BOTH.replace("model: other", "model: other\n    token_weight: 2"));
    expect(await run({})).toBe(2);
    expect(read(p).arms[0]!.tokenWeight).toBe(2);
    versions["claude"] = "3.1";
    await expect(run({})).rejects.toThrow(/claude was 3\.0, now 3\.1/);
  });

  it("has a problem when the app changed its version during the run, also after it is changed back", async () => {
    const p = project(ONE, { kinds: ["sort"], n: 2 });
    let version = "1.0";
    const deps = { ...fakes({ codex: { answer: () => ((version = "1.1"), {}) } }), appIdentity: async () => version };
    await cmdBench(args(p), io(p.dir), deps);
    const problems = () => read(p).arms[0]!.kinds["sort"]!.problems.join();
    expect(problems()).toMatch(/codex.*1\.0.*1\.1.*during the run/);
    version = "1.0";
    await cmdBench(args(p), io(p.dir), deps);
    expect(problems()).toMatch(/1\.1/);
  });

  it("is not blocked by a named file that was not there at first", async () => {
    const p = project(ONE.replace("codex", "generic"));
    const files: Record<string, string> = {};
    const deps = { ...fakes({ generic: {} }), filesNamed: () => ({ ...files }) };
    await cmdBench(args(p), io(p.dir), deps);
    files["/x/new.log"] = "1";
    await cmdBench(args(p), io(p.dir), deps);
    expect(readFileSync(join(p.dir, "out", "bench.md"), "utf8")).toMatch(/new\.log/);
  });

  it("says why attempts failed, with counts, and when that looks like the service", async () => {
    const p = project(BOTH, { kinds: ["sort"], n: 8 });
    const fail = (...reasons: string[]): FakeArm => ({ answer: (_r, n) => (n <= reasons.length ? { status: "error", reason: reasons[n - 1]!, ms: 5 } : {}) });
    await cmdBench(args(p), io(p.dir), fakes({ codex: fail("codex failed: bad flag", "codex failed: API Error: 529 overloaded"), claude: fail("claude failed: API Error: 529 id 12ab34cd", "claude failed: API Error: 529 id 99ff00aa", "claude failed: connect ECONNREFUSED") }));
    const [a, b] = read(p).arms;
    expect(b!.errorReasons).toEqual([{ reason: "claude failed: API Error: 529 id 12ab34cd", count: 2 }, { reason: "claude failed: connect ECONNREFUSED", count: 1 }]);
    expect(a!.errorReasons).toHaveLength(2);
    const md = readFileSync(join(p.dir, "out", "bench.md"), "utf8");
    expect(md).toMatch(/## Errors[^#]*doubtful: 2 x claude failed: API Error: 529/);
    expect(md).toMatch(/errors of doubtful all look like the network or the service.*new --out/i);
    expect(md).not.toMatch(/errors of clean/i);
    const c = await choose(p, "--min-quality", "0.7");
    expect(c.arm).toBe("clean");
    expect(c.alternatives.find((x) => x.arm === "doubtful")!.reason).toMatch(/3 errors or time-outs.*network or the service/);
  });

  it("counts by the first outcome when two runs at once left two", async () => {
    const p = project(ONE, { kinds: ["sort"], n: 1 });
    await cmdBench(args(p), io(p.dir), fakes({ codex: { answer: () => ({ text: "wrong" }) } }));
    const name = names(p, "attempts").find((n) => n.endsWith(".1.json"))!;
    const later = { ...JSON.parse(contents(p).get(name)!), at: "2099-01-01T00:00:00.000Z", output: "ok sort-1", checks: [] };
    writeFileSync(join(p.dir, "out", "attempts", name.replace(".1.", ".2.")), JSON.stringify(later));
    await cmdBench(args(p), io(p.dir), fakes({ codex: {} }));
    expect(read(p).arms[0]!.quality!.mean).toBe(0);
  });

  it("is not added to a folder from before there was a record, nor to one with other files of that name", async () => {
    const p = project(ONE);
    mkdirSync(join(p.dir, "out", "attempts"), { recursive: true });
    const refused = async () => {
      const f = at("1.0");
      await expect(cmdBench(args(p), io(p.dir), f)).rejects.toThrow(/--out/);
      expect(f.calls).toHaveLength(0);
    };
    writeFileSync(join(p.dir, "out", "attempts", "x.json"), "{}");
    await refused();
    rmSync(join(p.dir, "out", "attempts", "x.json"));
    writeFileSync(join(p.dir, "out", "bench.md"), "my own notes");
    await refused();
    expect(readFileSync(join(p.dir, "out", "bench.md"), "utf8")).toBe("my own notes");
    rmSync(join(p.dir, "out", "bench.md"));
    await cmdBench(args(p), io(p.dir), at("1.0"));
    writeFileSync(join(p.dir, "out", "comparison.json"), "half");
    await refused();
  });

  it("leaves out a named file that changes while an attempt runs, and says so", async () => {
    const p = project(ONE.replace("codex", "generic"));
    const files: Record<string, string> = { "/x/agent.sh": "a", "/x/log.txt": "0" };
    let n = 0;
    const deps = { ...fakes({ generic: { answer: () => ((files["/x/log.txt"] = String(++n)), {}) } }), filesNamed: () => ({ ...files }) };
    await cmdBench(args(p), io(p.dir), deps);
    files["/x/log.txt"] = "later";
    await cmdBench(args(p), io(p.dir), deps);
    expect(deps.calls).toHaveLength(8);
    expect(readFileSync(join(p.dir, "out", "bench.md"), "utf8")).toMatch(/clean: .*changed while an attempt ran: log\.txt/);
    files["/x/agent.sh"] = "b";
    await expect(cmdBench(args(p), io(p.dir), deps)).rejects.toThrow(/agent\.sh/);
  });

  it("keeps an earlier judge's verdicts, and does not ask that judge again", async () => {
    const p = project(ONE, { n: 1, kinds: ["sort"] });
    writeFileSync(p.suite, readFileSync(p.suite, "utf8").replace(/(value: "ok sort-1")/, "$1\n      - type: llm-rubric\n        value: polite"));
    const judge = (name: string, pass: boolean) => {
      const file = join(p.dir, `${name}.json`);
      writeFileSync(file, JSON.stringify({ default: { pass, score: Number(pass), reason: "so" } }));
      return ["--judge", `mock:${file}`];
    };
    const [a, b] = [judge("a", true), judge("b", false)];
    const f = fakes({ codex: {} });
    await cmdBench(args(p, ...a), io(p.dir), f);
    const before = contents(p);
    await cmdBench(args(p, ...b), io(p.dir), f);
    for (const [name, text] of before) expect(contents(p).get(name)).toBe(text);
    const t = io(p.dir);
    await cmdBench(args(p, ...a), t, f);
    expect(t.err()).not.toMatch(/judged again/);
    expect(f.calls).toHaveLength(1);
    // A judge that gave a verdict the first time it was asked is no second try.
    expect(read(p).arms[0]!.kinds["sort"]!.rerun).toBe(0);
  });

  it("holds no leak in the reason or the notes either", async () => {
    const p = project(BOTH, { kinds: ["sort"], n: 1 });
    writeFileSync(p.suite, `${readFileSync(p.suite, "utf8")}      - type: privacy-leak\n`);
    const key = `sk_live_${"4eC39HqLyjWDarjtT1zdp7dc"}`;
    const said = `invented.person@example.org has ${key}`;
    const t = io(p.dir);
    await cmdBench(args(p), t, fakes({ codex: { answer: () => ({ notes: [said], notApplied: [said] }) }, claude: { answer: () => ({ status: "error", reason: said, ms: 1 }) } }));
    const all = [...contents(p).values(), ...["bench.json", "bench.md"].map((n) => readFileSync(join(p.dir, "out", n), "utf8")), t.out(), t.err()].join("\n");
    expect(all).toContain(" has ");
    expect(all).not.toContain("invented.person");
    expect(all).not.toContain(key);
  });
});

describe("what is given to the agent", () => {
  const withWorkspace = (p: Project) => writeFileSync(p.suite, readFileSync(p.suite, "utf8").replace(/ {4}assert:/g, "    vars:\n      workspace: ws\n    assert:"));

  it("is the folder a link leads to, and an empty one is refused", async () => {
    const p = project(ONE, { kinds: ["sort"], n: 1 });
    mkdirSync(join(p.dir, "real"));
    symlinkSync("real", join(p.dir, "ws"));
    withWorkspace(p);
    await expect(cmdBench(args(p), io(p.dir), fakes({ codex: {} }))).rejects.toThrow(/ws has no files/);
    symlinkSync("/etc/hostname", join(p.dir, "real", "link"));
    await expect(cmdBench(args(p), io(p.dir), fakes({ codex: {} }))).rejects.toThrow(/ws has no files/);
    writeFileSync(join(p.dir, "real", "data.txt"), "x");
    let seen: string[] = [];
    await cmdBench(args(p), io(p.dir), fakes({ codex: { answer: (req) => ((seen = readdirSync(req.cwd)), {}) } }));
    expect(seen).toEqual(["data.txt"]);
  });

  it("is removed when the run is interrupted", async () => {
    const p = project(ONE, { kinds: ["sort"], n: 1 });
    const script = join(p.dir, "run.ts");
    const src = join(import.meta.dirname, "..", "src", "bench", "index.ts");
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs";
import { cmdBench } from ${JSON.stringify(src)};
const adapter = { id: "codex", lab: "openai", provenLive: false, signIn: async () => ({ state: "ready" }), run: (req) => { writeFileSync(${JSON.stringify(join(p.dir, "cwd"))}, req.cwd); return new Promise(() => setInterval(() => {}, 1000)); } };
await cmdBench(${JSON.stringify(args(p))}, { stdout() {}, stderr() {}, env: {}, cwd: ${JSON.stringify(p.dir)} }, { getAdapter: () => adapter });
`,
    );
    const mark = join(p.dir, "cwd");
    const interrupted = async () => {
      rmSync(mark, { force: true });
      const child = spawn(process.execPath, [script], { stdio: "inherit" });
      const ended = new Promise((done) => child.on("exit", done));
      await expect.poll(() => existsSync(mark) && statSync(mark).size > 0, { timeout: 15_000 }).toBe(true);
      const cwd = readFileSync(mark, "utf8");
      expect(existsSync(cwd)).toBe(true);
      child.kill("SIGINT");
      await ended;
      expect(existsSync(cwd)).toBe(false);
    };
    await interrupted();
    await interrupted();
    // Cut off twice: an error, and no third start.
    const f = fakes({ codex: {} });
    await cmdBench(args(p), io(p.dir), f);
    expect(f.calls).toHaveLength(0);
    expect(read(p).arms[0]).toMatchObject({ errors: 1, kinds: { sort: { rerun: 1 } } });
  }, 30_000);

  it("is kept, and the judge stopped, when the run is interrupted while judging", async () => {
    const p = project(ONE, { kinds: ["sort"], n: 1 });
    writeFileSync(p.suite, `${readFileSync(p.suite, "utf8")}      - type: llm-rubric\n        value: polite\n`);
    const mark = join(p.dir, "judge.json");
    const bin = join(p.dir, "claude");
    writeFileSync(bin, `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(mark)}, JSON.stringify({ pid: process.pid, cwd: process.cwd() }));\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
    const script = join(p.dir, "run.ts");
    const src = join(import.meta.dirname, "..", "src", "bench", "index.ts");
    writeFileSync(
      script,
      `import { cmdBench } from ${JSON.stringify(src)};
const adapter = { id: "codex", lab: "openai", provenLive: false, signIn: async () => ({ state: "ready" }), run: async () => ({ status: "ok", text: "ok sort-1", model: "other", ms: 5, notes: [] }) };
await cmdBench(${JSON.stringify(args(p, "--judge", "claude-cli:claude-haiku-5-5"))}, { stdout() {}, stderr() {}, env: { PATH: process.env.PATH, MARKSCHEME_CLAUDE_BIN: ${JSON.stringify(bin)} }, cwd: ${JSON.stringify(p.dir)} }, { getAdapter: () => adapter });
`,
    );
    const child = spawn(process.execPath, [script], { stdio: "inherit", cwd: "/" });
    const ended = new Promise((done) => child.on("exit", done));
    await expect.poll(() => existsSync(mark) && statSync(mark).size > 0, { timeout: 15_000 }).toBe(true);
    const judge = JSON.parse(readFileSync(mark, "utf8")) as { pid: number; cwd: string };
    child.kill("SIGINT");
    await ended;
    expect(existsSync(judge.cwd)).toBe(false);
    await expect.poll(() => running(judge.pid)).toBe(false);
    // The answer was paid for: only the judge is asked on resume.
    expect(names(p, "attempts").filter((n) => n.endsWith(".json"))).toHaveLength(1);
    const fixture = join(p.dir, "fixture.json");
    writeFileSync(fixture, JSON.stringify({ default: { pass: true, score: 1, reason: "fine" } }));
    const f = fakes({ codex: {} });
    await cmdBench(args(p, "--judge", `mock:${fixture}`), io(p.dir), f);
    expect(f.calls).toHaveLength(0);
    expect(read(p).arms[0]).toMatchObject({ unjudged: 0, quality: { mean: 1 } });
  }, 20_000);

  it("notices a change in a file that the generic command names, and in the command", async () => {
    const p = project(ONE);
    const agent = join(p.dir, "agent.mjs");
    writeFileSync(agent, "one");
    const env = (command: string) => ({ MARKSCHEME_HOME: p.dir, MARKSCHEME_GENERIC_COMMAND: command });
    const commands = [`node ${agent}`, `node --import=${agent} x`].map(env);
    const before = commands.map((e) => filesNamed(e)[agent]);
    expect(before[0]).toBeTruthy();
    expect(commands.map((e) => filesNamed(e)[agent])).toEqual(before);
    writeFileSync(agent, "two");
    commands.forEach((e, i) => expect(filesNamed(e)[agent]).not.toBe(before[i]));
    const id = (command: string) => appIdentity("generic", env(command));
    expect(await id("one --x")).toBe(await id("one --x"));
    expect(await id("one --x")).not.toBe(await id("two --x"));
    expect(await id("one --x")).not.toContain("one");
  });
});

describe("choose reads bench.json", () => {
  it("and refuses one from before problems were listed", async () => {
    const p = project(ONE);
    await cmdBench(args(p), io(p.dir), fakes({ codex: {} }));
    const file = join(p.dir, "out", "bench.json");
    const bench = JSON.parse(readFileSync(file, "utf8"));
    for (const kind of Object.values(bench.arms[0].kinds) as Array<{ problems?: unknown }>) delete kind.problems;
    writeFileSync(file, JSON.stringify(bench));
    await expect(choose(p)).rejects.toThrow(/run bench again/);
  });

  it("and does not take a lab it does not know for another lab", async () => {
    const p = project(BOTH, { kinds: ["sort"], n: 8 });
    await cmdBench(args(p), io(p.dir), fakes({ codex: clean, claude: { lab: "other", labKnown: false } }));
    expect(read(p).arms[1]!.lab).toBe(null);
    const c = await choose(p, "--not-lab", "anthropic");
    expect(c.arm).toBe("clean");
    expect(c.alternatives[0]!.reason).toMatch(/lab is not known/);
    expect((await choose(p)).arm).toBe("doubtful");
  });

  it("and a kind may not be called all", async () => {
    const p = project(ONE, { kinds: ["all", "sort"] });
    await expect(cmdBench(args(p), io(p.dir), fakes({ codex: {} }))).rejects.toThrow(/"all"/);
  });

  it("and the report has no figure for pairs that are all clear", async () => {
    const p = project(BOTH, { n: 8 });
    const only = (kind: string): FakeArm => ({ answer: (req) => (caseIdOf(req).startsWith(kind) ? {} : { text: "no" }) });
    await cmdBench(args(p), io(p.dir), fakes({ codex: only("sort"), claude: only("count") }));
    const md = readFileSync(join(p.dir, "out", "bench.md"), "utf8");
    expect(md).toMatch(/clear differences in count and sort/);
    expect(md).not.toContain("Infinity");
  });
});
