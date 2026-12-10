// Third security review, items (b) and (c): the judge key never sits in a job that runs agent code. Checks the action's
// three modes (run, rejudge, publish), the shared badge script, the example workflow and the self-eval workflow.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  shell?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}
interface Job {
  needs?: string;
  if?: string;
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  steps: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
}

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const action = parse(read("action.yml")) as { inputs: Record<string, { default?: string }>; runs: { steps: Step[] } };
const template = parse(read("examples/workflows/agent-repo-v2.yml")) as Workflow;
const selfEval = parse(read(".github/workflows/self-eval.yml")) as Workflow;
const SCRIPT = new URL("scripts/publish-badge.sh", root).pathname;

const step = (name: string) => action.runs.steps.find((s) => s.name === name) as Step;
const markscheme = (job: Job) => job.steps.filter((s) => s.uses?.startsWith("boscofoulsham/markscheme@") || s.uses === "./");
const modeOf = (s: Step) => s.with?.mode ?? "run";
const runsAgent = (job: Job) => markscheme(job).some((s) => modeOf(s) === "run");
const holdsSecrets = (job: Job) => JSON.stringify(job).includes("secrets.");

describe("action.yml modes", () => {
  it("adds mode and defer-judge with defaults that keep v1 behaviour", () => {
    expect(action.inputs.mode?.default).toBe("run");
    expect(action.inputs["defer-judge"]?.default).toBe("false");
  });

  it("checks the mode first and refuses anything but run, rejudge and publish", () => {
    const check = action.runs.steps[0] as Step;
    expect(check.name).toBe("Check mode");
    expect(check.env?.MS_MODE).toBe("${{ inputs.mode }}");
    for (const [mode, code] of [["run", 0], ["rejudge", 0], ["publish", 0], ["deploy", 1], ["", 1]] as const) {
      expect(spawnSync("bash", ["-c", check.run as string], { env: { PATH: process.env.PATH, MS_MODE: mode } }).status, mode).toBe(code);
    }
  });

  it("installs, runs and uploads only outside mode publish", () => {
    for (const name of ["Install markscheme dependencies", "Run suite"]) expect(step(name).if, name).toBe("inputs.mode != 'publish'");
    expect(step("Upload results").if).toBe("always() && inputs.mode != 'publish'");
  });

  /** Runs the "Run suite" script with a fake node that records the CLI arguments it was given. */
  function runStep(env: Record<string, string>): { args: string; output: string; stdout: string } {
    const dir = mkdtempSync(join(tmpdir(), "ms-action-run-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "node"), `#!/usr/bin/env bash\nshift\nprintf '%s\\n' "$@" > "${join(dir, "args")}"\n`);
    chmodSync(join(bin, "node"), 0o755);
    writeFileSync(join(dir, "out"), "");
    const base = { MS_MODE: "run", MS_CONFIG: "markscheme.yml", MS_JUDGE: "", MS_REQUIRE_JUDGE: "false", MS_DEFER_JUDGE: "false", MS_REPEAT: "", MS_ACTION_PATH: "/action" };
    const stdout = execFileSync("bash", ["-c", step("Run suite").run as string], {
      cwd: dir,
      env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: join(dir, "out"), ...base, ...env },
      encoding: "utf8",
    });
    return { args: readFileSync(join(dir, "args"), "utf8").trim().split("\n").join(" "), output: readFileSync(join(dir, "out"), "utf8"), stdout };
  }

  it("mode run passes the v1 flags as before", () => {
    const { args, output } = runStep({ MS_JUDGE: "anthropic:claude-haiku-5-5", MS_REQUIRE_JUDGE: "true", MS_REPEAT: "3" });
    expect(args).toBe("run --config markscheme.yml --out .markscheme --repeat 3 --judge anthropic:claude-haiku-5-5 --require-judge");
    expect(output).toBe("exit-code=0\n");
  });

  it("mode run with defer-judge builds no judge, and warns that judge inputs are ignored", () => {
    const { args, stdout } = runStep({ MS_DEFER_JUDGE: "true", MS_JUDGE: "anthropic:claude-haiku-5-5", MS_REQUIRE_JUDGE: "true" });
    expect(args).toBe("run --config markscheme.yml --out .markscheme --defer-judge");
    expect(stdout).toContain("::warning::judge and require-judge are ignored with defer-judge");
  });

  it("mode rejudge calls markscheme rejudge on .markscheme/results.json, never run, passes repeat on and ignores defer-judge", () => {
    const { args, stdout } = runStep({ MS_MODE: "rejudge", MS_JUDGE: "anthropic:claude-haiku-5-5", MS_REQUIRE_JUDGE: "true", MS_REPEAT: "3", MS_DEFER_JUDGE: "true" });
    expect(args).toBe("rejudge --results .markscheme/results.json --config markscheme.yml --out .markscheme --repeat 3 --judge anthropic:claude-haiku-5-5 --require-judge");
    expect(stdout).not.toContain("::warning::");
  });

  it("publishes in mode publish, or with publish-badge, and only on a push to the default branch", () => {
    const publish = step("Publish badge");
    expect(publish.if).toContain("inputs.mode == 'publish'");
    expect(publish.if).toContain("inputs.mode == 'run' && inputs.publish-badge == 'true'");
    expect(publish.if).toContain("github.event_name == 'push'");
    expect(publish.if).toContain("github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
    expect(publish.run).toContain('bash "$GITHUB_ACTION_PATH/scripts/publish-badge.sh"');
    expect(publish.run).not.toContain("git ");
  });

  it("in mode rejudge, does not publish when rejudge refused its arguments or results (exit code 2)", () => {
    const publish = step("Publish badge");
    expect(publish.if).toContain("inputs.mode == 'rejudge' && inputs.publish-badge == 'true' && steps.run.outputs.exit-code != '2'");
    expect(step("Run suite").id).toBe("run");
  });

  /** Runs the "Publish badge" script with a stand-in publish-badge.sh that prints the files it was given. */
  function publishStep(files: string[], publishResults: string): string {
    const dir = mkdtempSync(join(tmpdir(), "ms-action-publish-"));
    mkdirSync(join(dir, "work/.markscheme"), { recursive: true });
    mkdirSync(join(dir, "action/scripts"), { recursive: true });
    for (const f of files) writeFileSync(join(dir, "work/.markscheme", f), "{}");
    writeFileSync(join(dir, "action/scripts/publish-badge.sh"), 'printf "%s|" "$MS_FILES" "$MS_TOKEN"\n');
    return execFileSync("bash", ["-c", step("Publish badge").run as string], {
      cwd: dir,
      env: { PATH: process.env.PATH, GITHUB_ACTION_PATH: join(dir, "action"), MS_WORKDIR: "work", MS_BADGE_BRANCH: "badges", MS_PUBLISH_RESULTS: publishResults, MS_TOKEN: "t" },
      encoding: "utf8",
    });
  }

  it("hands score.json, and results.json only with publish-results, to the shared script", () => {
    expect(publishStep(["score.json", "results.json"], "false")).toBe("work/.markscheme/score.json|t|");
    expect(publishStep(["score.json", "results.json"], "true")).toBe("work/.markscheme/score.json\nwork/.markscheme/results.json|t|");
    expect(publishStep([], "true")).toContain("::warning::No score.json was produced");
  });
});

describe("scripts/publish-badge.sh", () => {
  const BADGE = { schemaVersion: 1, label: "markscheme", message: "90%", color: "green" };
  const TOKEN = "ghs_exampleTokenValue0123456789";

  /** A bare repository to push to, through file:// as GITHUB_SERVER_URL, and a git wrapper that logs every argv. */
  function setup(files: Record<string, unknown>) {
    const dir = mkdtempSync(join(tmpdir(), "ms-publish-"));
    execFileSync("git", ["init", "--quiet", "--bare", join(dir, "srv/owner/repo.git")]);
    mkdirSync(join(dir, "in"));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, "in", name), typeof content === "string" ? content : JSON.stringify(content));
    mkdirSync(join(dir, "bin"));
    const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(join(dir, "bin/git"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${join(dir, "argv.log")}"\nexec "${realGit}" "$@"\n`);
    chmodSync(join(dir, "bin/git"), 0o755);
    const publish = (names: string[], over: Record<string, string> = {}) =>
      spawnSync("bash", [SCRIPT], {
        encoding: "utf8",
        env: {
          PATH: `${join(dir, "bin")}:${process.env.PATH}`,
          HOME: dir,
          MS_FILES: names.map((n) => join(dir, "in", n)).join("\n"),
          MS_BADGE_BRANCH: "badges",
          MS_TOKEN: TOKEN,
          GITHUB_SERVER_URL: `file://${join(dir, "srv")}`,
          GITHUB_REPOSITORY: "owner/repo",
          ...over,
        },
      });
    const remote = (...args: string[]) => execFileSync("git", ["--git-dir", join(dir, "srv/owner/repo.git"), ...args], { encoding: "utf8" }).trim();
    return { dir, publish, remote };
  }

  it("is valid bash with strict settings", () => {
    expect(() => execFileSync("bash", ["-n", SCRIPT])).not.toThrow();
    expect(read("scripts/publish-badge.sh")).toContain("set -euo pipefail");
  });

  it("force-pushes one commit holding only the given files, with the token never on a command line", () => {
    const { dir, publish, remote } = setup({ "score.json": BADGE, "results.json": { schema: "markscheme.run/v1" } });
    const first = publish(["score.json", "results.json"]);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("Published to branch badges.");
    expect(remote("ls-tree", "--name-only", "badges").split("\n")).toEqual(["results.json", "score.json"]);
    expect(JSON.parse(remote("show", "badges:score.json"))).toEqual(BADGE);
    // A second publish replaces the branch: still one commit, now without results.json.
    expect(publish(["score.json"]).status).toBe(0);
    expect(remote("rev-list", "--count", "badges")).toBe("1");
    expect(remote("ls-tree", "--name-only", "badges")).toBe("score.json");
    const argv = readFileSync(join(dir, "argv.log"), "utf8");
    expect(argv).toContain("push --quiet --force");
    expect(argv).not.toContain(TOKEN);
    expect(argv).not.toContain(Buffer.from(`x-access-token:${TOKEN}`).toString("base64"));
  });

  it("refuses files that are not a markscheme badge or results file, before any git command", () => {
    const cases: Array<[Record<string, unknown>, string[], string]> = [
      [{ "score.json": "not json" }, ["score.json"], "score.json is not a markscheme badge"],
      [{ "score.json": { ...BADGE, schemaVersion: 2 } }, ["score.json"], "score.json is not a markscheme badge"],
      [{ "score.json": { ...BADGE, message: "x".repeat(5000) } }, ["score.json"], "score.json is not a markscheme badge"],
      [{ "score.json": BADGE, "results.json": { schema: "other" } }, ["score.json", "results.json"], "results.json is not a markscheme results file"],
      [{ "score.json": BADGE, "hooks.sh": "echo" }, ["score.json", "hooks.sh"], "Only score.json and results.json are published, not hooks.sh"],
      [{ "results.json": { schema: "markscheme.run/v1" } }, ["results.json"], "MS_FILES must include score.json"],
      [{ "score.json": BADGE }, ["score.json", "results.json"], "/in/results.json does not exist."],
    ];
    for (const [files, names, message] of cases) {
      const { dir, publish } = setup(files);
      const r = publish(names);
      expect(r.status, message).toBe(1);
      expect(r.stdout, message).toMatch(/^::error::/);
      expect(r.stdout, message).toContain(message);
      expect(readFileSync(join(dir, "argv.log"), "utf8"), message).toBe("check-ref-format --branch badges\n");
    }
  });

  it("refuses a bad branch name and missing settings", () => {
    const { publish } = setup({ "score.json": BADGE });
    const bad = publish(["score.json"], { MS_BADGE_BRANCH: "bad..name" });
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain('::error::"bad..name" is not a valid branch name.');
    for (const name of ["MS_FILES", "MS_BADGE_BRANCH", "MS_TOKEN", "GITHUB_SERVER_URL", "GITHUB_REPOSITORY"]) {
      const r = publish(["score.json"], { [name]: "" });
      expect(r.status, name).not.toBe(0);
      expect(r.stderr, name).toContain(name);
    }
  });
});

describe("examples/workflows/agent-repo-v2.yml: no secret in a job that runs agent code", () => {
  const { eval: evalJob, judge, publish } = template.jobs as { eval: Job; judge: Job; publish: Job };

  it("has exactly the eval, judge and publish jobs, on pull requests and pushes to main, never pull_request_target", () => {
    expect(Object.keys(template.jobs)).toEqual(["eval", "judge", "publish"]);
    expect(Object.keys(template.on)).toEqual(["pull_request", "push"]);
    expect(template.permissions).toEqual({ contents: "read" });
  });

  it("every job that runs the agent is read-only and holds no secret", () => {
    const agentJobs = Object.entries(template.jobs).filter(([, job]) => runsAgent(job));
    expect(agentJobs.map(([name]) => name)).toEqual(["eval"]);
    for (const [name, job] of agentJobs) {
      expect(job.permissions, name).toEqual({ contents: "read" });
      expect(holdsSecrets(job), name).toBe(false);
      expect(job.steps.find((s) => s.uses?.startsWith("actions/checkout"))?.with?.["persist-credentials"], name).toBe(false);
    }
    expect(markscheme(evalJob)[0]?.with).toMatchObject({ "defer-judge": "true", repeat: "3", "artifact-name": "markscheme-eval" });
  });

  it("the judge job holds the key, runs no agent code and applies the gates", () => {
    expect(judge.needs).toBe("eval");
    expect(judge.permissions).toEqual({ contents: "read" });
    expect(judge.steps.some((s) => s.run !== undefined)).toBe(false);
    expect(runsAgent(judge)).toBe(false);
    const [rejudge] = markscheme(judge);
    expect(rejudge?.with).toMatchObject({
      mode: "rejudge",
      judge: "anthropic:claude-haiku-5-5",
      "require-judge": "${{ github.event_name == 'push' }}",
      "compare-to": "${{ github.event_name == 'pull_request' && 'badge-branch' || '' }}",
      "fail-on-regression": "significant",
    });
    expect(rejudge?.env).toEqual({ ANTHROPIC_API_KEY: "${{ secrets.ANTHROPIC_API_KEY }}" });
    expect(judge.steps.find((s) => s.uses?.startsWith("actions/checkout"))?.with?.["persist-credentials"]).toBe(false);
    const download = judge.steps.find((s) => s.uses?.startsWith("actions/download-artifact"));
    expect(download?.with).toEqual({ name: "markscheme-eval", path: ".markscheme" });
    expect(rejudge?.with?.["artifact-name"]).not.toBe("markscheme-eval");
  });

  it("the publish job is the only writer, pushes on main only, and has no checkout, agent or secret", () => {
    const writers = Object.entries(template.jobs).filter(([, j]) => j.permissions?.contents === "write").map(([name]) => name);
    expect(writers).toEqual(["publish"]);
    expect(publish.needs).toBe("judge");
    expect(publish.if).toContain("github.event_name == 'push'");
    expect(publish.if).toContain("needs.judge.result != 'skipped'");
    expect(holdsSecrets(publish)).toBe(false);
    expect(publish.steps.some((s) => s.uses?.startsWith("actions/checkout") || s.run !== undefined)).toBe(false);
    expect(markscheme(publish).map((s) => s.with)).toEqual([{ mode: "publish", "publish-results": "true" }]);
    const download = publish.steps.find((s) => s.uses?.startsWith("actions/download-artifact"));
    expect(download?.with).toEqual({ name: markscheme(judge)[0]?.with?.["artifact-name"], path: ".markscheme" });
  });

  it("describes the sign-flip test as the verdict and says what the split does not protect", () => {
    const text = read("examples/workflows/agent-repo-v2.yml");
    expect(text).toContain("paired sign-flip");
    expect(text).toContain("What the split does not do");
    expect(text).toContain("Never use pull_request_target");
  });
});

describe(".github/workflows/self-eval.yml", () => {
  it("publishes through the action in mode publish, from a job that runs no suite code and holds no secret", () => {
    const publish = selfEval.jobs.publish as Job;
    expect(publish.needs).toBe("eval");
    expect(publish.permissions).toEqual({ contents: "write" });
    expect(holdsSecrets(publish)).toBe(false);
    expect(publish.steps.some((s) => s.run !== undefined)).toBe(false);
    expect(markscheme(publish).map((s) => s.with?.mode)).toEqual(["publish"]);
    expect(publish.steps.find((s) => s.uses?.startsWith("actions/checkout"))?.with?.["persist-credentials"]).toBe(false);
    expect(publish.steps.find((s) => s.uses?.startsWith("actions/download-artifact"))?.with).toEqual({ name: "markscheme-self-eval", path: ".markscheme" });
  });
});

describe("shell in the action and workflows", () => {
  it("every run block parses with bash -n and none interpolates an expression", () => {
    const files = ["action.yml", "examples/workflows/agent-repo-v2.yml", ".github/workflows/self-eval.yml", ".github/workflows/ci.yml"];
    let blocks = 0;
    for (const file of files) {
      const doc = parse(read(file)) as { runs?: { steps: Step[] }; jobs?: Record<string, Job> };
      const steps = [...(doc.runs?.steps ?? []), ...Object.values(doc.jobs ?? {}).flatMap((j) => j.steps)];
      for (const s of steps.filter((x) => x.run !== undefined)) {
        blocks++;
        expect(() => execFileSync("bash", ["-n"], { input: s.run }), `${file}: ${s.name ?? s.run}`).not.toThrow();
        if (file === "action.yml") expect(s.run, s.name).not.toMatch(/\$\{\{/);
      }
    }
    expect(blocks).toBeGreaterThan(10);
  });
});

describe("action.yml third-party actions", () => {
  it("are pinned by commit, and the results upload overwrites an artefact of the same name", async () => {
    const { readFileSync } = await import("node:fs");
    const text = readFileSync("action.yml", "utf8");
    const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    expect(text).toMatch(/upload-artifact@[0-9a-f]{40}\n\s+with:\n\s+name: \$\{\{ inputs\.artifact-name \}\}\n\s+overwrite: true/);
  });
});

describe("workflows and templates pin third-party actions by commit", () => {
  it("every uses: line names a 40-hex commit, except the action itself", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const files = [
      ...readdirSync(".github/workflows").map((f) => `.github/workflows/${f}`),
      ...readdirSync("examples/workflows").map((f) => `examples/workflows/${f}`),
      "docs/private-repo-copy-check.md",
    ].filter((f) => /\.(ya?ml|md)$/.test(f));
    const loose: string[] = [];
    for (const f of files) {
      for (const m of readFileSync(f, "utf8").matchAll(/uses:\s*(\S+)/g)) {
        const ref = m[1]!;
        if (ref.startsWith("./") || ref.startsWith("boscofoulsham/markscheme@")) continue;
        if (!/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/.test(ref)) loose.push(`${f}: ${ref}`);
      }
    }
    expect(loose).toEqual([]);
  });
});
