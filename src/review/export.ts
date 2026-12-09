// Turns labelled failures into regression cases in markscheme.yml format.

import { stringify } from "yaml";
import type { LabelRecord } from "../types.ts";

export const DEFAULT_EXPORT_FILE = "regression-cases.yml";
const MAX_SLUG_CHARS = 60;
const OUTPUT_EXCERPT_CHARS = 200;

export function slugify(id: string): string {
  const slug = id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_CHARS)
    .replace(/-+$/, "");
  return slug === "" ? "item" : slug;
}

/** Labels that can become a case: failures with a non-empty input, optionally in one failure mode. */
export function exportableFailures(records: readonly LabelRecord[], mode?: string): { usable: LabelRecord[]; skippedNoInput: number } {
  const failures = records.filter((r) => r.label === "fail" && (mode === undefined || r.failureModes?.includes(mode) === true));
  const usable = failures.filter((r) => typeof r.input === "string" && r.input.trim() !== "");
  return { usable, skippedNoInput: failures.length - usable.length };
}

function failureDescription(record: LabelRecord): string {
  const reason = [record.critique, record.notes].find((t) => typeof t === "string" && t.trim() !== "");
  if (reason !== undefined) return reason.trim();
  const flat = record.output.replace(/\s+/g, " ").trim();
  const shown = flat.length > OUTPUT_EXCERPT_CHARS ? `${flat.slice(0, OUTPUT_EXCERPT_CHARS - 3)}...` : flat;
  return `a reviewer marked this answer as a fail without saying why. The failing answer was: ${shown}`;
}

export function rubricFor(record: LabelRecord): string {
  return `The answer must not repeat this failure: ${failureDescription(record)}`;
}

/** Full suite YAML. Case text is untrusted, so it goes through the YAML serialiser and never into comments. */
export function renderRegressionSuite(records: readonly LabelRecord[], name = "regression-cases"): string {
  const used = new Set<string>();
  const cases = records.map((record) => {
    const base = `regression-${slugify(record.id)}`;
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    return { id, input: record.input, assert: [{ type: "llm-rubric", value: rubricFor(record) }] };
  });
  const header = [
    "# Regression cases exported by markscheme export-cases from labelled failures.",
    "# Review this file, then copy the cases you want into your markscheme.yml.",
    "# The llm-rubric checks need a judge. Where you can, add deterministic checks too",
    "# (contains, not-contains, regex, max-length): they are cheaper and do not drift.",
    "# Calibrate the judge against your labels before you rely on its verdicts.",
    "",
  ].join("\n");
  const settings = stringify({ version: 2, name, threshold: 0.8 }, { lineWidth: 0 });
  const run = "# Set the command that runs your agent, then remove the comment marks:\n# run:\n#   command: node agent.mjs\n\n";
  return `${header}${settings}${run}${stringify({ cases }, { lineWidth: 0 })}`;
}
