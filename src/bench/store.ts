// What `bench` leaves on disk. Attempts are only ever added, and an earlier result is moved aside when the new one
// does not cover it.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { measured } from "./analyse.ts";
import type { Attempt } from "./run.ts";
import { parseBench, type Bench, type BenchArm } from "./schema.ts";

export interface Store {
  /** Every stored attempt under a key, oldest first. */
  versions(key: string): readonly Attempt[];
  all(): Attempt[];
  /** Writes a new file beside the ones there are. */
  add(attempt: Attempt): void;
}

const NAME = /^([0-9a-f]{32})(?:\.(\d+))?\.json$/;
const nameOf = (key: string, n: number) => (n === 1 ? `${key}.json` : `${key}.${n}.json`);

export function openStore(dir: string): Store {
  mkdirSync(dir, { recursive: true });
  const found = new Map<string, Attempt[]>();
  const put = (key: string, attempt: Attempt) => found.set(key, [...(found.get(key) ?? []), attempt]);
  const files = readdirSync(dir).flatMap((file) => {
    const m = NAME.exec(file);
    return m ? [{ file, key: m[1]!, n: Number(m[2] ?? 1) }] : [];
  });
  for (const { file, key } of files.sort((a, b) => a.n - b.n)) {
    try {
      put(key, JSON.parse(readFileSync(join(dir, file), "utf8")) as Attempt);
    } catch {
      // Half written: the attempt runs again.
    }
  }
  return {
    versions: (key) => found.get(key) ?? [],
    all: () => [...found.values()].flat(),
    add(attempt) {
      for (let n = 1; ; n++) {
        try {
          writeFileSync(join(dir, nameOf(attempt.key, n)), `${JSON.stringify(attempt, null, 1)}\n`, { flag: "wx" });
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
      }
      put(attempt.key, attempt);
    },
  };
}

const setting = (a: BenchArm) => JSON.stringify([a.adapter, a.model, a.effort, a.skill?.sha256]);
const problemsIn = (a: BenchArm) => Object.values(a.kinds).some((k) => k.problems.length > 0);

/** What the new result would lose of the old one, or undefined when it covers all of it. */
function lost(old: Bench, now: Bench): string | undefined {
  if (old.suite !== now.suite) return `it is for the suite "${old.suite}"`;
  const cases = new Set(now.cases.map((c) => c.id));
  if (old.cases.some((c) => !cases.has(c.id))) return "it has cases that this run did not";
  const less = old.arms.filter(measured).filter((a) => {
    const b = now.arms.find((x) => x.id === a.id);
    return !b || !measured(b) || setting(a) !== setting(b) || b.completed < a.completed || (problemsIn(b) && !problemsIn(a));
  });
  return less.length > 0 ? `this run has less, or something else, on ${less.map((a) => a.id).join(", ")}` : undefined;
}

const there = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Why the results in `outDir` must be kept, or undefined when there are none or the new ones replace them. */
function whyKeep(outDir: string, now: Bench): string | undefined {
  const [json, report] = [join(outDir, "bench.json"), join(outDir, "bench.md")];
  if (there(json)) {
    try {
      const why = lost(parseBench(readFileSync(json, "utf8"), json), now);
      if (why) return why;
    } catch {
      return "it is not a result this version of bench can read";
    }
  }
  if (!there(report)) return undefined;
  try {
    return there(json) && readFileSync(report, "utf8").startsWith("# Bench: ") ? undefined : "bench did not write it";
  } catch {
    return "bench did not write it";
  }
}

/** Writes bench.json and bench.md. Returns a line to print when earlier ones were moved to another name. */
export function writeResult(outDir: string, bench: Bench, report: string): string | undefined {
  mkdirSync(outDir, { recursive: true });
  const why = whyKeep(outDir, bench);
  let line: string | undefined;
  if (why !== undefined) {
    let n = 1;
    while (["json", "md"].some((end) => existsSync(join(outDir, `bench-kept-${n}.${end}`)))) n++;
    const moved = ["json", "md"].filter((end) => there(join(outDir, `bench.${end}`)));
    for (const end of moved) renameSync(join(outDir, `bench.${end}`), join(outDir, `bench-kept-${n}.${end}`));
    line = `kept the earlier ${moved.map((end) => `bench.${end}`).join(" and ")} as ${moved.map((end) => `bench-kept-${n}.${end}`).join(" and ")}: ${why}`;
  }
  for (const [name, text] of [["bench.json", `${JSON.stringify(bench, null, 2)}\n`], ["bench.md", report]] as const) {
    writeFileSync(join(outDir, `${name}.tmp`), text);
    renameSync(join(outDir, `${name}.tmp`), join(outDir, name));
  }
  return line;
}
