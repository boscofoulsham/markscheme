// `markscheme loop`. Exit codes: 0 continue or converged; 1 blocked (diagnosis, redesign or stop needed, or a
// diagnosis refused); 2 usage error.

import { closeSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CliIo, CommandHandler } from "../types.ts";
import { decideLoop, loadLoop, LoopInputError, MAX_ROUND_BYTES, parseRound, recordDiagnosis, recordRound, removeLoop, checkLoopId } from "./store.ts";
import type { Decision } from "./types.ts";

export const LOOP_HELP = `Usage: markscheme loop record   --loop <id> --round <file|-> [--json]
       markscheme loop diagnose --loop <id> --why <text> --change <text> --kind fix_cause|redesign|narrow_promise|hand_over [--json]
       markscheme loop check    --loop <id> [--json]
       markscheme loop status   --loop <id> [--json]
       markscheme loop reset    --loop <id>
--home <dir> names markscheme's own folder, for a loop that is not kept under ~/.markscheme.
A round: {"failures": [{"text": "...", "kind": "optional"}], "cost": {"tokens": 0, "ms": 0, "usd": 0}, "value": 0}
Exit codes: 0 continue or converged, 1 blocked, 2 usage error.
`;

/** Reads at most one byte more than the cap, so that a huge or endless input is refused without being swallowed. */
function readCapped(source: string | 0): string {
  const fd = source === 0 ? 0 : openSync(source, "r");
  try {
    const buffer = Buffer.alloc(MAX_ROUND_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      let read: number;
      try {
        read = readSync(fd, buffer, size, buffer.length - size, null);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EAGAIN") continue;
        if (code === "EOF") break;
        throw err;
      }
      if (read === 0) break;
      size += read;
    }
    if (size > MAX_ROUND_BYTES) throw new LoopInputError(`the round is larger than ${MAX_ROUND_BYTES} bytes`);
    return buffer.toString("utf8", 0, size);
  } finally {
    if (source !== 0) closeSync(fd);
  }
}

function report(io: CliIo, json: boolean | undefined, loop: string, decision: Decision, rounds: number, extra: Record<string, unknown> = {}): number {
  if (json) io.stdout(`${JSON.stringify({ loop, rounds, ...extra, ...decision })}\n`);
  else io.stdout(`${decision.action}${decision.converged ? " (converged)" : ""}: ${decision.message}\n`);
  return decision.action === "continue" ? 0 : 1;
}

export const cmdLoop: CommandHandler = async (args, io) => {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        loop: { type: "string" },
        round: { type: "string" },
        why: { type: "string" },
        change: { type: "string" },
        kind: { type: "string" },
        home: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      io.stdout(LOOP_HELP);
      return 0;
    }
    const [action, ...rest] = positionals;
    if (!action || !["record", "diagnose", "check", "status", "reset"].includes(action) || rest.length > 0) throw new LoopInputError("expected record, diagnose, check, status or reset");
    if (!values.loop) throw new LoopInputError("--loop <id> is needed");
    const id = checkLoopId(values.loop);
    const env = values.home?.trim() ? { ...io.env, MARKSCHEME_HOME: resolve(io.cwd, values.home) } : io.env;

    if (action === "record") {
      if (!values.round) throw new LoopInputError("--round <file|-> is needed");
      let raw: unknown;
      try {
        raw = JSON.parse(readCapped(values.round === "-" ? 0 : resolve(io.cwd, values.round)));
      } catch (err) {
        if (err instanceof LoopInputError) throw err;
        throw new LoopInputError(`cannot read the round: ${err instanceof SyntaxError ? "it is not JSON" : (err as Error).message}`);
      }
      const { recorded, rounds, decision } = recordRound(env, id, parseRound(raw));
      if (!recorded) io.stderr("markscheme: round refused and not recorded.\n");
      return report(io, values.json, id, decision, rounds, { recorded });
    }
    if (action === "diagnose") {
      const { why, change, kind } = values;
      if (why === undefined || change === undefined || kind === undefined) throw new LoopInputError("--why, --change and --kind are needed");
      if (!["fix_cause", "redesign", "narrow_promise", "hand_over"].includes(kind)) throw new LoopInputError("--kind must be fix_cause, redesign, narrow_promise or hand_over");
      const { refused, rounds, decision } = recordDiagnosis(env, id, { why, change, kind });
      if (refused) {
        io.stderr(`markscheme: diagnosis refused: ${refused}\n`);
        if (values.json) report(io, true, id, decision, rounds, { refused });
        return 1;
      }
      // The diagnosis was taken; a hand-over still ends in "stop".
      return report(io, values.json, id, decision, rounds);
    }
    if (action === "reset") {
      io.stdout(removeLoop(env, id) ? `Loop ${id} removed.\n` : `There was no loop called ${id}.\n`);
      return 0;
    }
    const file = loadLoop(env, id);
    if (!file) throw new LoopInputError(`no loop called ${id}`);
    const decision = decideLoop(file);
    if (action === "status" && !values.json) {
      io.stdout(`Loop ${id}: ${file.rounds.length} rounds, ${file.diagnoses.length} diagnoses.\n`);
      file.rounds.forEach((r, i) => io.stdout(`  round ${i + 1}: ${r.failures.length} failure(s)\n`));
    }
    return report(io, values.json, id, decision, file.rounds.length, action === "status" ? { diagnoses: file.diagnoses } : {});
  } catch (err) {
    const usage = err instanceof LoopInputError || (err as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS");
    io.stderr(`markscheme: ${(err as Error).message}\n${usage ? LOOP_HELP : ""}`);
    return 2;
  }
};
