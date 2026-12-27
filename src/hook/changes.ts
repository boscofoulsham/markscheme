// Whether the files in the repository changed since this session was last checked. It is asked on every stop, so it is
// cheap: git says which files differ from the index and only those are read.
//
// Limits: files git ignores are left out, or every test run would count as a change. Outside git, sizes and times
// stand in for content, and a folder with more than 20,000 files gets no answer. On a session's first stop there is no earlier
// state, so file times are compared with the start of the session: a deleted file is not seen, and a change made by
// something else in that time is. Hence the wording "files have changed", never "the agent changed files".

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../util/git.ts";
import { sha } from "./state.ts";

const SKIP = new Set([".git", ".markscheme", "node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv", "venv", ".DS_Store"]);
const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_WALK_FILES = 20_000;

const skipped = (path: string): boolean => path.split("/").some((part) => SKIP.has(part));

/** Path to a git blob id, or to a size and time where the file is not read. */
type Listing = Map<string, string>;

function describeFile(path: string): string | undefined {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > MAX_READ_BYTES) return `${info.size}:${info.mtimeMs}`;
    // The same id git gives it, so that committing a file unchanged is not a change.
    return createHash("sha1").update(`blob ${info.size}\0`).update(readFileSync(path)).digest("hex");
  } catch {
    return undefined;
  }
}

function gitListing(repo: string): { files: Listing; dirty: boolean } | undefined {
  // Named, or core.worktree could have git compare the index with another folder.
  const opts = { workTree: repo, timeoutMs: 10_000 };
  const index = git(repo, ["ls-files", "-s", "-z"], opts);
  const touched = git(repo, ["ls-files", "-m", "-o", "-z", "--exclude-standard"], opts);
  if (index === undefined || touched === undefined) return undefined;
  const files: Listing = new Map();
  for (const entry of index.split("\0")) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    if (tab > 0 && !skipped(path)) files.set(path, entry.slice(0, tab).split(" ")[1] ?? "");
  }
  let dirty = false;
  for (const path of new Set(touched.split("\0"))) {
    if (path === "" || skipped(path)) continue;
    dirty = true;
    const now = describeFile(join(repo, path));
    if (now === undefined) files.delete(path);
    else files.set(path, now);
  }
  return { files, dirty };
}

function walkListing(repo: string): { files: Listing; dirty: boolean } | undefined {
  const files: Listing = new Map();
  const folders = [""];
  while (folders.length > 0) {
    const folder = folders.pop() as string;
    let entries;
    try {
      entries = readdirSync(join(repo, folder), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (SKIP.has(entry.name)) continue;
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) folders.push(path);
      else {
        if (files.size >= MAX_WALK_FILES) return undefined;
        try {
          const info = lstatSync(join(repo, path));
          files.set(path, `${info.size}:${info.mtimeMs}`);
        } catch {
          // Gone since the folder was read.
        }
      }
    }
  }
  return { files, dirty: false };
}

export interface Changes {
  /** To compare with at the next stop. */
  state?: string;
  /** What to tell the person, when something changed. */
  note?: string;
  /** True when the change may be older than the session. */
  unsure?: boolean;
}

/** `earlier` is the state this session last left, `since` when the session began, where they are known. */
export function changesIn(repo: string, earlier: string | undefined, since: number | undefined): Changes {
  const listing = gitListing(repo) ?? walkListing(repo);
  if (!listing) return {};
  const state = sha(JSON.stringify([...listing.files].sort(([a], [b]) => (a < b ? -1 : 1))));
  if (earlier !== undefined) return state === earlier ? { state } : { state, note: "files have changed since the last check" };
  if (since !== undefined) {
    const newer = [...listing.files.keys()].some((path) => {
      try {
        return lstatSync(join(repo, path)).mtimeMs > since;
      } catch {
        return false;
      }
    });
    return newer ? { state, note: "files have changed since this session began" } : { state };
  }
  return listing.dirty ? { state, unsure: true, note: "there are uncommitted changes, which may or may not be from this session (this is its first stop)" } : { state };
}
