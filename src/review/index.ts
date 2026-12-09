// Error analysis loop: review (label items), taxonomy (group failure notes), export-cases (regression cases).

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { UsageError } from "../errors.ts";
import type { CliIo, Judge, LabelRecord } from "../types.ts";
import { DEFAULT_EXPORT_FILE, exportableFailures, renderRegressionSuite } from "./export.ts";
import { loadItems } from "./items.ts";
import { readLabels, writeLabels } from "./labels.ts";
import { assertNotWildcardHost, isLoopbackHost, startReviewServer } from "./server.ts";
import { createJudge } from "../judge/index.ts";
import { axialCode, type AxialCoding, axialGroups, DEFAULT_MAX_MODES, MAX_MODES_LIMIT, renderAxial } from "./axial.ts";
import { buildTaxonomy, DEFAULT_MIN_COUNT, measureAgreement, MIN_AGREEMENT_ITEMS, renderAgreement, renderTaxonomy } from "./taxonomy.ts";

const DEFAULT_PORT = 4317;

const REVIEW_HELP = `Usage: markscheme review <results.json | traces file or directory | labels.jsonl> [options]

Starts a local page for labelling items pass or fail and writing notes.
  --labels <file>   where labels are saved (default: the labels.jsonl you pass, else ./labels.jsonl)
  --port <n>        port to listen on (default ${DEFAULT_PORT})
  --host <address>  address to bind and to browse to (default 127.0.0.1; localhost also works on loopback).
                    Not 0.0.0.0 or ::. Requests must use this exact address and port in their Host header.
                    A non-loopback address also needs --allow-remote, e.g. --host 192.168.1.20 --allow-remote.
  --allow-remote    allow a non-loopback --host. Anyone who can reach it can read your outputs.
  --no-open         do not open a browser
Press Ctrl+C to stop.
`;

const TAXONOMY_HELP = `Usage: markscheme taxonomy --labels <labels.jsonl> [--min-count 2] [--judge <spec>] [--max-modes ${DEFAULT_MAX_MODES}] [--json] [--write]

Groups the notes of failed items into failure modes by keyword. This is a keyword grouping to speed up
axial coding. It is not a substitute for reading the traces.
  --min-count <n>   smallest group to form (default ${DEFAULT_MIN_COUNT})
  --judge <spec>    also ask a judge for suggested failure modes (axial codes), printed next to the keyword groups.
                    Specs are the same as for run, e.g. anthropic:claude-haiku-5-5. "none", or a judge with no key, skips this step.
                    The notes are sent to that judge. The suggestion is for you to check, and --write ignores it.
  --max-modes <n>   most modes the judge may suggest (default ${DEFAULT_MAX_MODES}, needs --judge)
  --write           save the keyword group names into each label's failureModes (later runs treat them as set by hand)
  --json            machine-readable output (when the judge ran: {"keywords": ..., "axial": ...})

When at least ${MIN_AGREEMENT_ITEMS} failed items have failureModes set by hand, taxonomy also reports how well the keyword groups
(formed with those modes ignored) and the judge's modes agree with yours: adjusted Rand index (ARI), pair
precision and pair recall. With --json this is the "agreement" object.
`;

const EXPORT_HELP = `Usage: markscheme export-cases --labels <labels.jsonl> [--out ${DEFAULT_EXPORT_FILE}] [--mode <failure mode>] [--force]

Writes labelled failures that have an input as regression cases, each with an llm-rubric check built from
your critique or notes. The result is a review file: it never writes into markscheme.yml.
`;

function isLoopbackOrAbsent(host: string | undefined): boolean {
  return host === undefined || isLoopbackHost(host);
}

const SUITE_FILE = /^markscheme\.ya?ml$/i;

/**
 * Why export-cases must not write to `path`, or undefined when it may. The name is compared without regard to
 * case. With --force the target must be a plain file, not a link, whose real name is not a suite file.
 */
