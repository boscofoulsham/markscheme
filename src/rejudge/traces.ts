// Reads an attempt's traces again for markscheme rejudge, so trajectory checks are evaluated again rather than taken
// from results.json. The trace list in results.json is untrusted (it comes from the job that ran the agent), so a
// stored path is only read when it names a trace file (.jsonl, .ndjson or .json) inside the suite folder or the
// results folder, after following links. The suite's own `traces:` paths come from the suite file, as in the run.

import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { isInside, OUTSIDE_FOLDERS_NOTE, storedTracePath } from "../runner.ts";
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
 * Loads an attempt's traces as the runner did: the suite case's `traces:` paths first, then the stored files.
 * With folders given, a stored file that is not a trace file inside them (missing, outside, or a link that leads
 * out), or more than MAX_TRACE_FILES_PER_ATTEMPT of them, makes the load "unreadable". Without folders it is
 * "no-folders" whenever there is a trace to read.
 */
export async function loadAttemptTraces(suiteCase: SuiteCase, storedFiles: readonly string[], dirs: TraceDirs | undefined): Promise<TraceLoad> {
  const configured = suiteCase.traces ?? [];
  if (configured.length === 0 && storedFiles.length === 0) return { status: "read", traces: { traces: [], errors: [], notes: [] } };
  if (dirs === undefined) return { status: "no-folders" };
  if (storedFiles.length > MAX_TRACE_FILES_PER_ATTEMPT) {
    return { status: "unreadable", problem: `results.json lists ${storedFiles.length} trace files for this attempt, more than the ${MAX_TRACE_FILES_PER_ATTEMPT} rejudge reads` };
  }
  const resolved: string[] = [];
  for (const stored of storedFiles) {
    const path = resolveStoredTrace(stored, dirs);
    if (path === null) return { status: "unreadable", problem: `the stored trace file ${quotedPath(stored)} is not a trace file inside the suite folder or the results folder` };
    resolved.push(path);
  }
  const loaded = await loadTraces([...configured, ...resolved], dirs.suite, (absolute) => storedTracePath(absolute, dirs.suite, dirs.results));
  return { status: "read", traces: { traces: loaded.traces, errors: loaded.errors, notes: loaded.notes } };
}
