// Everything that goes into run state passes through here first. Claims, evidence and errors come from agents, so
// they are redacted and capped before they are written to disk or sent to a server.

import { redactDeep, redactTyped, secretValues } from "../secrets.ts";
import type { NewRun, RunUpdate } from "./types.ts";

export const MAX_TITLE = 300;
export const MAX_TEXT = 4000;
const MAX_DATA = 16_000;
const MAX_ITEMS = 50;

export function cap(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 15)}... [cut short]`;
}

/** Strings capped, lists and objects bounded, depth bounded. */
function bounded(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return cap(value, MAX_TEXT);
  if (value === null || typeof value !== "object") return value;
  if (depth >= 4) return "[too deep]";
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((v) => bounded(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, MAX_ITEMS)
      .map(([k, v]) => [k, bounded(v, depth + 1)]),
  );
}

export interface Cleaner {
  text(value: string, max?: number): string;
  run(run: NewRun): NewRun;
  update(update: RunUpdate): RunUpdate;
}

export function cleaner(env: Record<string, string | undefined>): Cleaner {
  const secrets = secretValues(env);
  // Redact before cutting, so that a secret split by the cut cannot slip through half hidden.
  const clean = <T>(value: T): T => bounded(redactDeep(value, secrets)) as T;
  const text = (value: string, max = MAX_TEXT) => cap(redactDeep(value, secrets), max);
  // A title is often what a person typed.
  const title = (value: string) => cap(redactTyped(value, secrets), MAX_TITLE);
  return {
    text,
    // Ids are kept as they are: they name a run that exists, and a redacted one would name nothing.
    run: (run) => ({ ...clean(run), ...(run.id === undefined ? {} : { id: run.id }), title: title(run.title), agent: text(run.agent, MAX_TITLE) }),
    update: (update) => {
      const out: RunUpdate = { ...clean(update), id: update.id, ...(update.title === undefined ? {} : { title: title(update.title) }) };
      // A data object with very many large fields is dropped whole: half of it would mislead.
      if (out.event && JSON.stringify(out.event.data ?? null).length > MAX_DATA) out.event = { ...out.event, data: { dropped: "too large" } };
      return out;
    },
  };
}
