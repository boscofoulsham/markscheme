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

/**
 * Loads an attempt's traces as the runner did: the suite case's `traces:` paths first, then the stored files.
 * Null when rejudge cannot read them all (no folders given, too many files, or a stored file it cannot resolve),
 * so the trajectory checks keep the status results.json gives them.
 */
export async function loadAttemptTraces(suiteCase: SuiteCase, storedFiles: readonly string[], dirs: TraceDirs | undefined): Promise<AttemptTraces | null> {
  const configured = suiteCase.traces ?? [];
  if (configured.length === 0 && storedFiles.length === 0) return { traces: [], errors: [], notes: [] };
  if (dirs === undefined || storedFiles.length > MAX_TRACE_FILES_PER_ATTEMPT) return null;
  const resolved = storedFiles.map((f) => resolveStoredTrace(f, dirs));
  if (resolved.some((f) => f === null)) return null;
  const loaded = await loadTraces([...configured, ...(resolved as string[])], dirs.suite, (absolute) => storedTracePath(absolute, dirs.suite, dirs.results));
  return { traces: loaded.traces, errors: loaded.errors, notes: loaded.notes };
}
