// The MCP tool "loop_check", as plain data and a handler. The integrator registers it with registerTool.

import type { McpTool } from "../mcp/tools.ts";
import { markschemeHome } from "../runstate/home.ts";
import { checkLoopId, decideLoop, loadLoop, parseRound, recordDiagnosis, recordRound } from "./store.ts";
import { DIAGNOSIS_KINDS } from "./types.ts";

const string = (description: string): Record<string, unknown> => ({ type: "string", description });

const inputSchema = {
  type: "object",
  properties: {
    loop: string("A name for this loop, the same for every round: letters, digits, dots, dashes, underscores."),
    round: {
      type: "object",
      description: "The round just finished. An empty failures list means it converged.",
      properties: {
        failures: {
          type: "array",
          items: { type: "object", properties: { text: string("What failed."), kind: string("A short label for the underlying kind of problem, the same label every time that kind comes back (for example: quoting, off-by-one, flaky-test). Always give one: without it, repeats that are worded differently are missed.") }, required: ["text"] },
        },
        cost: { type: "object", properties: { tokens: { type: "number" }, ms: { type: "number" }, usd: { type: "number" } } },
        value: { type: "number", description: "How much the round was worth, on a scale you keep to." },
      },
      required: ["failures"],
    },
    diagnosis: {
      type: "object",
      description: "Answers a request to diagnose or redesign.",
      properties: {
        why: string("Why this keeps happening."),
        change: string("What will be different."),
        kind: { type: "string", enum: [...DIAGNOSIS_KINDS] },
      },
      required: ["why", "change", "kind"],
    },
  },
  required: ["loop"],
};

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const loopTools: McpTool[] = [
  {
    name: "loop_check",
    description:
      "Call after each round of review or repair, with what failed. Answers continue, diagnose, redesign or stop. Do not start another round unless it says continue.",
    inputSchema,
    async call(args, ctx) {
      try {
        if (typeof args.loop !== "string") throw new Error("loop is needed");
        const id = checkLoopId(args.loop);
        let recorded: boolean | undefined;
        let refused: string | undefined;
        if (args.round !== undefined) recorded = recordRound(ctx.env, id, parseRound(args.round)).recorded;
        if (args.diagnosis !== undefined) {
          const d = args.diagnosis;
          if (!object(d) || typeof d.why !== "string" || typeof d.change !== "string" || typeof d.kind !== "string") throw new Error("a diagnosis needs why, change and kind as text");
          refused = recordDiagnosis(ctx.env, id, { why: d.why, change: d.change, kind: d.kind }).refused;
        }
        const file = loadLoop(ctx.env, id);
        if (!file) throw new Error(`no loop called ${id}`);
        const decision = decideLoop(file, { home: markschemeHome(ctx.env) });
        const notes = [
          recorded === false ? "The round was refused and not recorded." : "",
          refused ? `Diagnosis refused: ${refused}` : "",
          `${decision.action}: ${decision.message}`,
        ].filter(Boolean);
        return {
          text: notes.join("\n"),
          structured: { loop: id, rounds: file.rounds.length, ...(recorded === undefined ? {} : { recorded }), ...(refused ? { refused } : {}), ...decision },
        };
      } catch (err) {
        return { text: `loop_check: ${(err as Error).message}`, isError: true };
      }
    },
  },
];
