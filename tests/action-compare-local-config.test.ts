// The Compare step's badge-branch reads (ls-remote, fetch, show) use a new empty repository named by GIT_DIR, so a
// .git/config in the checkout (which an agent in mode run can write) or in a parent of the temp folder cannot redirect
// them. Before, ls-remote ran in the checkout, and a url.<base>.insteadOf there could point it at a repository with no
// badge branch, so the step said "does not exist yet" and skipped the regression gate. The step script runs against
// bare repositories served through file:// as GITHUB_SERVER_URL, with a fake node, as in action-compare-baseline.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  id?: string;
  run?: string;
}
const action = parse(readFileSync(new URL("../action.yml", import.meta.url), "utf8")) as { runs: { steps: Step[] } };
const compareStep = action.runs.steps.find((s) => s.id === "compare") as Step;
const BASELINE = JSON.stringify({ schema: "markscheme.run/v1", note: "baseline from the real badges branch" });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ms-compare-local-config-"));
  const git = (...args: string[]) => execFileSync("git", args, { env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8" });
  // The real repository, with results.json on its badges branch.
  const real = join(dir, "srv/owner/repo.git");
  git("init", "--quiet", "--bare", real);
  const work = join(dir, "work");
  git("init", "--quiet", work);
  writeFileSync(join(work, "results.json"), BASELINE);
  git("-C", work, "add", "-A");
  git("-C", work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "badge");
  git("-C", work, "push", "--quiet", real, "HEAD:refs/heads/badges");
  // A decoy with no badges branch, where a redirect would send the reads.
  git("init", "--quiet", "--bare", join(dir, "decoy/owner/repo.git"));
  const redirect = (repo: string) => git("-C", repo, "config", `url.file://${join(dir, "decoy")}/.insteadOf`, `file://${join(dir, "srv")}/`);

  const cwd = join(dir, "job");
  mkdirSync(join(cwd, ".markscheme"), { recursive: true });
  writeFileSync(join(cwd, ".markscheme/results.json"), JSON.stringify({ schema: "markscheme.run/v1" }));
  const temp = join(dir, "temp");
  mkdirSync(temp);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // The fake node copies the baseline it was given, so the test can see what the fetch read.
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash\nshift\ncp "$2" "${join(dir, "baseline-read")}"\n`);
  chmodSync(join(bin, "node"), 0o755);

  const run = (policy: string) => {
    const out = join(dir, `out-${policy}`);
    writeFileSync(out, "");
    const r = spawnSync("bash", ["-c", compareStep.run as string], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        TMPDIR: temp,
        GITHUB_OUTPUT: out,
        GITHUB_SERVER_URL: `file://${join(dir, "srv")}`,
        GITHUB_REPOSITORY: "owner/repo",
        MS_COMPARE_TO: "badge-branch",
        MS_FAIL_POLICY: policy,
        MS_ALLOW_MISSING: "false",
        MS_BADGE_BRANCH: "badges",
        MS_TOKEN: "unused",
        MS_ACTION_PATH: "/action",
      },
    });
    return { status: r.status, stdout: r.stdout };
  };
  const baselineRead = () => (existsSync(join(dir, "baseline-read")) ? readFileSync(join(dir, "baseline-read"), "utf8") : null);
  return { cwd, temp, git, redirect, run, baselineRead };
}

describe("compare-to: badge-branch ignores local repository config", () => {
  it("a checkout whose .git/config redirects the repository still reads the real badges branch", () => {
    const s = setup();
    s.git("init", "--quiet", s.cwd);
    s.redirect(s.cwd);
    // The redirect works for git run in the checkout, so the test would catch a read that obeyed it.
    expect(s.git("-C", s.cwd, "ls-remote", `file://${join(s.cwd, "../srv")}/owner/repo.git`)).toBe("");
    const r = s.run("significant");
    expect(r.stdout).not.toContain("does not exist yet");
    expect(r.stdout).not.toContain("::warning::");
    expect(r.status, r.stdout).toBe(0);
    expect(s.baselineRead()).toBe(BASELINE);
  });

  it("a repository around the temp folder does not redirect the reads either", () => {
    const s = setup();
    s.git("init", "--quiet", s.temp);
    s.redirect(s.temp);
    const r = s.run("any");
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).not.toContain("::warning::");
    expect(s.baselineRead()).toBe(BASELINE);
  });

  it("the step's comment does not claim that this protects against an agent in mode run", () => {
    expect(compareStep.run).toContain("This does not make compare-to safe");
    expect(compareStep.run).not.toContain("nothing the agent wrote there can redirect or hook the fetch");
  });
});
