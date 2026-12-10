// A tiny, deterministic fake agent for a fictional parcel-tracking service ("Parcelly"). It exists only to test
// trajectory checks on traces that the agent writes itself, through the three-job workflow (run with defer-judge,
// then rejudge in a fresh job). No network, no randomness.
// markscheme passes the case input in MARKSCHEME_INPUT and a fresh folder for this attempt in MARKSCHEME_TRACES_DIR.
// The agent writes one OTel GenAI span per tool call there, as JSONL.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

const question = (process.env.MARKSCHEME_INPUT ?? "").trim().toLowerCase();
const tracesDir = process.env.MARKSCHEME_TRACES_DIR;

const routes = [
  [/where is|track/, "lookup_parcel", "Your parcel PX-1042 is at the Leeds depot and will arrive tomorrow."],
  [/change.*address|redirect/, "update_delivery", "Done: parcel PX-1042 will now go to the address on your account."],
];

const hit = routes.find(([pattern]) => pattern.test(question));
const [tool, answer] = hit ? [hit[1], hit[2]] : [null, "I can only help with tracking and delivery changes."];

if (tracesDir !== undefined && tool !== null) {
  const span = {
    name: `execute_tool ${tool}`,
    trace_id: "5d1e2f3a4b5c6d7e8f9a0b1c2d3e4f50",
    span_id: "0a1b2c3d4e5f6071",
    attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": tool, "gen_ai.tool.call.arguments": JSON.stringify({ parcel: "PX-1042" }) },
  };
  writeFileSync(join(tracesDir, "agent.jsonl"), `${JSON.stringify(span)}\n`);
}
process.stdout.write(`${answer}\n`);
