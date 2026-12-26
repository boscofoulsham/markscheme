import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyRepo, repoEnv, repoFingerprint, replacePaths } from "../src/verify/workspace.ts";

let base: string;
beforeEach(() => { base = mkdtempSync(join(tmpdir(), "ms-ws-test-")); });
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=Tester", "-c", "user.email=tester@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });

function makeRepo(name = "repo"): string {
  const repo = join(base, name);
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules\ndist\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "first");
  return repo;
}

describe("copyRepo", () => {
  it("copies uncommitted, untracked and ignored files with modes and links, and cleans up", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "a.txt"), "two\n");
    writeFileSync(join(repo, "new.sh"), "#!/bin/sh\necho hi\n");
    chmodSync(join(repo, "new.sh"), 0o755);
    mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "dep", "index.js"), "1");
    symlinkSync("a.txt", join(repo, "rel-link"));
    symlinkSync(join(repo, "a.txt"), join(repo, "abs-link"));
    writeFileSync(join(base, "outside.txt"), "outside");
    symlinkSync(join(base, "outside.txt"), join(repo, "out-link"));
    execFileSync("mkfifo", [join(repo, "pipe")]);
    mkdirSync(join(repo, "ro"));
    writeFileSync(join(repo, "ro", "f"), "x");
    chmodSync(join(repo, "ro"), 0o555);

    const copy = await copyRepo(repo);
    try {
      expect(readFileSync(join(copy.dir, "a.txt"), "utf8")).toBe("two\n");
      expect(statSync(join(copy.dir, "new.sh")).mode & 0o777).toBe(0o755);
      expect(statSync(join(copy.dir, "ro")).mode & 0o777).toBe(0o555);
      expect(existsSync(join(copy.dir, "node_modules", "dep", "index.js"))).toBe(true);
      expect(readlinkSync(join(copy.dir, "rel-link"))).toBe("a.txt");
      // An absolute link into the repo must point into the copy, or a write would reach the user's file.
      writeFileSync(join(copy.dir, "abs-link"), "changed in copy\n");
      expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("two\n");
      // A link out of the repo stays a link: what it points at is not copied.
      expect(lstatSync(join(copy.dir, "out-link")).isSymbolicLink()).toBe(true);
      expect(existsSync(join(copy.dir, "pipe"))).toBe(false);
      expect(copy.warnings.join(" ")).toContain("outside the repository");
      expect(git(copy.dir, "status", "--porcelain")).toContain("a.txt");
    } finally {
      await copy.cleanup();
      chmodSync(join(repo, "ro"), 0o755);
    }
    expect(existsSync(copy.root)).toBe(false);
  });

  it("does not count a virtual environment's interpreter links as links pointing outside", async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, ".venv", "bin"), { recursive: true });
    writeFileSync(join(repo, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
    symlinkSync(process.execPath, join(repo, ".venv", "bin", "python3.12"));
    symlinkSync("python3.12", join(repo, ".venv", "bin", "python"));
    symlinkSync("python3.12", join(repo, ".venv", "bin", "python3"));
    const quiet = await copyRepo(repo);
    await quiet.cleanup();
    expect(quiet.warnings).toEqual([]);
    symlinkSync(process.execPath, join(repo, ".venv", "bin", "helper"));
    symlinkSync(process.execPath, join(repo, "python3"));
    const loud = await copyRepo(repo);
    await loud.cleanup();
    expect(loud.warnings.join(" ")).toContain("2 symbolic link(s)");
  });

  it("makes a git worktree self-contained", async () => {
    const repo = makeRepo();
    const tree = join(base, "tree");
    git(repo, "worktree", "add", "-q", "-b", "side", tree);
    writeFileSync(join(tree, "a.txt"), "side change\n");
    const copy = await copyRepo(tree);
    try {
      expect(statSync(join(copy.dir, ".git")).isDirectory()).toBe(true);
      expect(git(copy.dir, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("side");
      expect(git(copy.dir, "status", "--porcelain")).toContain("a.txt");
      git(copy.dir, "commit", "-qam", "in the copy");
      expect(git(repo, "log", "--oneline", "side")).not.toContain("in the copy");
      expect(git(copy.dir, "rev-parse", "--show-toplevel").trim()).toBe(copy.dir);
    } finally {
      await copy.cleanup();
    }
  });

  it("points a virtual environment at the copy, so its scripts do not run the original code", async () => {
    const repo = makeRepo();
    const site = join(repo, ".venv", "lib", "python3.0", "site-packages");
    mkdirSync(site, { recursive: true });
    mkdirSync(join(repo, ".venv", "bin"));
    writeFileSync(join(repo, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
    writeFileSync(join(repo, ".venv", "bin", "tool"), `#!${repo}/.venv/bin/python\n`);
    writeFileSync(join(site, "editable.pth"), `${repo}/src\n`);
    const copy = await copyRepo(repo);
    try {
      expect(readFileSync(join(copy.dir, ".venv", "bin", "tool"), "utf8")).toBe(`#!${copy.dir}/.venv/bin/python\n`);
      expect(readFileSync(join(copy.dir, ".venv", "lib", "python3.0", "site-packages", "editable.pth"), "utf8")).toBe(`${copy.dir}/src\n`);
    } finally {
      await copy.cleanup();
    }
  });

  it("does not take the registered worktrees of a repository into the copy", async () => {
    const repo = makeRepo();
    git(repo, "worktree", "add", "-q", "-b", "side", join(base, "tree"));
    const copy = await copyRepo(repo);
    try {
      expect(existsSync(join(copy.dir, ".git", "worktrees"))).toBe(false);
    } finally {
      await copy.cleanup();
    }
  });

  it("refuses the home folder and the root, and a missing folder", async () => {
    await expect(copyRepo(homedir())).rejects.toThrow(/home folder/);
    await expect(copyRepo("/")).rejects.toThrow();
    await expect(copyRepo(join(base, "nope"))).rejects.toThrow();
  });

  it("removes the copy when the process is interrupted", async () => {
    const repo = makeRepo();
    const script = join(base, "hold.mjs");
    const module = resolve("src/verify/workspace.ts");
    writeFileSync(script, `import { copyRepo } from ${JSON.stringify(module)};\nconst c = await copyRepo(${JSON.stringify(repo)});\nprocess.stdout.write(c.root + "\\n");\nsetInterval(() => {}, 1000);\n`);
    const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] });
    const root = await new Promise<string>((done) => child.stdout.once("data", (d: Buffer) => done(d.toString().trim())));
    expect(existsSync(root)).toBe(true);
    const closed = new Promise<NodeJS.Signals | null>((done) => child.on("close", (_c, s) => done(s)));
    child.kill("SIGINT");
    expect(await closed).toBe("SIGINT");
    expect(existsSync(root)).toBe(false);
    expect(readdirSync(repo)).toContain("a.txt");
  });
});

