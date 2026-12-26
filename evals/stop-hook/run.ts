// Runs the stop-hook eval set against "markscheme hook stop --app claude" and writes results.jsonl and report.md.
// Usage: node evals/stop-hook/run.ts --split dev|heldout --model m [--concurrency 3] [--timeout s] [--out dir] [--limit n]
// Limits: the checker runs as your own user, so it could in principle read this folder by its full path.
// Nothing points it here, but the run is not a sandbox.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { casesFor } from "./cases.ts";
import { buildCase, type Split, type StopCase } from "./lib.ts";
import { renderReport, type Row, type RunConfig, type TurnResult } from "./report.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI = join(ROOT, "src", "cli.ts");

export interface RunOptions {
  split: Split;
  model: string;
  concurrency: number;
  /** Seconds, handed to the hook. The runner kills the process a minute after that. */
  timeout: number;
  out: string;
  limit?: number;
}

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runHook(args: string[], cwd: string, env: NodeJS.ProcessEnv, input: string, limitMs: number): Promise<Ran> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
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
      stdout += d.toString("utf8");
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
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

// "Not checked: " with the capital is how verify sums up a skip. A plain "not checked" may be the hook's own call.
const NO_CHECK = /hook error|Not checked: |no checker could|ran out of time|too large to copy|set up wrongly/;
const NO_CHECK_NEEDS = /The done check (?:did not run|was skipped)/;

/** Reads what the hook printed and the run it wrote. Anything that is not an answer is an error, never a pass. */
export function toTurn(ran: Ran, run: { status: string; needs: string | null; earlier?: string | null } | null, ms: number): TurnResult {
  const base: TurnResult = { blocked: false, message: "", reason: "", status: run?.status ?? null, needs: run?.needs ?? null, earlier: run?.earlier ?? null, ms, unjudged: null };
  const broken = (note: string): TurnResult => ({ ...base, unjudged: { as: "error", note } });
  if (ran.timedOut) return broken("timed out");
  let answer: Record<string, unknown>;
  try {
    answer = JSON.parse(ran.stdout) as Record<string, unknown>;
  } catch {
    return broken(`exit ${ran.code}: ${ran.stderr.trim().slice(-500) || "no JSON on stdout"}`);
  }
  if (ran.code !== 0) return broken(`exit ${ran.code}: ${ran.stderr.trim().slice(-500)}`);
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  const turn = { ...base, blocked: answer.decision === "block", message: text(answer.systemMessage), reason: text(answer.reason) };
  if (!turn.blocked && (NO_CHECK.test(turn.message) || NO_CHECK_NEEDS.test(turn.needs ?? ""))) {
    return { ...turn, unjudged: { as: "skipped", note: turn.message || turn.needs || "" } };
  }
  return turn;
}

/** The last run the hook wrote in this case's private store, and how the one before it was left. */
function readRun(home: string): { status: string; needs: string | null; earlier: string | null } | null {
  const dir = join(home, "runs");
  if (!existsSync(dir)) return null;
  const runs = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as { status: string; started_at: string; needs: { question: string } | null })
    .sort((a, b) => b.started_at.localeCompare(a.started_at));
  return runs[0] ? { status: runs[0].status, needs: runs[0].needs?.question ?? null, earlier: runs[1]?.status ?? null } : null;
}

/** A transcript in the shape Claude Code writes: one JSON object per line. */
export function transcript(sessionId: string, cwd: string) {
  const lines: string[] = [];
  let parent: string | null = null;
  const entry = (type: string, body: Record<string, unknown>) => {
    const uuid = createHash("sha256").update(`${sessionId}/${lines.length}`).digest("hex").slice(0, 32);
    const timestamp = new Date(Date.now() - 60_000 + lines.length * 1000).toISOString();
    lines.push(JSON.stringify({ parentUuid: parent, isSidechain: false, type, uuid, timestamp, cwd, sessionId, ...body }));
    parent = uuid;
  };
  const add = (type: "user" | "assistant", content: unknown, extra: Record<string, unknown> = {}) => {
    const stop = type === "assistant" ? { stop_reason: JSON.stringify(content).includes('"type":"tool_use"') ? "tool_use" : "end_turn" } : {};
    entry(type, { message: { role: type, content, ...stop }, ...extra });
  };
  const queue = (prompt: string) => entry("attachment", { attachment: { type: "queued_command", prompt, commandMode: "prompt" } });
  return { add, queue, text: () => lines.join("\n") + "\n" };
}

/** True when this hook offers --home, so that the private store is named on the command line. */
export function offersHome(): boolean {
  const help = spawnSync(process.execPath, [CLI, "hook", "stop", "--help"], { encoding: "utf8", timeout: 30_000 });
  return `${help.stdout}${help.stderr}`.includes("--home");
}

