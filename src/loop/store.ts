// One JSON file for each loop under <markscheme home>/loops. Rounds come from agents, so they are checked, capped
// and redacted before they are kept. A file that cannot be read is an error, never an empty loop: forgetting the
// history would let a stuck loop start again.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { markschemeHome } from "../runstate/home.ts";
import { redactDeep, secretValues } from "../secrets.ts";
import { MAX_FAILURE_TEXT } from "./signature.ts";
import { checkDiagnosis, decide } from "./decide.ts";
import { DIAGNOSIS_KINDS, type Decision, type Diagnosis, type DiagnosisInput, type LoopLimits, type LoopRound } from "./types.ts";

export const MAX_STORED_ROUNDS = 200;
export const MAX_ROUND_BYTES = 512 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_FAILURES = 50;

export type Env = Record<string, string | undefined>;

/** Bad input or a bad store: the caller's to fix, as opposed to a loop that is blocked. */
export class LoopInputError extends Error {}

const cut = (max: number) => z.string().transform((s) => s.slice(0, max));
const amount = z.number().finite().nonnegative();
const failureSchema = z.object({
  text: cut(MAX_FAILURE_TEXT).refine((s) => s.trim().length > 0, "a failure needs text"),
  kind: cut(100).optional(),
});
const roundSchema = z.object({
  at: cut(40).optional(),
  failures: z.array(failureSchema).max(MAX_FAILURES),
  cost: z.object({ tokens: amount.optional(), ms: amount.optional(), usd: amount.optional() }).optional(),
  value: z.number().finite().optional(),
  note: cut(MAX_FAILURE_TEXT).optional(),
});
const fileSchema = z.object({
  schema: z.literal("markscheme.loop/v1"),
  id: z.string(),
  rounds: z.array(roundSchema.required({ at: true })).max(MAX_STORED_ROUNDS),
  diagnoses: z
    .array(z.object({ why: z.string(), change: z.string(), kind: z.enum(DIAGNOSIS_KINDS), afterRound: z.number().int().nonnegative(), at: z.string().optional() }))
    .max(MAX_STORED_ROUNDS),
});

export interface LoopFile {
  schema: "markscheme.loop/v1";
  id: string;
  rounds: LoopRound[];
  diagnoses: Diagnosis[];
}

export function parseRound(value: unknown, now = new Date()): LoopRound {
  const parsed = roundSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new LoopInputError(`not a round: ${issue?.path.join(".") || "root"}: ${issue?.message ?? "invalid"}`);
  }
  return { ...parsed.data, at: parsed.data.at ?? now.toISOString() } as LoopRound;
}

export function checkLoopId(id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id)) throw new LoopInputError("a loop id is 1 to 100 letters, digits, dots, dashes or underscores, starting with a letter or digit");
  return id;
}

const dirOf = (env: Env): string => join(markschemeHome(env), "loops");
const pathOf = (env: Env, id: string): string => join(dirOf(env), `${checkLoopId(id)}.json`);

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === "ENOENT";

export function loadLoop(env: Env, id: string): LoopFile | undefined {
  const path = pathOf(env, id);
  try {
    if (statSync(path).size > MAX_FILE_BYTES) throw new LoopInputError(`${path} is too large to be a loop file`);
    return fileSchema.parse(JSON.parse(readFileSync(path, "utf8"))) as LoopFile;
  } catch (err) {
    if (isMissing(err)) return undefined;
    if (err instanceof LoopInputError) throw err;
    throw new LoopInputError(`cannot read ${path}: it is damaged or not a loop file. "markscheme loop reset --loop ${id}" removes it.`);
  }
}

