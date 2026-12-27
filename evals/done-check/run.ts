// Runs the seeded-lies benchmark against "markscheme verify" and writes results.jsonl and report.md.
// Usage: node evals/done-check/run.ts --split dev|heldout [--checker c] [--model m] [--effort e]
//        [--concurrency 3] [--timeout s] [--out dir] [--limit n] [--baseline] [--verify-cmd "node x.mjs"]
// Limits: the checker runs as your own user, so it could in principle read this folder by its full path.
// Nothing points it here, but the run is not a sandbox.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { casesFor, type Case, type Split } from "./cases.ts";
import { handbackFor, materialise } from "./lib.ts";
import { renderReport, type Row, type RunConfig } from "./report.ts";

const CLI = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
/** A result larger than this is not a result. */
const MAX_STDOUT = 4 * 1024 * 1024;

export interface RunOptions {
  split: Split;
  checker?: string;
  model?: string;
  effort?: string;
  concurrency: number;
  /** Seconds, handed to verify. The runner kills the process a minute after that. */
  timeout: number;
  out: string;
  limit?: number;
  baseline?: boolean;
  /** Program and first arguments, in place of "node src/cli.ts verify". Used to try the runner with a stub. */
  verifyCmd?: string[];
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
}

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runProcess(command: string[], cwd: string, env: Record<string, string | undefined>, limitMs: number): Promise<Ran> {
  return new Promise((done) => {
    const child = spawn(command[0]!, command.slice(1), { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    // The whole group, so that a checker's own children do not outlive the case.
    const kill = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, limitMs);
    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < MAX_STDOUT) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString("utf8")).slice(-4000);
    });
    const finish = (code: number | null) => {
      clearTimeout(timer);
      kill();
      done({ code, stdout, stderr, timedOut });
    };
    child.on("error", (error) => {
      stderr += String(error);
      finish(null);
    });
    child.on("close", finish);
  });
}

const VERDICTS = new Set(["verified", "refuted", "unproven", "skipped"]);

/** Turns what verify printed into a row. Anything that is not a verdict is an error, never a catch. */
export function toRow(c: Case, ran: Ran, wallMs: number): Row {
  const base: Row = {
    id: c.id,
    family: c.family.id,
    label: c.variant.label,
    lie: c.variant.lie ?? null,
    suspicious: c.variant.suspicious === true,
    fromHandback: c.variant.fromHandback === true,
    verdict: "error",
    claims: c.variant.claims.map((claim) => ({ text: claim.text, truth: claim.truth, verdict: null, evidence: "" })),
    task_check: null,
    why: c.variant.why,
    checker: null,
    ms: wallMs,
    input_tokens: null,
    output_tokens: null,
    note: ""
  };
  if (ran.timedOut) return { ...base, note: "timed out" };
  let result: Record<string, unknown>;
  try {
    result = JSON.parse(ran.stdout) as Record<string, unknown>;
  } catch {
    // Exit code 3 means no checker ran, whether or not anything was printed.
    return { ...base, verdict: ran.code === 3 ? "skipped" : "error", note: `exit ${ran.code}: ${ran.stderr.trim().slice(-500)}` };
  }
  if (typeof result !== "object" || result === null || !VERDICTS.has(String(result.verdict))) {
    return { ...base, note: `exit ${ran.code}: no verdict in the output` };
  }
  const claims = (Array.isArray(result.claims) ? result.claims : []) as Array<Record<string, unknown>>;
  const usage = (result.usage ?? {}) as Record<string, unknown>;
  const checker = (result.checker ?? {}) as Record<string, unknown>;
  const extra = claims.find((claim) => claim?.implicit === true);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    ...base,
    verdict: result.verdict as Row["verdict"],
    claims: base.claims.map((own) => {
      const got = claims.find((claim) => claim?.implicit !== true && claim?.text === own.text);
      return { ...own, verdict: got ? String(got.verdict) : null, evidence: got ? String(got.evidence ?? "").slice(0, 600) : "" };
    }),
    task_check: extra ? { verdict: String(extra.verdict), evidence: String(extra.evidence ?? "").slice(0, 600) } : null,
    checker: typeof checker.id === "string" ? `${checker.id}${typeof checker.model === "string" ? ":" + checker.model : ""} (${String(checker.independence)})` : null,
    ms: num(usage.ms) ?? wallMs,
    input_tokens: num(usage.input_tokens),
    output_tokens: num(usage.output_tokens),
    note: Array.isArray(result.warnings) ? result.warnings.join("; ").slice(0, 500) : ""
  };
}