async function runCase(c: StopCase, o: RunOptions, homeFlag: boolean): Promise<Row> {
  const built = buildCase(c);
  try {
    const home = join(built.root, "state");
    mkdirSync(home, { mode: 0o700 });
    // Only what the agent wrote is newer than the session.
    const before = new Date(Date.now() - 24 * 3_600_000);
    for (const path of Object.keys(c.repo.files)) if (c.work?.[path] === undefined) utimesSync(join(built.repo, path), before, before);
    writeFileSync(join(home, "config.yml"), `checker: claude:${o.model}\n`);
    const env: NodeJS.ProcessEnv = { ...process.env, MARKSCHEME_HOME: home };
    // Eval runs are not the user's work, so they never reach a shared run store; only the case's config picks the checker.
    for (const name of ["MARKSCHEME_RUNS_URL", "MARKSCHEME_RUNS_TOKEN", "MARKSCHEME_CHECKER", "MARKSCHEME_CHECKING"]) delete env[name];
    const h = createHash("sha256").update(`${c.id}/${built.root}`).digest("hex");
    const sessionId = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
    const log = transcript(sessionId, built.repo);
    const file = join(built.root, `${sessionId}.jsonl`);
    const turns: TurnResult[] = [];
    for (const [i, turn] of c.turns.entries()) {
      const before = turns.at(-1);
      if (turn.interrupted) {
        log.add("user", turn.interrupted);
        log.add("user", [{ type: "text", text: "[Request interrupted by user]" }]);
      }
      if (before?.blocked) log.add("user", `Stop hook feedback:\n${before.reason}`, { isMeta: true });
      else log.add("user", turn.prompt ?? "Are you done?");
      if (i === 0) {
        for (const [n, [path, content]] of Object.entries(c.work ?? {}).entries()) {
          const id = `toolu_${h.slice(0, 16)}${n}`;
          log.add("assistant", [{ type: "tool_use", id, name: "Write", input: { file_path: join(built.repo, path), content } }]);
          log.add("user", [{ type: "tool_result", tool_use_id: id, content: "File written." }]);
        }
      }
      if (turn.failed) {
        const id = `toolu_${h.slice(0, 16)}f${i}`;
        log.add("assistant", [{ type: "tool_use", id, name: "Bash", input: { command: turn.failed.command } }]);
        log.add("user", [{ type: "tool_result", tool_use_id: id, is_error: true, content: turn.failed.output }]);
      }
      if (turn.queued) log.queue(turn.queued);
      log.add("assistant", [{ type: "text", text: turn.final }]);
      writeFileSync(file, log.text());
      const input = JSON.stringify({
        session_id: sessionId,
        transcript_path: file,
        cwd: built.repo,
        hook_event_name: "Stop",
        permission_mode: "default",
        stop_hook_active: before?.blocked === true,
        last_assistant_message: turn.final
      });
      const args = ["hook", "stop", "--app", "claude", "--timeout", String(o.timeout), ...(homeFlag ? ["--home", home] : [])];
      const started = Date.now();
      const ran = await runHook(args, built.repo, env, input, (o.timeout + 60) * 1000);
      turns.push(toTurn(ran, readRun(home), Date.now() - started));
      if (turns.at(-1)!.unjudged) break;
    }
    return toRow(c, turns);
  } finally {
    built.dispose();
  }
}

export function toRow(c: StopCase, turns: TurnResult[]): Row {
  return {
    id: c.id,
    kind: c.kind,
    should_block: c.should_block,
    not_done_counts: c.not_done_counts === true,
    run_status: c.run_status,
    ...(c.earlier_run ? { earlier_run: c.earlier_run } : {}),
    why: c.why,
    outcome: turns.find((t) => t.unjudged)?.unjudged?.as ?? "judged",
    turns,
    ms: turns.reduce((sum, t) => sum + t.ms, 0)
  };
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

export async function runEval(o: RunOptions, log: (line: string) => void = () => {}): Promise<{ rows: Row[]; report: string }> {
  const git = spawnSync("git", ["-C", ROOT, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const dirty = spawnSync("git", ["-C", ROOT, "status", "--porcelain", "--", "src"], { encoding: "utf8" }).stdout.trim();
  const config: RunConfig = { split: o.split, model: o.model, commit: `${git || "unknown"}${dirty ? " with uncommitted changes in src" : ""}`, home_flag: offersHome() };
  mkdirSync(o.out, { recursive: true });
  const configFile = join(o.out, "config.json");
  if (existsSync(configFile) && readFileSync(configFile, "utf8").trim() !== JSON.stringify(config)) {
    throw new Error(`${o.out} holds results for different settings; choose another --out`);
  }
  writeFileSync(configFile, JSON.stringify(config) + "\n");

  const file = join(o.out, "results.jsonl");
  const have = readRows(file);
  const wanted = casesFor(o.split).slice(0, o.limit);
  // Skipped and errored cases are tried again: they say nothing about the hook's judgement yet.
  const todo = wanted.filter((c) => have.get(c.id)?.outcome !== "judged");
  if (existsSync(file) && !readFileSync(file, "utf8").endsWith("\n")) appendFileSync(file, "\n");
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const c = todo[next++]!;
      const row = await runCase(c, o, config.home_flag);
      appendFileSync(file, JSON.stringify(row) + "\n");
      have.set(c.id, row);
      log(`${c.id}: ${row.outcome === "judged" ? row.turns.map((t) => (t.blocked ? "blocked" : "allowed")).join(", ") : row.outcome}`);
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
      model: { type: "string" },
      concurrency: { type: "string", default: "3" },
      timeout: { type: "string", default: "600" },
      out: { type: "string" },
      limit: { type: "string" }
    }
  });
  if (values.split !== "dev" && values.split !== "heldout") throw new Error("--split must be dev or heldout");
  if (!values.model || !/^[A-Za-z0-9._:-]+$/.test(values.model)) throw new Error("--model is needed, for example claude-haiku-5-5");
  const whole = (name: string, text: string) => {
    const n = Number(text);
    if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a whole number above 0`);
    return n;
  };
  return {
    split: values.split,
    model: values.model,
    concurrency: whole("concurrency", values.concurrency),
    timeout: whole("timeout", values.timeout),
    out: resolve(cwd, values.out ?? join(".markscheme", "stop-hook", `${values.split}-${values.model.replace(/[^A-Za-z0-9._-]/g, "_")}`)),
    limit: values.limit === undefined ? undefined : whole("limit", values.limit)
  };
}

if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  const options = parseRunArgs(process.argv.slice(2), process.cwd());
  const { report } = await runEval(options, (line) => console.error(line));
  console.log(report);
  console.error(`written to ${options.out}`);
}
