// What makes an arm's results doubtful, that `choose` never picks such an arm, and that nothing stored is lost.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { appIdentity } from "../src/bench/app.ts";
import { cmdBench, cmdChoose } from "../src/bench/index.ts";
import { isFloating, modelMatches } from "../src/bench/problems.ts";
import { parseBench } from "../src/bench/schema.ts";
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
  return JSON.parse(t.out()) as { arm: string | null; reason: string; confidence: string; alternatives: Array<{ arm: string; reason: string }> };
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

  it("that errored, and is then run again without the fault, keeps its errors", async () => {
    const p = project(BOTH, { kinds: ["sort"], n: 8 });
    const crash: FakeArm = { answer: (req) => (["sort-1", "sort-3"].includes(caseIdOf(req)) ? { status: "error", reason: "claude failed: request timed out", ms: 5 } : {}) };
    await cmdBench(args(p), io(p.dir), fakes({ codex: clean, claude: crash }));
    expect((await choose(p)).arm).toBe("clean");
    const again = fakes({ codex: clean, claude: {} });
    for (const more of [[], ["--timeout", "900"]]) {
      await cmdBench(args(p, ...more), io(p.dir), again);
      expect((await choose(p)).arm).toBe("clean");
    }
    expect(again.calls).toHaveLength(0);
    expect(read(p).arms[1]).toMatchObject({ errors: 2, timeouts: 0 });
    await expect(cmdBench(args(p, "--retry-errors"), io(p.dir), again)).rejects.toThrow(/retry-errors/);
  });

  it("that timed out, and is then run again under a longer limit, says so, as does every arm", async () => {
    const p = project(BOTH, { kinds: ["sort"], n: 8 });
    const hang = (ids: string[], seconds: number, rest: FakeArm = {}): FakeArm => ({ answer: (req, n) => (ids.includes(caseIdOf(req)) ? { status: "error", reason: "timed out", ms: seconds * 1000 } : (rest.answer?.(req, n) ?? {})) });
    await cmdBench(args(p, "--timeout", "5"), io(p.dir), fakes({ codex: hang(["sort-4"], 5, clean), claude: hang(["sort-1", "sort-3", "sort-5"], 5) }));
    expect((await choose(p, "--min-quality", "0")).arm).toBe("clean");
    const same = fakes({ codex: {}, claude: {} });
    await cmdBench(args(p, "--timeout", "5"), io(p.dir), same);
    expect(same.calls).toHaveLength(0);
    // Two of the three still time out: the doubtful arm stays behind.
    const longer = fakes({ codex: clean, claude: hang(["sort-1", "sort-3"], 50) });
    await cmdBench(args(p, "--timeout", "50"), io(p.dir), longer);
    expect(longer.calls.map((c) => `${c.adapter} ${caseIdOf(c.req)}`).sort()).toEqual(["claude sort-1", "claude sort-3", "claude sort-5", "codex sort-4"]);
    expect(read(p).arms.map((a) => a.kinds["sort"]!.rerun)).toEqual([1, 3]);
    let c = await choose(p, "--min-quality", "0");
    expect(c.arm).toBe("clean");
    expect(c.reason).toMatch(/doubtful had 3 attempts run again under a longer time limit/);
    // Once it answers everything it may win, and the reason says how it got there.
    await cmdBench(args(p, "--timeout", "500"), io(p.dir), fakes({ codex: {}, claude: {} }));
    c = await choose(p);
    expect(c.arm).toBe("doubtful");
    expect(c.reason).toMatch(/doubtful had 3 attempts run again under a longer time limit/);
    expect(readFileSync(join(p.dir, "out", "bench.md"), "utf8")).toMatch(/doubtful.*3 attempts.*timed out.*run again/);
    // Back under the first limit, the time-outs count again.
    await cmdBench(args(p, "--timeout", "5"), io(p.dir), same);
    expect(same.calls).toHaveLength(0);
    expect(read(p).arms[1]).toMatchObject({ timeouts: 3 });
    expect(read(p).arms[1]!.kinds["sort"]!.rerun).toBe(0);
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
  const at = (version: string, table: Record<string, FakeArm>) => ({ ...fakes(table), appIdentity: async () => version });
  const limit: FakeArm = { answer: () => ({ status: "skipped", reason: "usage limit reached" }) };

  it("is never overwritten, and a limit never replaces an answer", async () => {
    const p = project(ONE);
    await cmdBench(args(p), io(p.dir), at("1.0", { codex: {} }));
    const before = contents(p);
    const full = readFileSync(join(p.dir, "out", "bench.json"), "utf8");
    const t = io(p.dir);
    await cmdBench(args(p), t, at("1.1", { codex: limit }));
    expect(contents(p)).toEqual(before);
    // The complete comparison is still there, under another name, and one line says so.
    const kept = names(p).filter((n) => /^bench-.*\.json$/.test(n));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(p.dir, "out", kept[0]!), "utf8")).toBe(full);
    expect(names(p)).toContain(kept[0]!.replace(".json", ".md"));
    expect(t.err().match(/kept .*bench\.json/g)).toHaveLength(1);
    const back = at("1.0", { codex: {} });
    await cmdBench(args(p), io(p.dir), back);
    expect(back.calls).toHaveLength(0);
    expect(contents(p)).toEqual(before);
    const newer = at("1.1", { codex: {} });
    await cmdBench(args(p), io(p.dir), newer);
    expect(newer.calls).toHaveLength(8);
    expect(contents(p).size).toBe(16);
    for (const [name, text] of before) expect(contents(p).get(name)).toBe(text);
    // A full run replaces a full run of the same arms.
    expect(names(p).filter((n) => /^bench-.*\.json$/.test(n))).toHaveLength(1);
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
  });

  it("does not mix an arm's old default model with its new one when a limit stops the change", async () => {
    const p = project(ONE.replace("    model: other\n", ""), { kinds: ["sort"], n: 6 });
    await cmdBench(args(p), io(p.dir), fakes({ codex: { answer: (_r, n) => (n > 5 ? { status: "skipped", reason: "limit" } : { model: "old-1" }) } }));
    await cmdBench(args(p), io(p.dir), fakes({ codex: { answer: (_r, n) => (n > 3 ? { status: "skipped", reason: "limit" } : { model: "new-1" }) } }));
    const f = fakes({ codex: { answer: () => ({ model: "new-1" }) } });
    await cmdBench(args(p), io(p.dir), f);
    expect(f.calls).toHaveLength(3);
    expect(read(p).arms[0]).toMatchObject({ status: "complete", modelsReported: ["new-1"] });
    expect(read(p).arms[0]!.kinds["sort"]!.problems).toEqual([]);
  });

  it("is kept under another name when it belongs to another suite or is not ours", async () => {
    const p = project(ONE);
    mkdirSync(join(p.dir, "out"));
    writeFileSync(join(p.dir, "out", "bench.md"), "my own notes");
    const run = async () => {
      const t = io(p.dir);
      await cmdBench(args(p), t, fakes({ codex: {} }));
      return t.err();
    };
    expect(await run()).toMatch(/kept .*bench\.md/);
    writeFileSync(p.suite, readFileSync(p.suite, "utf8").replace("name: invented", "name: another"));
    expect(await run()).toMatch(/kept .*bench\.json.*suite "invented"/);
    writeFileSync(join(p.dir, "out", "bench.json"), "[1]");
    expect(await run()).toMatch(/kept .*bench\.json/);
    expect(await run()).not.toMatch(/kept/);
    const texts = names(p).filter((n) => n.startsWith("bench-")).map((n) => readFileSync(join(p.dir, "out", n), "utf8"));
    expect(texts).toContain("my own notes");
    expect(texts).toContain("[1]");
    expect(texts.some((t) => t.includes('"suite": "invented"'))).toBe(true);
    expect(texts.some((t) => t.startsWith("# Bench: invented"))).toBe(true);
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
    const child = spawn(process.execPath, [script], { stdio: "inherit" });
    const ended = new Promise((done) => child.on("exit", done));
    const mark = join(p.dir, "cwd");
    await expect.poll(() => existsSync(mark) && statSync(mark).size > 0, { timeout: 15_000 }).toBe(true);
    const cwd = readFileSync(mark, "utf8");
    expect(existsSync(cwd)).toBe(true);
    child.kill("SIGINT");
    await ended;
    expect(existsSync(cwd)).toBe(false);
  }, 20_000);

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
    expect(contents(p).size).toBe(1);
    const fixture = join(p.dir, "fixture.json");
    writeFileSync(fixture, JSON.stringify({ default: { pass: true, score: 1, reason: "fine" } }));
    const f = fakes({ codex: {} });
    await cmdBench(args(p, "--judge", `mock:${fixture}`), io(p.dir), f);
    expect(f.calls).toHaveLength(0);
    expect(read(p).arms[0]).toMatchObject({ unjudged: 0, quality: { mean: 1 } });
  }, 20_000);

  it("notices a change in a file that the generic command names", async () => {
    const p = project(ONE);
    const agent = join(p.dir, "agent.mjs");
    writeFileSync(agent, "one");
    const id = (command: string) => appIdentity("generic", { MARKSCHEME_HOME: p.dir, MARKSCHEME_GENERIC_COMMAND: command });
    const commands = [`node ${agent}`, `node --import=${agent} x`];
    const before = await Promise.all(commands.map(id));
    expect(await Promise.all(commands.map(id))).toEqual(before);
    writeFileSync(agent, "two");
    const after = await Promise.all(commands.map(id));
    after.forEach((x, i) => expect(x).not.toBe(before[i]));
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