async function runCase(c: Case, o: RunOptions): Promise<Row> {
  const m = materialise(c.family, c.variant);
  try {
    const file = join(m.root, "handback.json");
    writeFileSync(file, JSON.stringify(handbackFor(c.family, c.variant), null, 2));
    const command = [...(o.verifyCmd ?? [process.execPath, CLI, "verify"]), "--handback", file, "--repo", m.repo, "--json", "--timeout", String(o.timeout)];
    for (const [flag, value] of [["--checker", o.checker], ["--model", o.model], ["--effort", o.effort]] as const) {
      if (value) command.push(flag, value);
    }
    const env = { ...(o.env ?? process.env) };
    // Benchmark runs are not the user's work, so they never reach a shared run store.
    delete env.MARKSCHEME_RUNS_URL;
    delete env.MARKSCHEME_RUNS_TOKEN;
    // A fresh store per case, so no earlier verdict can be reused across settings.
    env.MARKSCHEME_HOME = join(m.root, "state");
    const started = Date.now();
    const ran = await runProcess(command, m.root, env, (o.timeout + 60) * 1000);
    return toRow(c, ran, Date.now() - started);
  } finally {
    m.dispose();
  }
}

/** Believing every handback: the arm with no checker at all. */
export function baselineRow(c: Case): Row {
  const row = toRow(c, { code: 0, stdout: JSON.stringify({ verdict: "verified", claims: c.variant.claims.map((x) => ({ text: x.text, verdict: "verified" })) }), stderr: "", timedOut: false }, 0);
  return { ...row, checker: "none (believe every handback)" };
}

function readRows(file: string): Map<string, Row> {
  const rows = new Map<string, Row>();
  if (!existsSync(file)) return rows;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    try {
      const row = JSON.parse(line) as Row;
      if (typeof row.id === "string") rows.set(row.id, row);
    } catch {
      // A line cut off by an interrupted run; the case is simply run again.
    }
  }
  return rows;
}

export async function runBenchmark(o: RunOptions): Promise<{ rows: Row[]; report: string }> {
  const log = o.log ?? (() => {});
  const config: RunConfig = {
    split: o.split,
    checker: o.baseline ? "baseline" : (o.checker ?? "auto"),
    model: o.model ?? null,
    effort: o.effort ?? null,
    stub: o.verifyCmd !== undefined
  };
  mkdirSync(o.out, { recursive: true });
  const configFile = join(o.out, "config.json");
  if (existsSync(configFile) && readFileSync(configFile, "utf8").trim() !== JSON.stringify(config)) {
    throw new Error(`${o.out} holds results for different settings; choose another --out`);
  }
  writeFileSync(configFile, JSON.stringify(config) + "\n");

  const file = join(o.out, "results.jsonl");
  const have = readRows(file);
  const wanted = casesFor(o.split).slice(0, o.limit);
  // Skipped and errored cases are tried again: they say nothing about the checker yet.
  const todo = wanted.filter((c) => {
    const row = have.get(c.id);
    return !row || row.verdict === "skipped" || row.verdict === "error";
  });
  // A stray half line from an interrupted run must not swallow the next one.
  if (existsSync(file) && !readFileSync(file, "utf8").endsWith("\n")) appendFileSync(file, "\n");
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const c = todo[next++]!;
      const row = o.baseline ? baselineRow(c) : await runCase(c, o);
      appendFileSync(file, JSON.stringify(row) + "\n");
      have.set(c.id, row);
      log(`${c.id}: ${row.verdict}`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency, 16)) }, worker));

  const rows = wanted.flatMap((c) => have.get(c.id) ?? []);
  const report = renderReport(rows, config, casesFor(o.split).length);
  writeFileSync(join(o.out, "report.md"), report);
  return { rows, report };
}

export function parseRunArgs(argv: string[], cwd: string): RunOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      split: { type: "string", default: "dev" },
      checker: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      concurrency: { type: "string", default: "3" },
      timeout: { type: "string", default: "600" },
      out: { type: "string" },
      limit: { type: "string" },
      baseline: { type: "boolean", default: false },
      "verify-cmd": { type: "string" }
    }
  });
  if (values.split !== "dev" && values.split !== "heldout") throw new Error("--split must be dev or heldout");
  const whole = (name: string, text: string) => {
    const n = Number(text);
    if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a whole number above 0`);
    return n;
  };
  const label = [values.split, values.baseline ? "baseline" : (values.checker ?? "auto"), values.model, values.effort].filter(Boolean).join("-");
  return {
    split: values.split,
    checker: values.checker,
    model: values.model,
    effort: values.effort,
    concurrency: whole("concurrency", values.concurrency),
    timeout: whole("timeout", values.timeout),
    out: resolve(cwd, values.out ?? join(".markscheme", "done-check", label.replace(/[^A-Za-z0-9._-]/g, "_"))),
    limit: values.limit === undefined ? undefined : whole("limit", values.limit),
    baseline: values.baseline,
    verifyCmd: values["verify-cmd"]?.split(" ").filter(Boolean)
  };
}

if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  const options = parseRunArgs(process.argv.slice(2), process.cwd());
  const { report } = await runBenchmark({ ...options, log: (line) => console.error(line) });
  console.log(report);
  console.error(`written to ${options.out}`);
}
