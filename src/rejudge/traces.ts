// Reads an attempt's traces again for markscheme rejudge, so trajectory checks are evaluated again rather than taken
// from results.json. The suite case's own `traces:` paths come from the trusted suite file, so they are read from it,
// as in the run, wherever they point. The trace list in results.json is untrusted (it comes from the job that ran the
// agent), so a stored path is only read when it names a trace file (.jsonl, .ndjson or .json) inside the suite folder
// or the results folder, after following links. A stored path that says a `traces:` entry gave it (see
// suiteTracesMarker in src/runner.ts) is not read: that entry is read again from the suite file instead.

import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { isInside, OUTSIDE_FOLDERS_NOTE, storedTracePath, suiteTracePaths, suiteTracesEntry } from "../runner.ts";
import { loadTraces } from "../traces/index.ts";
import type { SuiteCase, Trace } from "../types.ts";

/** The folders stored trace paths are relative to: the suite file's folder, then the folder that holds results.json. */
export interface TraceDirs {
  suite: string;
  results: string;
}

/** Most stored trace files rejudge reads for one attempt. More than this counts as unreadable. */
export const MAX_TRACE_FILES_PER_ATTEMPT = 1000;

const TRACE_FILE = /\.(jsonl|ndjson|json)$/i;

/** What the trajectory checks of one attempt see, as the runner builds it. */
export interface AttemptTraces {
  traces: Trace[];
  errors: string[];
  notes: string[];
  /** The trace files read, as the runner stores them in results.json. */
  files?: string[];
}

function realInside(root: string, path: string): boolean {
  try {
    return isInside(realpathSync(root), realpathSync(path)) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The absolute path of a trace file as results.json stored it (see storedTracePath in src/runner.ts), or null when
 * it is not a trace file inside the suite folder or the results folder: an absolute path, a path that climbs out,
 * a link that leads out, a missing file, or a name stored without its folder.
 */
export function resolveStoredTrace(stored: string, dirs: TraceDirs): string | null {
  if (stored.includes(OUTSIDE_FOLDERS_NOTE) || isAbsolute(stored) || !TRACE_FILE.test(stored)) return null;
  for (const root of [dirs.suite, dirs.results]) {
    const candidate = resolve(root, stored);
    if (isInside(root, candidate) && realInside(root, candidate)) return candidate;
  }
  return null;
}

/** How reading an attempt's traces again went. */
export type TraceLoad =
  /** Every trace file was read (or there were none): the trajectory checks are evaluated again on these. */
  | { status: "read"; traces: AttemptTraces }
  /** rejudgeRun was given no folders, so it cannot look for the stored files: the stored statuses are kept. */
  | { status: "no-folders" }
  /** A stored file could not be found or read: the trajectory checks become errors with this problem. */
  | { status: "unreadable"; problem: string };

/** Longest stored path quoted in a problem message. The path comes from results.json, so it is shortened. */
const MAX_QUOTED_PATH_CHARS = 200;

function quotedPath(stored: string): string {
  const shown = stored.length > MAX_QUOTED_PATH_CHARS ? `${stored.slice(0, MAX_QUOTED_PATH_CHARS - 3)}...` : stored;
  return JSON.stringify(shown);
}

/**
 * The stored files of an attempt that rejudge reads itself, as absolute paths, or the problem that makes the load
 * "unreadable". A stored path a `traces:` entry of the case gave (suiteTracesEntry) is left out, since that entry is
 * read from the suite file, but it must name an entry the case has.
 */
function storedFilesToRead(storedFiles: readonly string[], entries: number, dirs: TraceDirs): { paths: string[] } | { problem: string } {
  if (storedFiles.length > MAX_TRACE_FILES_PER_ATTEMPT) {
    return { problem: `results.json lists ${storedFiles.length} trace files for this attempt, more than the ${MAX_TRACE_FILES_PER_ATTEMPT} rejudge reads` };
  }
  const paths: string[] = [];
  for (const stored of storedFiles) {
    const entry = suiteTracesEntry(stored);
    if (entry !== undefined) {
      if (entry > entries) return { problem: `the stored trace file ${quotedPath(stored)} names a \`traces:\` entry that this case of the suite file does not have` };
      continue;
    }
    const path = resolveStoredTrace(stored, dirs);
    if (path === null) return { problem: `the stored trace file ${quotedPath(stored)} is not a trace file inside the suite folder or the results folder` };
    paths.push(path);
  }
  return { paths };
}

/**
 * Loads an attempt's traces as the runner did: the suite case's `traces:` paths first (with `~` expanded, as the
 * runner does), then the stored files, except for a fixed-output case, whose stored list is never read. A `traces:` path that does not exist where rejudge runs is a trace error that
 * names it, as in the run, so its trajectory checks do not pass on it. With folders given, a stored file that is not a
 * trace file inside them (missing, outside, or a link that leads out), a stored `traces:` entry the case does not
 * have, or more than MAX_TRACE_FILES_PER_ATTEMPT stored files, makes the load "unreadable". Without folders it is
 * "no-folders" whenever there is a trace to read.
 */
export async function loadAttemptTraces(suiteCase: SuiteCase, storedFiles: readonly string[], dirs: TraceDirs | undefined): Promise<TraceLoad> {
  const configured = suiteTracePaths(suiteCase);
  // A fixed-output case runs no command, so the run reads only its `traces:` paths. The stored list is never read for
  // it, so a file the agent's job adds to results.json cannot add calls to a recorded trajectory.
  if (suiteCase.output !== undefined) storedFiles = [];
  if (configured.length === 0 && storedFiles.length === 0) return { status: "read", traces: { traces: [], errors: [], notes: [] } };
  if (dirs === undefined) return { status: "no-folders" };
  const stored = storedFilesToRead(storedFiles, configured.length, dirs);
  if ("problem" in stored) return { status: "unreadable", problem: stored.problem };
  const show = (absolute: string) => storedTracePath(absolute, dirs.suite, dirs.results, suiteCase.traces);
  const loaded = await loadTraces([...configured, ...stored.paths], dirs.suite, show);
  return { status: "read", traces: { traces: loaded.traces, errors: loaded.errors, notes: loaded.notes, files: loaded.files } };
}
