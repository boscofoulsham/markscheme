// Run state on this machine: runs/<id>.json holds the run, runs/<id>.events.jsonl its events. Several agents,
// hooks and CLIs can write at once, so the run file is replaced atomically under a lock folder, and each event is
// one appended line.
//
// Limits: the lock assumes a local disk (not NFS or a synced folder). A lock older than 30 seconds is taken to be
// left over from a killed process. Events are never rotated; only the newest 4 MB of a run's events are read.

import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleaner, MAX_TEXT, type Cleaner } from "./clean.ts";
import { markschemeHome } from "./home.ts";
import type { NewRun, Run, RunEvent, RunStatus, RunStore, RunUpdate } from "./types.ts";

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_RUN_BYTES = 256 * 1024;
const MAX_EVENTS_BYTES = 4 * 1024 * 1024;
const STALE_LOCK_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

export class NoSuchRunError extends Error {
  constructor(id: string) {
    super(`no such run: ${id}`);
    this.name = "NoSuchRunError";
  }
}

/** Ids become file names, so anything that could name another folder or a hidden file is refused. */
function checkId(id: string): string {
  if (!ID.test(id)) throw new Error("run id must be 1 to 128 letters, digits, - or _, and start with a letter or digit");
  return id;
}

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;

export class LocalRunStore implements RunStore {
  readonly id: string;
  private readonly dir: string;
  private readonly clean: Cleaner;

  constructor(env: Record<string, string | undefined>) {
    this.dir = join(markschemeHome(env), "runs");
    this.id = `local:${this.dir}`;
    this.clean = cleaner(env);
  }

  async start(input: NewRun): Promise<Run> {
    const run = this.clean.run(input);
    const id = checkId(input.id ?? `run_${randomUUID()}`);
    return this.locked(id, () => {
      // Starting an id that exists keeps the first run: a retry must not wipe what has happened since.
      const existing = this.read(id);
      if (existing) return existing;
      const now = new Date().toISOString();
      const created: Run = {
        id,
        title: run.title,
        repo: run.repo ?? null,
        chat_url: run.chat_url ?? null,
        agent: run.agent,
        parent_id: run.parent_id ?? null,
        status: run.status ?? "running",
        started_at: now,
        updated_at: now,
        needs: null,
        result: null,
      };
      this.write(created);
      return created;
    });
  }

  async update(input: RunUpdate): Promise<void> {
    const id = checkId(input.id);
    const update = this.clean.update(input);
    await this.locked(id, () => {
      const run = this.read(id);
      if (!run) throw new NoSuchRunError(id);
      const at = new Date().toISOString();
      if (update.status !== undefined) {
        run.status = update.status;
        // The old result belongs to a run that had ended.
        if (update.status !== "done" && update.status !== "failed") run.result = null;
      }
      if (update.title !== undefined) run.title = update.title;
      if (update.needs !== undefined) run.needs = update.needs;
      run.updated_at = at;
      if (update.event) {
        const { kind, text, data } = update.event;
        const event: RunEvent = { run_id: id, at, kind, text, data: data ?? null };
        this.append(id, event);
      }
      this.write(run);
    });
  }

  async finish(id: string, status: Extract<RunStatus, "done" | "failed">, result: string): Promise<void> {
    checkId(id);
    await this.locked(id, () => {
      const run = this.read(id);
      if (!run) throw new NoSuchRunError(id);
      this.write({ ...run, status, result: this.clean.text(result, MAX_TEXT), needs: null, updated_at: new Date().toISOString() });
    });
  }

  async list(): Promise<Run[]> {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (error) {
      if (code(error) === "ENOENT") return [];
      throw error;
    }
    const runs: Run[] = [];
    for (const name of names) {
      const id = name.endsWith(".json") ? name.slice(0, -5) : "";
      const run = ID.test(id) ? this.read(id) : undefined;
      if (run) runs.push(run);
    }
    return runs.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  async events(id: string): Promise<RunEvent[]> {
    checkId(id);
    let text: string;
    try {
      const fd = openSync(join(this.dir, `${id}.events.jsonl`), "r");
      try {
        const size = fstatSync(fd).size;
        const buffer = Buffer.alloc(Math.min(size, MAX_EVENTS_BYTES));
        const read = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
        text = buffer.toString("utf8", 0, read);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (code(error) === "ENOENT") return [];
      throw error;
    }
    const events: RunEvent[] = [];
    for (const line of text.split("\n")) {
      try {
        const event = JSON.parse(line) as RunEvent;
        if (event?.run_id === id && typeof event.text === "string") events.push(event);
      } catch {
        // A line cut short by a crash, or the blank ones around entries.
      }
    }
    return events;
  }

  /** A damaged or oversized file reads as absent from lists, but must not be silently overwritten by start. */
  private read(id: string): Run | undefined {
    const path = join(this.dir, `${id}.json`);
    try {
      if (statSync(path).size > MAX_RUN_BYTES) return undefined;
      const run = JSON.parse(readFileSync(path, "utf8")) as Run;
      return run?.id === id && typeof run.updated_at === "string" ? run : undefined;
    } catch {
      return undefined;
    }
  }

  private write(run: Run): void {
    const path = join(this.dir, `${run.id}.json`);
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(run, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  private append(id: string, event: RunEvent): void {
    // The leading newline ends any line a killed writer left half written, so this entry stays readable.
    appendFileSync(join(this.dir, `${id}.events.jsonl`), `\n${JSON.stringify(event)}\n`, { mode: 0o600 });
  }

  private async locked<T>(id: string, work: () => T): Promise<T> {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const lock = join(this.dir, `${id}.lock`);
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        mkdirSync(lock, { mode: 0o700 });
        break;
      } catch (error) {
        if (code(error) !== "EEXIST") throw error;
      }
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) rmdirSync(lock);
      } catch {
        // Someone else removed it first.
      }
      if (Date.now() > deadline) throw new Error(`run ${id} is locked by another process`);
      await new Promise((done) => setTimeout(done, 5 + Math.random() * 20));
    }
    try {
      return work();
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
}