describe("paths and environment", () => {
  it("rewrites whole paths only", () => {
    expect(replacePaths("cd /a/repo && cat /a/repo/x /a/repo-two/y", ["/a/repo"], "/b")).toBe("cd /b && cat /b/x /a/repo-two/y");
    expect(replacePaths("src/app/x /app/y", ["/app"], "/b")).toBe("src/app/x /b/y");
  });

  it("drops variables that would point a command back at the user's repository", () => {
    const env = repoEnv({ GIT_DIR: "/r/.git", GIT_WORK_TREE: "/r", npm_config_local_prefix: "/r", INIT_CWD: "/r", OLDPWD: "/r", PWD: "/r", PATH: "/r/node_modules/.bin:/usr/bin", VIRTUAL_ENV: "/r/.venv", KEEP: "1" }, ["/r"], "/c");
    expect(env).toEqual({ PWD: "/c", PATH: "/c/node_modules/.bin:/usr/bin", VIRTUAL_ENV: "/c/.venv", KEEP: "1" });
  });
});

describe("repoFingerprint", () => {
  it("is stable, changes with any real change, and ignores .markscheme and caches", () => {
    const repo = makeRepo();
    const first = repoFingerprint(repo);
    expect(repoFingerprint(repo)).toBe(first);
    mkdirSync(join(repo, ".markscheme"));
    writeFileSync(join(repo, ".markscheme", "handback.json"), "{}");
    mkdirSync(join(repo, "__pycache__"));
    writeFileSync(join(repo, "__pycache__", "x.pyc"), "x");
    expect(repoFingerprint(repo)).toBe(first);
    writeFileSync(join(repo, "a.txt"), "changed\n");
    const changed = repoFingerprint(repo);
    expect(changed).not.toBe(first);
    mkdirSync(join(repo, "dist"));
    writeFileSync(join(repo, "dist", "out.js"), "built");
    const built = repoFingerprint(repo);
    expect(built).not.toBe(changed); // ignored output still decides claims such as "the build works"
    git(repo, "commit", "-qam", "second");
    expect(repoFingerprint(repo)).not.toBe(built);
  });

  it("works outside git", () => {
    const dir = join(base, "plain");
    mkdirSync(dir);
    writeFileSync(join(dir, "f"), "1");
    const first = repoFingerprint(dir);
    writeFileSync(join(dir, "f"), "2");
    expect(repoFingerprint(dir)).not.toBe(first);
  });
});
