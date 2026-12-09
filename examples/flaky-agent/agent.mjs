/* global process, console */
// A fake, deliberately flaky assistant for the fictional Tickly to-do app. It shows why an average score can hide
// cases that do not pass every time. Flakiness is reproducible: the draw is a hash of MARKSCHEME_CASE_ID and
// MARKSCHEME_ATTEMPT, so a rerun gives identical results. No network, no real randomness.
// When MARKSCHEME_TRACES_DIR is set, one OTel GenAI JSONL line per attempt is written there (made-up ids, times and tokens).
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const caseId = process.env.MARKSCHEME_CASE_ID ?? "unknown";
const attempt = Number(process.env.MARKSCHEME_ATTEMPT ?? "1");
const question = (process.env.MARKSCHEME_INPUT ?? "").trim();

function hashHex(text) {
  return createHash("sha256").update(text).digest("hex");
}

/** Deterministic number in [0, 1) for this case and attempt. */
const draw = parseInt(hashHex(`${caseId}#${attempt}`).slice(0, 8), 16) / 0x100000000;

// Share of attempts that go wrong, per case.
const failureRate = { "add-task": 0, "recurring": 0.2, "colour-theme": 0.5, "export": 0.3, "delete-task": 0.1 };
const goes = draw < (failureRate[caseId] ?? 0);

const right = {
  "add-task": 'Press N or click "New task", type a title, then press Enter.',
  "recurring": "Open a task, choose Repeat and pick daily, weekly or monthly.",
  "colour-theme": "Go to Settings, then Appearance, and choose a colour theme.",
  "delete-task": "Select the task and press Delete. It stays in the Bin for 30 days.",
};
const wrong = {
  "add-task": "I am not sure.",
  "recurring": "Tasks cannot repeat yet.",
  "colour-theme": "Themes are not available.",
  "delete-task": "Tasks cannot be deleted.",
};

function answer() {
  if (caseId === "export") {
    const body = { format: "csv", fields: ["title", "due", "done"], where: "Settings > Data > Export" };
    // The failing attempts break the JSON format by wrapping it in prose.
    return goes ? `Sure! Here is your export: ${JSON.stringify(body)} Hope that helps.` : JSON.stringify(body);
  }
  return (goes ? wrong : right)[caseId] ?? `I do not know how to answer: ${question}`;
}

function writeTrace(text) {
  const dir = process.env.MARKSCHEME_TRACES_DIR;
  if (!dir) return;
  const seed = hashHex(`trace:${caseId}#${attempt}`);
  // Nanosecond timestamps exceed 2^53, so they are BigInt and spliced into the JSON as integers.
  const start = 1_800_000_000_000_000_000n + BigInt(parseInt(seed.slice(0, 4), 16) % 1000) * 1_000_000n;
  const end = start + BigInt(400 + (parseInt(seed.slice(4, 8), 16) % 600)) * 1_000_000n;
  const span = {
    name: "chat claude-haiku-5-5",
    trace_id: seed.slice(0, 32),
    span_id: seed.slice(32, 48),
    parent_span_id: null,
    start_time_unix_nano: "@START@",
    end_time_unix_nano: "@END@",
    attributes: {
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": "anthropic",
      "gen_ai.request.model": "claude-haiku-5-5",
      "gen_ai.usage.input_tokens": 300 + (parseInt(seed.slice(8, 12), 16) % 200),
      "gen_ai.usage.output_tokens": Math.ceil(text.length / 4) + 10,
    },
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "trace.jsonl"), `${JSON.stringify(span).replace('"@START@"', String(start)).replace('"@END@"', String(end))}\n`);
}

const text = answer();
writeTrace(text);
console.log(text);
