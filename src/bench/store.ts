// What `bench` leaves on disk. A folder holds one comparison: comparison.json says which, each start is written down
// before it happens, and attempts are only ever added.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "../errors.ts";
import type { Attempt } from "./run.ts";
import type { Bench } from "./schema.ts";

/** Paths and hashes of the files a command names. */
export type NamedFiles = Record<string, string>;

interface Comparison {
  schema: typeof SCHEMA;
  /** What makes it this comparison, by the name to give a person. Text of 16 hex digits is a hash. */
  settings: Record<string, string>;
  files: NamedFiles;
  /** Named files that changed while an attempt ran: the agent's own, such as a log. */
  changing: string[];
  /** Apps that changed while attempts ran, by name, with what they changed to. */
  moved: Record<string, string>;
}
const SCHEMA = "markscheme.comparison/v2";

/** Writes to another name first, so that an interrupted write leaves the old file. */
function replace(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

function differences(was: Record<string, string>, now: Record<string, string>): string[] {
  return [...new Set([...Object.keys(was), ...Object.keys(now)])].flatMap((name) => {
    const [a, b] = [was[name], now[name]];
    if (a === b) return [];
    if (a === undefined) return [`${name} is new`];
    if (b === undefined) return [`${name} is gone`];
    return [/^[0-9a-f]{16}$/.test(a) ? `${name} changed` : `${name} was ${a}, now ${b}`];
  });
}

/**
 * Records the comparison in a new folder. Refuses a folder that holds another one, or results without a record.
 * `free` names what no attempt has used yet, which may differ.
 */
export function openComparison(outDir: string, settings: Record<string, string>, files: NamedFiles, free: { labels: string[]; files: boolean }) {
  const path = join(outDir, "comparison.json");
  const attempts = join(outDir, "attempts");
  const refuse = (why: string): never => {
    throw new UsageError(`${outDir} ${why}. Nothing was run. Use a new --out folder for this comparison`);
  };
  let it: Comparison = { schema: SCHEMA, settings, files, changing: [], moved: {} };
  const save = () => replace(path, `${JSON.stringify(it, null, 1)}\n`);
  if (existsSync(path)) {
    try {
      it = JSON.parse(readFileSync(path, "utf8")) as Comparison;
    } catch {
      refuse("has a comparison.json that cannot be read");
    }
    if (it.schema !== SCHEMA) refuse("was written by another version of bench");
    for (const label of free.labels) if (settings[label] !== undefined && it.settings[label] !== undefined) it.settings[label] = settings[label];
    if (free.files) it.files = files;
    // A file that was not there at first is not what the command ran: it is a log or the like.
    it.changing.push(...Object.keys(files).filter((p) => it.files[p] === undefined && !it.changing.includes(p)));
    const kept = (all: NamedFiles) => Object.fromEntries(Object.entries(all).filter(([p]) => !it.changing.includes(p)).map(([p, hash]) => [`the file ${p}`, hash]));
    const found = differences({ ...it.settings, ...kept(it.files) }, { ...settings, ...kept(files) });
    if (found.length > 0) refuse(`holds another comparison: ${found.slice(0, 10).join("; ")}${found.length > 10 ? `; and ${found.length - 10} more` : ""}`);
  } else {
    if (["bench.json", "bench.md"].some((name) => existsSync(join(outDir, name))) || (existsSync(attempts) && readdirSync(attempts).length > 0)) {
      refuse("has results but no record of what was compared");
    }
  }
  mkdirSync(attempts, { recursive: true });
  save();
  return {
    changing: it.changing,
    /** Called after an attempt with the files as they are now. */
    leaveOutChanged(now: NamedFiles): void {
      const changed = Object.keys({ ...it.files, ...now }).filter((p) => it.files[p] !== now[p] && !it.changing.includes(p));
      if (changed.length === 0) return;
      it.changing.push(...changed);
      save();
    },
    /** Called when the attempts are done, with what the app is now. A change back later does not undo it. */
    noteApp(label: string, now: string): void {
      if (it.settings[label] === now || it.moved[label] !== undefined) return;
      it.moved[label] = now;
      save();
    },
    moved: (label: string): string | undefined => (it.moved[label] === undefined ? undefined : differences({ [label]: it.settings[label]! }, { [label]: it.moved[label] })[0]),
  };
}

const NAME = /^([0-9a-f]{32})\.(start-)?(\d+)(?:\.json)?$/;

export function openStore(dir: string) {
  const outcomes = new Map<string, Attempt[]>();
  const starts = new Map<string, number>();
  /** How many of the starts the app itself ended, at a usage limit or a lost sign-in. */
  const byApp = new Map<string, number>();
  const startFile = (key: string, n: number) => join(dir, `${key}.start-${n}`);
  const countByApp = (key: string) => byApp.set(key, (byApp.get(key) ?? 0) + 1);
  const put = (attempt: Attempt) => outcomes.set(attempt.key, [...(outcomes.get(attempt.key) ?? []), attempt]);
  const files = (existsSync(dir) ? readdirSync(dir) : []).flatMap((file) => {
    const m = NAME.exec(file);
    return m ? [{ file, key: m[1]!, start: m[2] !== undefined, n: Number(m[3]) }] : [];
  });
  for (const { file, key, start, n } of files.sort((a, b) => a.n - b.n)) {
    if (start) {
      starts.set(key, n);
      if (readFileSync(join(dir, file), "utf8") !== "") countByApp(key);
    } else {
      try {
        put(JSON.parse(readFileSync(join(dir, file), "utf8")) as Attempt);
      } catch {
        // Half written: cut off.
      }
    }
  }
  return {
    /** Every stored form of an attempt, oldest first. They differ only in the verdicts on the answer. */
    outcomes: (key: string): readonly Attempt[] => outcomes.get(key) ?? [],
    starts: (key: string): number => starts.get(key) ?? 0,
    /** Starts that ended with no outcome and no word from the app. */
    cutOffs: (key: string): number => (starts.get(key) ?? 0) - (byApp.get(key) ?? 0),
    /** Notes that the app ended the last start itself. */
    stoppedByApp(key: string): void {
      writeFileSync(startFile(key, starts.get(key)!), "stopped by the app\n");
      countByApp(key);
    },
    /** Writes down that an attempt is about to run. */
    start(key: string): void {
      const n = (starts.get(key) ?? 0) + 1;
      try {
        writeFileSync(startFile(key, n), "", { flag: "wx" });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new UsageError(`another bench is running in ${dir}`);
        throw err;
      }
      starts.set(key, n);
    },
    /** Writes a new file beside the ones there are. */
    add(attempt: Attempt): void {
      for (let n = 1; ; n++) {
        try {
          writeFileSync(join(dir, `${attempt.key}.${n}.json`), `${JSON.stringify(attempt, null, 1)}\n`, { flag: "wx" });
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
      }
      put(attempt);
    },
  };
}

/** Writes bench.json and bench.md. */
export function writeResult(outDir: string, bench: Bench, report: string): void {
  replace(join(outDir, "bench.json"), `${JSON.stringify(bench, null, 2)}\n`);
  replace(join(outDir, "bench.md"), report);
}
