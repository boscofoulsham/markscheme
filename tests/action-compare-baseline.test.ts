// The action's "Compare with baseline" step with compare-to: badge-branch. A branch that does not exist yet (the first
// run) is a warning. An invalid branch name, or a branch that exists but cannot be read, is a warning under
// fail-on-regression none and an error that fails the step under "significant" or "any". The step script runs against
// a bare repository served through file:// as GITHUB_SERVER_URL, with a fake node that records the compare call.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  id?: string;
  run?: string;
  env?: Record<string, string>;
}
const action = parse(readFileSync(new URL("../action.yml", import.meta.url), "utf8")) as { runs: { steps: Step[] } };
const compareStep = action.runs.steps.find((s) => s.id === "compare") as Step;
const TOKEN = "ghs_exampleTokenValue0123456789";
const BASELINE = JSON.stringify({ schema: "markscheme.run/v1", note: "baseline from the badges branch" });

interface Setup {
  /** Files to commit on the badges branch of the served repository; omit to leave the branch out. */
  branchFiles?: Record<string, string>;
  /** Serve no repository at all, so it cannot be read. */
  noRepository?: boolean;
  /** Make every git fetch fail, though ls-remote still works. */
  failFetch?: boolean;
}

function setup({ branchFiles, noRepository = false, failFetch = false }: Setup) {
  const dir = mkdtempSync(join(tmpdir(), "ms-compare-baseline-"));
  const bare = join(dir, "srv/owner/repo.git");
  const git = (...args: string[]) => execFileSync("git", args, { env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8" });
  if (!noRepository) git("init", "--quiet", "--bare", bare);
  if (branchFiles !== undefined) {
    const work = join(dir, "work");
    git("init", "--quiet", work);
    for (const [name, content] of Object.entries(branchFiles)) writeFileSync(join(work, name), content);
    git("-C", work, "add", "-A");
    git("-C", work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "badge");
    git("-C", work, "push", "--quiet", bare, "HEAD:refs/heads/badges");
  }
  const cwd = join(dir, "job");
  mkdirSync(join(cwd, ".markscheme"), { recursive: true });
  writeFileSync(join(cwd, ".markscheme/results.json"), JSON.stringify({ schema: "markscheme.run/v1" }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // The fake node copies the baseline it was given, so the test can see what the fetch read.
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash\nshift\nprintf '%s\\n' "$@" > "${join(dir, "args")}"\ncp "$2" "${join(dir, "baseline-read")}"\n`);
  const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const failLine = failFetch ? `if [ "$1" = "fetch" ]; then exit 128; fi\n` : "";
  writeFileSync(join(bin, "git"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${join(dir, "argv.log")}"\n${failLine}exec "${realGit}" "$@"\n`);
  for (const f of ["node", "git"]) chmodSync(join(bin, f), 0o755);

  const run = (policy: string, branch = "badges") => {
    const out = join(dir, `out-${policy}`);
    writeFileSync(out, "");
    const r = spawnSync("bash", ["-c", compareStep.run as string], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        GITHUB_OUTPUT: out,
        GITHUB_SERVER_URL: `file://${join(dir, "srv")}`,
        GITHUB_REPOSITORY: "owner/repo",
        MS_COMPARE_TO: "badge-branch",
        MS_FAIL_POLICY: policy,
        MS_ALLOW_MISSING: "false",
        MS_BADGE_BRANCH: branch,
        MS_TOKEN: TOKEN,
        MS_ACTION_PATH: "/action",
      },
    });
    return { status: r.status, stdout: r.stdout, outputs: readFileSync(out, "utf8") };
  };
  const compared = () => existsSync(join(dir, "args"));
  const argv = () => (existsSync(join(dir, "argv.log")) ? readFileSync(join(dir, "argv.log"), "utf8") : "");
  return { dir, run, compared, argv };
}

describe("compare-to: badge-branch", () => {
  it("reads results.json from the branch and compares with it, with the token never on a command line", () => {
    const s = setup({ branchFiles: { "score.json": "{}", "results.json": BASELINE } });
    const r = s.run("significant");
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).not.toContain("::warning::");
    expect(s.compared()).toBe(true);
    expect(readFileSync(join(s.dir, "baseline-read"), "utf8")).toBe(BASELINE);
    expect(r.outputs).toContain("compare-exit-code=0\n");
    expect(s.argv()).toContain("ls-remote --exit-code");
    expect(s.argv()).not.toContain(TOKEN);
    expect(s.argv()).not.toContain(Buffer.from(`x-access-token:${TOKEN}`).toString("base64"));
  });

  it.each(["none", "significant", "any"])("a branch that does not exist yet is a warning under %s (the first run)", (policy) => {
    const s = setup({});
    const r = s.run(policy);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("::warning::The badges branch does not exist yet (expected until a push to the default branch publishes it). The comparison was skipped.");
    expect(r.stdout).not.toContain("::error::");
    expect(s.compared()).toBe(false);
  });

  it.each(["none", "significant"])("a branch that holds no results.json is a warning under %s", (policy) => {
    const s = setup({ branchFiles: { "score.json": "{}" } });
    const r = s.run(policy);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('::warning::No results.json on the badges branch (expected until the default branch sets publish-results: "true"). The comparison was skipped.');
    expect(s.compared()).toBe(false);
  });

  it("an invalid branch name is a warning under none, and never reaches git fetch", () => {
    const s = setup({ branchFiles: { "results.json": BASELINE } });
    const r = s.run("none", "bad..name");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('::warning::badge-branch "bad..name" is not a valid branch name, so no baseline could be read. The comparison was skipped.');
    expect(s.argv()).toBe("check-ref-format --branch bad..name\n");
    expect(s.compared()).toBe(false);
  });

  it.each(["significant", "any"])("an invalid branch name fails the step under %s", (policy) => {
    const s = setup({ branchFiles: { "results.json": BASELINE } });
    const r = s.run(policy, "bad..name");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`::error::badge-branch "bad..name" is not a valid branch name, so no baseline could be read. fail-on-regression is ${policy}, so the step fails rather than skip the gate.`);
    expect(s.compared()).toBe(false);
  });

  it("a repository that cannot be read is a warning under none and an error under significant", () => {
    const s = setup({ noRepository: true });
    const none = s.run("none");
    expect(none.status).toBe(0);
    expect(none.stdout).toContain("::warning::The badges branch could not be read (a network or token problem). The comparison was skipped.");
    const gated = s.run("significant");
    expect(gated.status).toBe(1);
    expect(gated.stdout).toContain("::error::The badges branch could not be read (a network or token problem). fail-on-regression is significant, so the step fails rather than skip the gate.");
    expect(s.compared()).toBe(false);
  });

  it("a branch that exists but cannot be fetched is a warning under none and an error under any", () => {
    const s = setup({ branchFiles: { "results.json": BASELINE }, failFetch: true });
    const none = s.run("none");
    expect(none.status).toBe(0);
    expect(none.stdout).toContain("::warning::The badges branch exists but could not be fetched. The comparison was skipped.");
    const gated = s.run("any");
    expect(gated.status).toBe(1);
    expect(gated.stdout).toContain("::error::The badges branch exists but could not be fetched. fail-on-regression is any, so the step fails rather than skip the gate.");
    expect(s.compared()).toBe(false);
  });
});
