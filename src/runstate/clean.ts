// Everything that goes into run state passes through here first. Claims, evidence and errors come from agents, so
// they are redacted and capped before they are written to disk or sent to a server. The sizes are those of
// commonplace's docs/runs.md, which refuses anything over them, control characters and empty text.

import { redactDeep, redactTyped, secretValues } from "../secrets.ts";
import type { NewRun, RunNeeds, RunUpdate } from "./types.ts";

export const MAX_TITLE = 200;
const MAX_AGENT = 100;
const MAX_QUESTION = 1000;
export const MAX_TEXT = 4000;
const MAX_DATA = 8000;
const MAX_ITEMS = 50;

/** Terminal colours, and half characters that a cut can leave. */
// eslint-disable-next-line no-control-regex
const COLOUR = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const HALF = /[\uD800-\uDFFF]/gu;
export const printable = (text: string): string => text.replace(COLOUR, "").replace(CONTROL, "").replace(HALF, "?");
const oneLine = (text: string): string => text.replace(/[\r\n\u2028\u2029]+/g, " ").trim();

export function cap(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 15)}... [cut short]`.replace(HALF, "?");
}

/** Strings capped, lists and objects bounded, depth bounded. */
function bounded(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return cap(printable(value), MAX_TEXT);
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
  const text = (value: string, max = MAX_TEXT) => cap(printable(redactDeep(value, secrets)), max);
  // A title is often what a person typed.
  const title = (value: string) => cap(oneLine(printable(redactTyped(value, secrets))), MAX_TITLE) || "Untitled";
  const needs = (value: RunNeeds): RunNeeds => ({ ...value, question: text(value.question, MAX_QUESTION), options: value.options.slice(0, 10).map((o) => oneLine(text(o, 200))).filter(Boolean) });
  /** The longest strings are cut until the whole fits: a check without its evidence is worth more than none. */
  const fitted = (data: unknown): unknown => {
    for (let max = MAX_TEXT; max >= 60; max = Math.floor(max / 2)) {
      const out = JSON.parse(JSON.stringify(data, (_, v: unknown) => (typeof v === "string" ? cap(v, max) : v))) as unknown;
      if (JSON.stringify(out).length <= MAX_DATA) return out;
    }
    return { dropped: "too large" };
  };
  return {
    text,
    // Ids are kept as they are: they name a run that exists, and a redacted one would name nothing.
    run: (run) => ({ ...clean(run), ...(run.id === undefined ? {} : { id: run.id }), title: title(run.title), agent: oneLine(text(run.agent, MAX_AGENT)) }),
    update: (update) => {
      const out: RunUpdate = { ...clean(update), id: update.id, ...(update.title === undefined ? {} : { title: title(update.title) }) };
      if (update.needs) out.needs = needs(update.needs);
      if (out.event?.data) out.event = { ...out.event, data: fitted(out.event.data) as Record<string, unknown> };
      return out;
    },
  };
}