export function removeLoop(env: Env, id: string): boolean {
  const path = pathOf(env, id);
  try {
    statSync(path);
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
  rmSync(path, { force: true });
  return true;
}

const sleep = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Read, change and write as one step, so that a hook and a command running together lose nothing. */
function locked<T>(env: Env, id: string, work: () => T): T {
  const lock = `${pathOf(env, id)}.lock`;
  mkdirSync(dirOf(env), { recursive: true, mode: 0o700 });
  for (let tries = 0; ; tries++) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || tries > 200) throw err;
      try {
        // Left by a process that died.
        if (Date.now() - statSync(lock).mtimeMs > 30_000) rmdirSync(lock);
      } catch {
        // Gone already.
      }
      sleep(25);
    }
  }
  try {
    return work();
  } finally {
    rmdirSync(lock);
  }
}

function save(env: Env, file: LoopFile): void {
  const temp = join(dirOf(env), `.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(temp, JSON.stringify(redactDeep(file, secretValues(env))), { mode: 0o600 });
  renameSync(temp, pathOf(env, file.id));
}

const empty = (id: string): LoopFile => ({ schema: "markscheme.loop/v1", id, rounds: [], diagnoses: [] });

export function decideLoop(file: LoopFile, limits: LoopLimits = {}): Decision {
  return decide(file.rounds, file.diagnoses, { ...limits, loopId: file.id });
}

export interface Recorded {
  recorded: boolean;
  rounds: number;
  decision: Decision;
}

/** Adds a round, unless the loop is waiting for a diagnosis or is stopped. */
export function recordRound(env: Env, id: string, round: LoopRound, limits: LoopLimits = {}): Recorded {
  return locked(env, id, () => {
    const file = loadLoop(env, id) ?? empty(id);
    const before = decideLoop(file, limits);
    // A round with nothing left to fix ends the loop, so it is taken even while a diagnosis is owed.
    if (before.action !== "continue" && round.failures.length > 0) return { recorded: false, rounds: file.rounds.length, decision: before };
    if (file.rounds.length >= MAX_STORED_ROUNDS) throw new LoopInputError(`this loop holds ${MAX_STORED_ROUNDS} rounds already`);
    file.rounds.push(round);
    save(env, file);
    return { recorded: true, rounds: file.rounds.length, decision: decideLoop(file, limits) };
  });
}

/** Adds the rounds not yet held, blocked or not: for the stop hook, which sees rounds that have already happened. */
export function syncRounds(env: Env, id: string, rounds: readonly LoopRound[]): LoopFile {
  return locked(env, id, () => {
    const file = loadLoop(env, id) ?? empty(id);
    const held = new Set(file.rounds.map((r) => r.at));
    const fresh = rounds.filter((r) => !held.has(r.at));
    if (fresh.length > 0) {
      file.rounds.push(...fresh.map((r) => parseRound(r)));
      // Dropping old rounds moves the diagnoses with them.
      const dropped = file.rounds.length - MAX_STORED_ROUNDS;
      if (dropped > 0) {
        file.rounds.splice(0, dropped);
        file.diagnoses = file.diagnoses.flatMap((d) => (d.afterRound > dropped ? [{ ...d, afterRound: d.afterRound - dropped }] : []));
      }
      save(env, file);
    }
    return file;
  });
}

export function recordDiagnosis(env: Env, id: string, input: DiagnosisInput, limits: LoopLimits = {}): { refused?: string; rounds: number; decision: Decision } {
  return locked(env, id, () => {
    const file = loadLoop(env, id);
    if (!file) throw new LoopInputError(`no loop called ${id}`);
    const text = { why: input.why.slice(0, MAX_FAILURE_TEXT), change: input.change.slice(0, MAX_FAILURE_TEXT), kind: input.kind };
    const refused = checkDiagnosis(text, file.rounds, file.diagnoses, limits);
    if (refused) return { refused, rounds: file.rounds.length, decision: decideLoop(file, limits) };
    file.diagnoses.push({ ...text, kind: text.kind as Diagnosis["kind"], afterRound: file.rounds.length, at: new Date().toISOString() });
    save(env, file);
    return { rounds: file.rounds.length, decision: decideLoop(file, limits) };
  });
}
