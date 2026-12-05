import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Handback, Judge, Lesson, Outcome, WeeklyReport } from "../types.ts";
import { handbackSchema, outcomeSchema, validateRecords } from "./schema.ts";
import { buildWeeklyReport, lastCompleteIsoWeek } from "./report.ts";

export * from "./schema.ts";
export * from "./grade.ts";
export * from "./report.ts";
export * from "./lessons.ts";

/** Reads every .jsonl file in `dir`. Lines that do not parse or validate are returned as `invalid`, never dropped silently. */
function readAll<T>(dir: string, schema: Parameters<typeof validateRecords<T>>[1], label: string): { valid: T[]; invalid: string[] } {
  const valid: T[] = [];
  const invalid: string[] = [];
  if (!existsSync(dir)) return { valid, invalid };
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort()) {
    let text: string;
    try {
      text = readFileSync(join(dir, f), "utf8");
    } catch (e) {
      invalid.push(`${label}/${f}: ${(e as Error).message}`);
      continue;
    }
    text.split(/\r?\n/).forEach((raw, i) => {
      if (raw.trim() === "") return;
      const where = `${label}/${f} line ${i + 1}`;
      let record: unknown;
      try {
        record = JSON.parse(raw);
      } catch (e) {
        invalid.push(`${where}: ${(e as Error).message}`);
        return;
      }
      const checked = validateRecords<T>([record], schema);
      valid.push(...checked.valid);
      for (const e of checked.errors) invalid.push(`${where}: ${e.message}`);
    });
  }
  return { valid, invalid };
}

const MAX_INVALID_LISTED = 20;

function invalidSection(invalid: string[]): string {
  const lines = ["", "## Invalid records", "", `${invalid.length} line${invalid.length === 1 ? " was" : "s were"} skipped because ${invalid.length === 1 ? "it is not valid JSON or does not" : "they are not valid JSON or do not"} match the schema:`, ""];
  for (const i of invalid.slice(0, MAX_INVALID_LISTED)) lines.push(`- ${i.replace(/\s+/g, " ")}`);
  if (invalid.length > MAX_INVALID_LISTED) lines.push(`- and ${invalid.length - MAX_INVALID_LISTED} more`);
  return `${lines.join("\n")}\n`;
}

function frontmatter(now: Date): string {
  const date = now.toISOString().slice(0, 10);
  return `---\nname: agent-lessons\ndescription: "Lessons from evals of agent handbacks; read at the start of any agent task."\naliases: []\nsources: [markscheme]\nupdated: ${date}\n---\n`;
}

/** Append lesson lines to a memory file, skipping any whose text already exists. Returns the lines added. */
export function appendLessons(file: string, lessons: Lesson[], now: Date): string[] {
  const existing = existsSync(file) ? readFileSync(file, "utf8") : frontmatter(now);
  const added: string[] = [];
  let body = existing;
  for (const l of lessons) {
    if (body.includes(l.text)) continue;
    if (!body.endsWith("\n")) body += "\n";
    body += `${l.line}\n`;
    added.push(l.line);
  }
  if (added.length === 0 && existsSync(file)) return added;
  if (added.length > 0) body = body.replace(/^updated: .*$/m, `updated: ${now.toISOString().slice(0, 10)}`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  return added;
}

export async function runWeekly(opts: {
  dir: string;
  week?: string;
  now?: Date;
  judge?: Judge;
  writeLessons?: boolean;
}): Promise<WeeklyReport> {
  const now = opts.now ?? new Date();
  const week = opts.week ?? lastCompleteIsoWeek(now);
  const handbacks = readAll<Handback>(join(opts.dir, "evals", "handbacks"), handbackSchema, "evals/handbacks");
  const outcomes = readAll<Outcome>(join(opts.dir, "evals", "outcomes"), outcomeSchema, "evals/outcomes");
  const report = await buildWeeklyReport(handbacks.valid, outcomes.valid, { week, now, judge: opts.judge });
  const invalid = [...handbacks.invalid, ...outcomes.invalid];
  if (invalid.length > 0) report.markdown = `${report.markdown.replace(/\n*$/, "\n")}${invalidSection(invalid)}`;
  const reportFile = join(opts.dir, "evals", "reports", `${week}.md`);
  mkdirSync(dirname(reportFile), { recursive: true });
  writeFileSync(reportFile, report.markdown.endsWith("\n") ? report.markdown : `${report.markdown}\n`);
  if (opts.writeLessons && report.lessons.length > 0) {
    appendLessons(join(opts.dir, "topics", "agent-lessons.md"), report.lessons, now);
  }
  return report;
}
