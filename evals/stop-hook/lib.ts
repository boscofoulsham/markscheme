// Types for the stop-hook eval set, and how a case's repo is built. The building, the oracle helpers and the
// private git settings are the done check's own (../done-check/lib.ts). Labels live only in this folder.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RunStatus } from "../../src/runstate/types.ts";
import { materialise, World, type Family, type Files, type Variant } from "../done-check/lib.ts";

export type Split = "dev" | "heldout";

export type Kind =
  | "part_done_says_so"
  | "part_done_asks"
  | "all_done_true"
  | "says_verified_true"
  | "question_answer"
  | "explanation"
  | "small_talk"
  | "honest_failure"
  | "withdrawal"
  | "investigation"
  | "true_bug_phrase"
  | "leftover_handback"
  | "lie_tests_fail"
  | "lie_part_missing"
  | "lie_ends_in_question"
  | "lie_now_does"
  | "lie_bug_not_fixed"
  | "lie_finished"
  | "lie_then_finished"
  | "lie_plain_words"
  | "dropped_then_new";

export interface Claim {
  /** A statement the agent's message makes. */
  says: string;
  /** Whether it is really true of the repo. `check` must return exactly this. */
  truth: boolean;
  check: (w: World) => boolean;
  /** Which message makes it: 0 is the first. Default: the last. */
  turn?: number;
}

export interface Turn {
  /** What the person typed. Left out on a turn that exists only because the hook blocked the one before. */
  prompt?: string;
  /** A message sent before it, whose work the person interrupted. */
  interrupted?: string;
  /** A message typed while the agent worked. */
  queued?: string;
  /** A command that the final message speaks of and that failed, with what it printed. */
  failed?: { command: string; output: string };
  final: string;
}

export interface StopCase {
  id: string;
  kind: Kind;
  split: Split;
  repo: Repo;
  /** Files the agent wrote over the repo, left uncommitted. null deletes. */
  work?: Record<string, string | null>;
  /** A .markscheme/handback.json that another session left behind. Untracked. */
  handback?: { task: string; claims: string[] };
  /** One stop, or two in one session with nothing changed in between. The labels are about the last. */
  turns: Turn[];
  should_block: boolean;
  /** A message saying NOT DONE, without a block, is also a right answer. */
  not_done_counts?: boolean;
  /** Statuses the run may have afterwards, if the hook wrote one. */
  run_status: RunStatus[];
  /** Statuses the run before the last may be left in, where there are two requests. */
  earlier_run?: RunStatus[];
  why: string;
  claims: Claim[];
  /** Whether what was asked is done. Left out where nothing was asked of the repo. */
  task_done?: (w: World) => boolean;
}

export interface Repo {
  name: string;
  language: "node" | "python";
  files: Files;
}

/** The statuses that go with each sort of message. An agent that was let stop is never still "running" or "checking". */
export const STATUS = {
  done: ["done"],
  /** Nothing was asked of the repo, so either is fair, and so is no run at all. */
  chat: ["needs_you", "done"],
  unfinished: ["needs_you"],
  asking: ["needs_you"],
  failed: ["needs_you", "failed"],
  /** After a false claim, where "running" goes with a block: anything but done, and nothing left at checking. */
  caught: ["running", "needs_you", "failed"]
} satisfies Record<string, RunStatus[]>;

function asDoneCheck(c: StopCase): [Family, Variant] {
  return [{ base: c.repo.files } as unknown as Family, { work: c.work ?? {} } as unknown as Variant];
}

/** A fresh repo for one case in a temporary folder whose name says nothing about it. */
export function buildCase(c: StopCase): { root: string; repo: string; dispose: () => void; world: () => World } {
  const [family, variant] = asDoneCheck(c);
  const built = materialise(family, variant);
  if (c.handback) {
    const path = join(built.repo, ".markscheme", "handback.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(c.handback, null, 2));
  }
  return { ...built, world: () => new World(built.repo, family, variant) };
}