export async function exportTargetProblem(path: string, force: boolean): Promise<string | undefined> {
  const suite = "export-cases never writes into a markscheme.yml. Choose another --out file and copy the cases across.";
  if (SUITE_FILE.test(basename(path))) return suite;
  // Without --force the file is opened with "wx", which refuses any existing path, links included.
  if (!force) return undefined;
  const info = await lstat(path).catch(() => null);
  if (info === null) return undefined;
  if (info.isSymbolicLink()) return `${path} is a symbolic link. export-cases will not overwrite a link, even with --force.`;
  if (!info.isFile()) return `${path} is not a regular file.`;
  const real = await realpath(path).catch(() => path);
  return SUITE_FILE.test(basename(real)) ? suite : undefined;
}

/** Writes a new file beside `path`, then renames it over `path`, so an existing link is replaced rather than followed. */
async function writeReplacing(path: string, text: string): Promise<void> {
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  await writeFile(tmp, text, { encoding: "utf8", flag: "wx", mode: 0o644 });
  try {
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

function openBrowser(url: string, platform: NodeJS.Platform): void {
  const [cmd, args]: [string, string[]] = platform === "darwin" ? ["open", [url]] : platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // No browser to open: the URL is printed, so the user can open it themselves.
  }
}

function parsePort(text: string): number {
  if (!/^\d+$/.test(text) || Number(text) > 65535) throw new UsageError(`--port must be a number from 0 to 65535, got "${text}"`);
  return Number(text);
}

export async function cmdReview(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      labels: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      "allow-remote": { type: "boolean" },
      "no-open": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    io.stdout(REVIEW_HELP);
    return 0;
  }
  if (values.host !== undefined) assertNotWildcardHost(values.host);
  const remote = !isLoopbackOrAbsent(values.host);
  if (remote && values["allow-remote"] !== true) {
    throw new UsageError(`${values.host} is not a loopback address. Add --allow-remote if you mean to let other machines reach the review page.`);
  }
  const [path, ...extra] = positionals;
  if (path === undefined || extra.length > 0) throw new UsageError("review needs exactly one path: a results.json, traces or labels.jsonl");
  const loaded = await loadItems(path, io.cwd);
  if (loaded.items.length === 0) throw new UsageError(`${path} has no items to review`);
  const labelsPath = values.labels !== undefined ? resolve(io.cwd, values.labels) : (loaded.ownLabelsPath ?? resolve(io.cwd, "labels.jsonl"));
  for (const warning of loaded.warnings) io.stderr(`markscheme: warning: ${warning}\n`);
  if (remote) {
    io.stderr(`markscheme: warning: ${values.host} is not a loopback address. Anyone who can reach it can read your outputs and write labels.\n`);
  }

  const server = await startReviewServer({
    items: loaded.items,
    labelsPath,
    port: values.port === undefined ? DEFAULT_PORT : parsePort(values.port),
    ...(values.host === undefined ? {} : { host: values.host }),
    ...(remote ? { allowRemote: true } : {}),
  });
  io.stdout(`Reviewing ${loaded.items.length} item${loaded.items.length === 1 ? "" : "s"} from ${basename(path)}. Labels are saved to ${labelsPath}.\n`);
  io.stdout(`Open ${server.url} (Ctrl+C to stop)\n`);
  if (!values["no-open"]) openBrowser(server.url, process.platform);

  await new Promise<void>((done) => {
    const stop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      void server.close().then(done);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  io.stdout("Review server stopped.\n");
  return 0;
}

function parseMinCount(text: string | undefined): number {
  if (text === undefined) return DEFAULT_MIN_COUNT;
  if (!/^\d+$/.test(text) || Number(text) < 1) throw new UsageError(`--min-count must be a whole number of at least 1, got "${text}"`);
  return Number(text);
}

function parseMaxModes(text: string | undefined, hasJudge: boolean): number {
  if (text === undefined) return DEFAULT_MAX_MODES;
  if (!hasJudge) throw new UsageError("--max-modes only applies with --judge <spec>");
  if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > MAX_MODES_LIMIT) {
    throw new UsageError(`--max-modes must be a whole number from 1 to ${MAX_MODES_LIMIT}, got "${text}"`);
  }
  return Number(text);
}

/** Runs the LLM step. A judge that is off, has no key or fails gives one line on stderr and undefined, never an error exit. */
async function suggestAxial(records: readonly LabelRecord[], spec: string, maxModes: number, io: CliIo): Promise<AxialCoding | undefined> {
  let judge: Judge;
  try {
    judge = createJudge(spec, io.env);
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  const outcome = await axialCode(records, judge, maxModes);
  if (outcome.status === "ok") return outcome.coding;
  io.stderr(`markscheme: skipped the LLM grouping: ${outcome.reason}\n`);
  return undefined;
}

export async function cmdTaxonomy(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { labels: { type: "string" }, "min-count": { type: "string" }, json: { type: "boolean" }, write: { type: "boolean" }, judge: { type: "string" }, "max-modes": { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    io.stdout(TAXONOMY_HELP);
    return 0;
  }
  if (values.labels === undefined) throw new UsageError("taxonomy needs --labels <labels.jsonl>");
  const minCount = parseMinCount(values["min-count"]);
  const maxModes = parseMaxModes(values["max-modes"], values.judge !== undefined);
  const labelsPath = resolve(io.cwd, values.labels);
  const records = await readLabels(labelsPath, true);
  const { taxonomy, autoAssignments } = buildTaxonomy(records, minCount);

  const axial = values.judge === undefined ? undefined : await suggestAxial(records, values.judge, maxModes, io);
  const agreement = measureAgreement(records, minCount, axial === undefined ? undefined : axialGroups(axial));

  if (values.json) {
    const body = axial === undefined ? { ...taxonomy } : { keywords: taxonomy, axial };
    io.stdout(`${JSON.stringify(agreement === undefined ? body : { ...body, agreement }, null, 2)}\n`);
  } else {
    if (taxonomy.failures === 0) io.stdout("No failed items in the labels file, so there is nothing to group.\n");
    else io.stdout(renderTaxonomy(taxonomy));
    if (axial) io.stdout(`\n${renderAxial(axial)}`);
    if (agreement) io.stdout(`\n${renderAgreement(agreement)}`);
  }

  if (values.write) {
    const updated = records.map((r) => {
      const mode = autoAssignments.get(r.id);
      return mode === undefined ? r : { ...r, failureModes: [mode] };
    });
    await writeLabels(labelsPath, updated);
    io.stderr(`markscheme: wrote failure modes for ${autoAssignments.size} item${autoAssignments.size === 1 ? "" : "s"} to ${labelsPath}\n`);
  }
  return 0;
}

export async function cmdExportCases(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { labels: { type: "string" }, out: { type: "string" }, mode: { type: "string" }, force: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    io.stdout(EXPORT_HELP);
    return 0;
  }
  if (values.labels === undefined) throw new UsageError("export-cases needs --labels <labels.jsonl>");
  const outPath = resolve(io.cwd, values.out ?? DEFAULT_EXPORT_FILE);
  const force = values.force === true;
  const early = await exportTargetProblem(outPath, force);
  if (early !== undefined) throw new UsageError(early);
  const records = await readLabels(resolve(io.cwd, values.labels), true);
  const { usable, skippedNoInput } = exportableFailures(records, values.mode);
  if (skippedNoInput > 0) io.stderr(`markscheme: skipped ${skippedNoInput} failure${skippedNoInput === 1 ? "" : "s"} with no recorded input\n`);
  if (usable.length === 0) {
    io.stderr(`markscheme: no failed items with an input${values.mode ? ` in failure mode "${values.mode}"` : ""}, so nothing was written\n`);
    return 1;
  }
  const text = renderRegressionSuite(usable);
  try {
    if (force) await writeReplacing(outPath, text);
    else await writeFile(outPath, text, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new UsageError(`${outPath} already exists. Use --force to overwrite it, or choose another --out.`);
    throw err;
  }
  io.stdout(`Wrote ${usable.length} regression case${usable.length === 1 ? "" : "s"} to ${outPath}\n`);
  return 0;
}
