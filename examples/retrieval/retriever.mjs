// A tiny deterministic retriever for a fictional bedtime-routine app called Snoozly.
// Reads the query from MARKSCHEME_INPUT, scores each help-doc line by keyword overlap,
// and prints the top 5 as {"results":[{"id":"...","score":n}]}. No dependencies.
const DOCS = [
  { id: "docs/snoozly.md#L3", text: "Set a bedtime: open Routine, choose Bedtime and pick the time you want to be asleep." },
  { id: "docs/snoozly.md#L7", text: "Wind-down reminders: Snoozly sends a gentle reminder 30 minutes before your bedtime." },
  { id: "docs/snoozly.md#L12", text: "Sleep sounds: choose rain, ocean or fan sounds and set a timer so they fade out." },
  { id: "docs/snoozly.md#L18", text: "Smart alarm: wake in a light sleep phase up to 20 minutes before your alarm time." },
  { id: "docs/snoozly.md#L24", text: "Sleep streaks: a streak grows each night you start your routine before bedtime." },
  { id: "docs/snoozly.md#L29", text: "Share your routine: send a read-only link to a partner so they can see your bedtime." },
  { id: "docs/snoozly.md#L35", text: "Dark mode: the app dims after sunset, or turn it on in Settings under Display." },
  { id: "docs/snoozly.md#L41", text: "Delete your account: open Settings, choose Account, then Delete and confirm by email." },
];

import process from "node:process";

const STOP = new Set(["a", "an", "the", "to", "of", "my", "i", "do", "how", "can", "is", "in", "on", "and", "you", "your", "it", "for"]);
const words = (s) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w));

const query = new Set(words(process.env.MARKSCHEME_INPUT ?? ""));
const results = DOCS.map((d) => ({ id: d.id, score: words(d.text).filter((w) => query.has(w)).length }))
  .filter((r) => r.score > 0)
  .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
  .slice(0, 5);

process.stdout.write(JSON.stringify({ results }) + "\n");
