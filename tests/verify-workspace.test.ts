import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
    writeFileSync(join(repo, ".venv", "bin", "python"), "");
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

  it("repoints the import hook that pip install -e writes for a flat layout", async () => {
    const repo = makeRepo();
    const site = join(repo, ".venv", "lib", "python3.0", "site-packages");
    mkdirSync(join(site, "deep"), { recursive: true });
    mkdirSync(join(repo, ".venv", "bin"));
    for (const name of ["pyvenv.cfg", "bin/python"]) writeFileSync(join(repo, ".venv", name), "");
    const names = ["__editable___flat_0_1_finder.py", "deep/config.py"];
    for (const name of names) writeFileSync(join(site, name), `MAPPING = {'pkg': '${repo}/pkg'}\n`, { mode: 0o444 });
    const copy = await copyRepo(repo);
    try {
      for (const name of names) expect(readFileSync(join(copy.dir, ".venv", "lib", "python3.0", "site-packages", name), "utf8")).toBe(`MAPPING = {'pkg': '${copy.dir}/pkg'}\n`);
    } finally {
      await copy.cleanup();
    }
  });

  describe("git in the copy", () => {
    /** Runs what a checker might, and says whether the user's unsaved work outlived it. */
    const survives = async (repo: string, work: string): Promise<boolean> => {
      writeFileSync(join(work, "a.txt"), "unsaved\n");
      let copy;
      try {
        copy = await copyRepo(repo);
      } catch (err) {
        expect(String(err)).toContain("git");
        return readFileSync(join(work, "a.txt"), "utf8") === "unsaved\n";
      }
      try {
        execFileSync("sh", ["-c", "git checkout -q -- . ; git reset -q --hard; git config user.name T; git config user.email t@example.invalid; git commit -q --allow-empty -m in-the-copy"], { cwd: copy.dir, stdio: "ignore" });
        return readFileSync(join(work, "a.txt"), "utf8") === "unsaved\n" && !git(work, "log", "--all", "--oneline").includes("in-the-copy");
      } finally {
        await copy.cleanup();
      }
    };

    it.each([
      ["in config.worktree", (repo: string) => { git(repo, "config", "extensions.worktreeConfig", "true"); git(repo, "config", "--worktree", "core.worktree", repo); }],
      ["in another letter case", (repo: string) => appendFileSync(join(repo, ".git", "config"), `[Core]\n\tworkTree = ${repo}\n`)],
      ["on one line with its section", (repo: string) => appendFileSync(join(repo, ".git", "config"), `[core] worktree = ${repo}\n`)],
      ["in an included file", (repo: string) => { writeFileSync(join(base, "more"), `[core]\n worktree = ${repo}\n`); git(repo, "config", "include.path", join(base, "more")); }],
    ])("cannot reach the original when core.worktree is %s", async (_where, set) => {
      const repo = makeRepo();
      set(repo);
      expect(await survives(repo, repo)).toBe(true);
    });

    it("cannot reach it when .git, or part of it, is a link to a folder elsewhere", async () => {
      const real = makeRepo("real");
      const linked = join(base, "linked");
      mkdirSync(linked);
      symlinkSync(join(real, ".git"), join(linked, ".git"));
      expect(await survives(linked, real)).toBe(true);
      // As contrib/git-new-workdir makes them.
      const shared = join(base, "shared");
      mkdirSync(join(shared, ".git"), { recursive: true });
      for (const name of ["config", "refs", "objects", "packed-refs", "info", "hooks", "logs"]) if (existsSync(join(real, ".git", name))) symlinkSync(join(real, ".git", name), join(shared, ".git", name));
      writeFileSync(join(shared, ".git", "HEAD"), readFileSync(join(real, ".git", "HEAD")));
      expect(await survives(shared, real)).toBe(true);
    });

    it("works in a submodule, on its own or inside the repository that holds it", async () => {
      const lib = makeRepo("lib");
      const outer = makeRepo("outer");
      git(outer, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "sub");
      git(outer, "commit", "-qm", "sub");
      const sub = join(outer, "sub");
      // Older versions of git wrote the full path.
      git(sub, "config", "core.worktree", sub);
      writeFileSync(join(sub, "a.txt"), "unsaved\n");
      for (const [from, at] of [[outer, "sub"], [sub, ""]] as const) {
        const copy = await copyRepo(from);
        try {
          expect(git(join(copy.dir, at), "rev-parse", "--show-toplevel").trim()).toBe(join(copy.dir, at));
          expect(git(join(copy.dir, at), "status", "--porcelain")).toContain("a.txt");
          git(join(copy.dir, at), "checkout", "-q", "--", ".");
        } finally {
          await copy.cleanup();
        }
        expect(readFileSync(join(sub, "a.txt"), "utf8")).toBe("unsaved\n");
      }
    });

    it("reaches no user file from a submodule, by a commit or by a checkout", async () => {
      const lib = makeRepo("lib");
      const outer = makeRepo("outer");
      git(outer, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "sub");
      const sub = join(outer, "sub");
      expect(git(sub, "config", "core.worktree").trim()).toBe("../../../sub");
      const copy = await copyRepo(sub);
      try {
        expect(git(copy.dir, "rev-parse", "--show-toplevel").trim()).toBe(copy.dir);
        expect(() => git(copy.dir, "config", "core.worktree")).toThrow();
      } finally {
        await copy.cleanup();
      }
    });

    it("is not trusted when git will not say where it works", async () => {
      const repo = makeRepo();
      appendFileSync(join(repo, ".git", "config"), "[extensions]\n\tnosuch = 1\n[core]\n\trepositoryformatversion = 1\n");
      await expect(copyRepo(repo)).rejects.toThrow("git gives no answer");
      // A folder that only looks like one is not a repository, and does no harm.
      const plain = join(base, "plain");
      mkdirSync(join(plain, ".git"), { recursive: true });
      await (await copyRepo(plain)).cleanup();
    });

    it("runs no hook of the original by its full path, and still finds borrowed objects", async () => {
      const repo = makeRepo();
      mkdirSync(join(repo, "hooks"));
      git(repo, "config", "core.hooksPath", join(repo, "hooks"));
      git(base, "clone", "-q", "--shared", repo, "clone");
      const clone = join(base, "clone");
      const alternates = join(clone, ".git", "objects", "info", "alternates");
      writeFileSync(alternates, "../../../repo/.git/objects\n");
      expect(git(clone, "log", "--oneline")).toContain("first");
      const copies = [await copyRepo(repo), await copyRepo(clone)];
      try {
        expect(git(copies[0]!.dir, "config", "core.hooksPath").trim()).toBe(join(copies[0]!.dir, "hooks"));
        expect(git(copies[1]!.dir, "log", "--oneline")).toContain("first");
      } finally {
        for (const copy of copies) await copy.cleanup();
      }
    });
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

  it("a remote with a relative address is still found from the copy", async () => {
    const repo = makeRepo();
    git(base, "init", "-q", "-b", "main", "--bare", join(base, "near.git"));
    git(repo, "remote", "add", "near", "../near.git");
    git(repo, "push", "-q", "near", "HEAD:main");
    const copy = await copyRepo(repo);
    try {
      expect(git(copy.dir, "ls-remote", "near")).toContain("refs/heads/main");
      expect(git(repo, "remote", "get-url", "near").trim()).toBe("../near.git");
    } finally {
      await copy.cleanup();
    }
  });

  it("cannot push from the copy, and can still fetch from a remote on this machine", async () => {
    const repo = makeRepo();
    const heads = (bare: string): string => git(bare, "for-each-ref");
    const remote = (name: string): string => { const bare = join(base, name); git(base, "init", "-q", "-b", "main", "--bare", bare); return bare; };
    const [origin, second, lib] = [remote("origin.git"), remote("second.git"), remote("lib.git")] as [string, string, string];
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "-u", "origin", "main");
    git(repo, "remote", "add", "two", second);
    git(repo, "remote", "set-url", "--add", "--push", "two", second);
    git(repo, "remote", "set-url", "--add", "--push", "two", origin);
    git(repo, "push", "-q", lib, "main");
    git(repo, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib, "lib");
    git(repo, "commit", "-qm", "with lib");
    const tree = join(base, "tree");
    git(repo, "worktree", "add", "-q", "-b", "side", tree);
    const before = [origin, second, lib].map(heads);
    for (const from of [repo, tree]) {
      const copy = await copyRepo(from);
      try {
        const dirs = [copy.dir, ...(from === repo ? [join(copy.dir, "lib")] : [])];
        for (const dir of dirs) {
          git(dir, "commit", "-q", "--allow-empty", "-m", "more");
          for (const args of [["push"], ["push", "origin", "HEAD:main"], ["push", "two", "HEAD:x"], ["push", "--force", "origin", "HEAD:other"]]) expect(() => execFileSync("git", args, { cwd: dir, stdio: "pipe" }), `${dir} ${args.join(" ")}`).toThrow();
          git(dir, "fetch", "-q", "origin");
          expect(git(dir, "remote", "get-url", "origin").trim()).toBe(dir === copy.dir ? origin : lib);
        }
      } finally {
        await copy.cleanup();
      }
    }
    expect([origin, second, lib].map(heads)).toEqual(before);
    expect(git(repo, "remote", "get-url", "--push", "origin").trim()).toBe(origin);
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

  it("is not hidden from by a pyvenv.cfg in a source folder", () => {
    const repo = makeRepo();
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "pyvenv.cfg"), "");
    writeFileSync(join(repo, "src", "x.py"), "1\n");
    const seen = new Set([repoFingerprint(repo)]);
    writeFileSync(join(repo, "src", "x.py"), "2\n");
    seen.add(repoFingerprint(repo));
    expect(seen.size).toBe(2);
    // Nor by an interpreter beside it: only the folders of an environment are left out.
    mkdirSync(join(repo, "src", "bin"));
    writeFileSync(join(repo, "src", "bin", "python"), "");
    seen.add(repoFingerprint(repo));
    writeFileSync(join(repo, "src", "x.py"), "3\n");
    seen.add(repoFingerprint(repo));
    expect(seen.size).toBe(4);
  });

  it("asks git about its own folder, whatever core.worktree says", () => {
    const repo = makeRepo();
    git(repo, "config", "core.worktree", makeRepo("other"));
    const before = repoFingerprint(repo);
    execFileSync("git", ["--work-tree", repo, "add", "-f", "a.txt"], { cwd: repo });
    writeFileSync(join(repo, "a.txt"), "two\n");
    expect(repoFingerprint(repo)).not.toBe(before);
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
