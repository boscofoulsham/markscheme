// The done check as MCP tools: verify_done and verify_result for hosts where markscheme can start a checker
// itself, verify_brief and verify_submit for hosts where only the app can start one.
// Limits: a check still running is forgotten when the server restarts; findings sent to verify_submit cannot
// be traced to who wrote them; and the proof commands run with this user's own rights, in a copy of the repo.

import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { parse, resolve } from "node:path";
import { askWhatLacks } from "../verify/clean-copy.ts";
import { projectEnvironment } from "../verify/environment.ts";
import type { AgentAdapter, Lab } from "../agents/types.ts";
import type { RunEvent } from "../runstate/types.ts";
import { redactResult } from "../verify/redact.ts";
import type { CheckerInfo, HandbackInput, VerifyResult } from "../verify/types.ts";
import type { McpTool, ToolContext, ToolOutput } from "./tools.ts";

/** Below the 60 seconds at which some apps give up on a tool call, with room for a slow pipe. */
export const DEFAULT_WAIT_MS = 45_000;
const MAX_RUNNING = 4;
const MAX_KEPT = 50;
const MAX_FIELD = 2_000;

/** The parts of the done check these tools call, passed in so that tests can fake them. */
export interface VerifyDeps {
  normaliseHandback: typeof import("../verify/handback.ts").normaliseHandback;
  runDoneCheck: typeof import("../verify/index.ts").runDoneCheck;
  repoFingerprint: typeof import("../verify/index.ts").repoFingerprint;
  buildBrief: typeof import("../verify/brief.ts").buildBrief;
  settleFindings: typeof import("../verify/settle.ts").settleFindings;
  openRunStore: typeof import("../runstate/index.ts").openRunStore;
  postVerdict: typeof import("../runstate/index.ts").postVerdict;
  finalStatus: typeof import("../runstate/index.ts").finalStatus;
  runsUrl: typeof import("../runstate/index.ts").runsUrl;
  labOf: typeof import("../agents/index.ts").labOf;
  detectHostLab: typeof import("../agents/index.ts").detectHostLab;
}

/** What the person who set up the server chose. A calling agent cannot set any of it through a tool. */
export interface VerifyToolOptions {
  checker?: string;
  model?: string;
  effort?: string;
  timeoutMs?: number;
  repo?: string;
  waitMs?: number;
  adapters?: AgentAdapter[];
  /** The server of `markscheme mcp` sets it: the stand-in checker is for tests. */
  refuseFake?: boolean;
  /** About the way the server was started: added to every result. */
  warnings?: string[];
  /** For the proof commands: the project's own variables as well. */
  proofEnv?: Record<string, string | undefined>;
}

/** A result with the run it was posted to, when the done check says. */
type Checked = VerifyResult & { run_id?: string };

interface Job {
  id: string;
  key: string;
  repo: string;
  /** From the handback: the result itself does not carry it. */
  runId?: string;
  started: number;
  abort: AbortController;
  done: Promise<void>;
  result?: Checked;
  error?: string;
}

interface Brief {
  input: HandbackInput;
  warnings: string[];
  repo: string;
  fingerprint?: string;
}

const string = (description: string): Record<string, unknown> => ({ type: "string", description });
const strings = (description: string): Record<string, unknown> => ({ type: "array", items: { type: "string" }, description });
const object = (properties: Record<string, unknown>, required: string[]): Record<string, unknown> => ({ type: "object", properties, required });

const HANDBACK_PROPERTIES = {
  task: string("What you were asked to do, in the asker's own words where you can."),
  claims: strings(
    'Every statement you are about to report as true, one checkable fact each. Good: "npm test passes", "parseDate returns null for an empty string". Poor: "it all works".',
  ),
  files_changed: strings("Paths of the files you changed, relative to the repository."),
  commands_run: strings("Commands you ran to test the work. The checker treats them as unproven statements and runs things itself."),
  repo: string("Folder of the work to check. Leave it out to use the folder this server was started in."),
  workdir: string("The folder you worked in, relative to the top of the repository, when your claims are about that folder (a package in a monorepo)."),
  run_id: string("Run state id, if this work belongs to a tracked run."),
  builder_agent: string('The app you are running in, for example "claude-code", "codex" or "gemini-cli".'),
  builder_model: string("The model you are, so that a checker from another lab can be chosen."),
};

const PROOF = object(
  {
    command: string("Shell command, run from the root of the repository."),
    exit_code: { type: "integer", description: "The exit code you saw." },
    output_contains: string("A short piece of the output that decides the claim, exactly as printed. May be empty."),
  },
  ["command", "exit_code", "output_contains"],
);

const FINDING = object(
  {
    claim: { type: "integer", description: "The claim's number as given in the brief." },
    verdict: { type: "string", enum: ["verified", "refuted", "unproven"] },
    reason: string("Why, in a sentence or two."),
    proofs: { type: "array", items: PROOF, description: "Commands that prove the verdict. markscheme runs each one again." },
  },
  ["claim", "verdict", "reason", "proofs"],
);

const TASK_FINDING = object(
  {
    verdict: { type: "string", enum: ["done", "not_done", "unclear"] },
    reason: string("Why, in a sentence or two."),
    proofs: { type: "array", items: PROOF },
  },
  ["verdict", "reason", "proofs"],
);

/** A checker that could call the check would be checking itself, and could go on doing so. */
function refuseInsideChecker(env: ToolContext["env"]): void {
  if (env.MARKSCHEME_CHECKING) throw new Error("you are the checker: verify the claims yourself by running commands");
}

function str(args: Record<string, unknown>, name: string): string | undefined {
  const v = args[name];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new Error(`"${name}" must be a string`);
  return v;
}

const clip = (s: string): string => (s.length > MAX_FIELD ? `${s.slice(0, MAX_FIELD)}...` : s);
const failed = (text: string): ToolOutput => ({ isError: true, text });

export function createVerifyTools(deps: VerifyDeps, options: VerifyToolOptions = {}): McpTool[] {
  const jobs = new Map<string, Job>();
  const briefs = new Map<string, Brief>();
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;

  function repoOf(args: Record<string, unknown>, ctx: ToolContext): string {
    const repo = resolve(ctx.cwd, str(args, "repo") ?? options.repo ?? ".");
    let isDir: boolean;
    try {
      isDir = statSync(repo).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new Error(`repo is not a folder: ${clip(repo)}`);
    // The check copies the folder. A whole disk or home folder is never one piece of work.
    if (repo === parse(repo).root || repo === resolve(ctx.env.HOME ?? homedir()))
      throw new Error(`repo must be a project folder, not ${repo}. Pass "repo" with the folder you worked in.`);
    return repo;
  }

  function handbackOf(args: Record<string, unknown>): { handback: HandbackInput; warnings: string[] } {
    const agent = str(args, "builder_agent");
    const model = str(args, "builder_model");
    const raw: Record<string, unknown> = {
      task: args.task,
      claims: args.claims,
      files_changed: args.files_changed,
      commands_run: args.commands_run,
      workdir: str(args, "workdir"),
      run_id: str(args, "run_id"),
      builder: agent || model ? { ...(agent ? { agent } : {}), ...(model ? { model } : {}) } : undefined,
    };
    for (const key of Object.keys(raw)) if (raw[key] === undefined) delete raw[key];
    return deps.normaliseHandback(raw);
  }

  /** What the host says about itself comes first: what the caller says about itself could pick a checker like it. */
  function builderLab(input: HandbackInput, ctx: ToolContext): Lab | undefined {
    return deps.detectHostLab(ctx.env) ?? deps.labOf(ctx.client) ?? deps.labOf(input.builder?.model) ?? deps.labOf(input.builder?.agent);
  }

  function fingerprintOf(repo: string): string | undefined {
    try {
      return deps.repoFingerprint(repo);
    } catch {
      return undefined;
    }
  }

  /** Starts a check that outlives the call that asked for it, or joins the same one already running. */
  function start(key: string, repo: string, runId: string | undefined, run: (signal: AbortSignal) => Promise<Checked>): Job {
    const running = [...jobs.values()].filter((j) => !j.result && j.error === undefined);
    const same = running.find((j) => j.key === key);
    if (same) return same;
    if (running.length >= MAX_RUNNING) throw new Error(`${MAX_RUNNING} checks are already running: collect one with verify_result first`);
    for (const [id, j] of jobs) {
      if (jobs.size < MAX_KEPT) break;
      if (j.result || j.error !== undefined) jobs.delete(id);
    }
    const abort = new AbortController();
    const job: Job = { id: `chk-${randomUUID().slice(0, 12)}`, key, repo, started: Date.now(), abort, done: Promise.resolve(), ...(runId ? { runId } : {}) };
    job.done = Promise.resolve()
      .then(() => run(abort.signal))
      .then(
        (result) => {
          job.result = result;
        },
        (err: unknown) => {
          job.error = (err as Error)?.message ?? String(err);
        },
      );
    jobs.set(job.id, job);
    return job;
  }

  /** Waits for a check as long as one tool call may, and reports where it got to. */
  async function collect(job: Job, ctx: ToolContext, ms: number): Promise<ToolOutput> {
    let timer: NodeJS.Timeout | undefined;
    let onAbort = (): void => {};
    const stop = new Promise<void>((done) => {
      onAbort = () => done();
      timer = setTimeout(onAbort, ms);
      ctx.signal.addEventListener("abort", onAbort, { once: true });
    });
    ctx.progress("the checker is running commands");
    await Promise.race([job.done, stop]);
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onAbort);

    // Cancelling the call that waits cancels the check, so nobody pays for an answer nobody wants.
    if (ctx.signal.aborted && !job.result) job.abort.abort();
    if (job.error !== undefined)
      return failed(`The check could not run: ${clip(job.error)}\nThe work has NOT been checked. Do not report it as verified.`);
    if (job.result) return report(job.result, job, ctx.env);
    const elapsed = Math.round((Date.now() - job.started) / 1000);
    return {
      text: `Still checking (id ${job.id}, ${elapsed}s so far). Call verify_result with this id until it gives a verdict. Do not report the work as done before then.`,
      structured: { status: "checking", id: job.id, elapsed_s: elapsed },
    };
  }

  function report(result: Checked, { repo, id, runId: asked }: Job, env: ToolContext["env"]): ToolOutput {
    const runId = result.run_id ?? asked;
    const at = new Date().toISOString();
    const events: Array<Omit<RunEvent, "run_id"> & { run_id?: string }> = result.claims.map((c) => ({
      ...(runId ? { run_id: runId } : {}),
      at,
      kind: "check",
      text: clip(`${c.verdict}: ${c.text}`),
      data: { claim: clip(c.text), verdict: c.verdict, evidence: clip(c.evidence), checker: c.checker },
    }));

    const lines = [`Verdict: ${result.verdict.toUpperCase()}`, result.summary, ""];
    for (const c of result.claims) {
      lines.push(`[${c.verdict}] ${clip(c.text)}${c.implicit ? " (the task itself)" : ""}`);
      if (c.evidence) lines.push(`  ${clip(c.evidence)}`);
      for (const p of c.proofs) lines.push(`  proof (${p.replay}): ${clip(p.command)}`);
    }
    const { checker, task_check: task } = result;
    const lacks = askWhatLacks(result);
    if (task?.state === "not_done") lines.push("", `Task: not done.${task.gap ? ` ${clip(task.gap)}` : ""}`);
    if (task?.doubt) lines.push("", `Task: not settled. The checker thinks it is not done, but its proof did not hold: ${clip(task.doubt)}`);
    lines.push("", `Checker: ${checker.id}${checker.model ? ` ${checker.model}` : ""} (${checker.independence})`);
    for (const w of result.warnings) lines.push(`Warning: ${clip(w)}`);
    lines.push(
      "",
      {
        verified:
          task?.state === "not_done"
            ? "Every claim was proved, but the task is not finished. Report only the claims as done, and say plainly what is left."
            : task?.state === "done"
              ? "Every claim was proved. You may report the work as done, naming this checker."
              : "Every claim was proved, but whether the whole task is done was not settled. Report the claims as checked, naming this checker, and do not say that the checker confirmed the whole task.",
        refuted: `Do not report this as done. Fix the refuted claims or withdraw them, then call verify_done again.${lacks ? ` ${lacks}` : ""}`,
        unproven: "Do not report this as verified. Give proof for the unproven claims, or say plainly that they are unproven.",
        skipped: "Nothing was checked. Say that the work has not been independently checked.",
      }[result.verdict],
    );
    lines.push(
      deps.runsUrl(env)
        ? "Run state: markscheme posts check events itself. Post run_events yourself only if a warning says that failed."
        : "Run state: run_events holds the check events. If you have a commonplace connector, post each one with run_update.",
    );
    return { text: lines.join("\n"), structured: { status: "done", id, repo, ...result, run_events: events } };
  }

  const verifyDone: McpTool = {
    name: "verify_done",
    description:
      "Call this before you say a piece of work is done, fixed or passing. A separate checker, from another AI lab where one is signed in, " +
      "tries to prove or refute each of your claims by running commands in a copy of the repository, so your files are not touched. " +
      "You get verified, refuted or unproven for every claim, with the commands that show it. If it takes longer than about 45 seconds " +
      "you get an id instead: call verify_result with it until there is a verdict.",
    inputSchema: object(HANDBACK_PROPERTIES, ["task", "claims"]),
    annotations: { title: "Check that work is done", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async call(args, ctx) {
      refuseInsideChecker(ctx.env);
      const repo = repoOf(args, ctx);
      const { handback: input, warnings } = handbackOf(args);
      const lab = builderLab(input, ctx);
      const key = JSON.stringify([input, repo, fingerprintOf(repo)]);
      const job = start(key, repo, input.run_id, async (signal) => {
        const result = await deps.runDoneCheck(input, {
          repo,
          env: ctx.env,
          ...(options.proofEnv ? { proofEnv: options.proofEnv } : {}),
          signal,
          ...(options.checker ? { spec: options.checker } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...(options.effort ? { effort: options.effort } : {}),
          ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.adapters ? { adapters: options.adapters } : {}),
          ...(options.refuseFake ? { refuseFake: true } : {}),
          ...(lab ? { builderLab: lab } : {}),
        });
        return { ...result, warnings: [...result.warnings, ...warnings, ...(options.warnings ?? [])] };
      });
      return collect(job, ctx, waitMs);
    },
  };

  const verifyResult: McpTool = {
    name: "verify_result",
    description: "Gets the verdict of a check that verify_done or verify_submit was still running. Waits up to about 45 seconds; call it again while the status is checking.",
    inputSchema: object({ id: string("The id that was returned with status checking.") }, ["id"]),
    annotations: { title: "Collect a check's verdict", readOnlyHint: true },
    async call(args, ctx) {
      const id = str(args, "id");
      const job = id === undefined ? undefined : jobs.get(id);
      if (!job) return failed("No check has that id. The server may have restarted: call verify_done again.");
      // Cancelling a poll must not throw away a check that another call started.
      const poll: ToolContext = { ...ctx, signal: new AbortController().signal };
      return collect(job, poll, waitMs);
    },
  };

  const verifyBrief: McpTool = {
    name: "verify_brief",
    description:
      "Use this only when verify_done reports that no checker could run. It returns the exact brief to give to an independent subagent " +
      "(a fresh one, ideally a model from another lab, that has not seen your work or this chat). Send its findings to verify_submit.",
    inputSchema: object(HANDBACK_PROPERTIES, ["task", "claims"]),
    annotations: { title: "Brief an independent checker", readOnlyHint: true },
    async call(args, ctx) {
      refuseInsideChecker(ctx.env);
      const repo = repoOf(args, ctx);
      const { handback: input, warnings } = handbackOf(args);
      const { prompt, schema } = deps.buildBrief(input, { withheld: projectEnvironment(options.proofEnv ?? ctx.env, repo, ctx.env).withheld });
      const id = `brf-${randomUUID().slice(0, 12)}`;
      const fingerprint = fingerprintOf(repo);
      briefs.set(id, { input, warnings, repo, ...(fingerprint ? { fingerprint } : {}) });
      if (briefs.size > MAX_KEPT) briefs.delete(briefs.keys().next().value as string);
      const text = [
        `Brief id: ${id}`,
        `Give the text between the markers, unchanged, to an independent subagent, working in ${repo}. It must not change files there.`,
        "Do not add your own account of the work. Then call verify_submit with the brief id and its findings.",
        "",
        "----- BRIEF -----",
        prompt,
        "----- END OF BRIEF -----",
        "",
        `It must answer in this JSON shape: ${JSON.stringify(schema)}`,
      ].join("\n");
      return { text, structured: { brief_id: id, repo, prompt, schema } };
    },
  };

  const verifySubmit: McpTool = {
    name: "verify_submit",
    description:
      "Sends the findings of the independent subagent briefed by verify_brief. markscheme runs every proof command itself in a fresh copy of the " +
      "repository, so a verdict only stands when its proof reproduces. The result is marked self-reported, because markscheme cannot see who wrote the findings. " +
      "Pass the subagent's findings as it gave them; do not edit them.",
    inputSchema: object(
      {
        brief_id: string("The id from verify_brief."),
        findings: { type: "array", items: FINDING, description: "The subagent's findings, one entry for each claim." },
        task: TASK_FINDING,
      },
      ["brief_id", "findings"],
    ),
    annotations: { title: "Submit a checker's findings", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async call(args, ctx) {
      refuseInsideChecker(ctx.env);
      const briefId = str(args, "brief_id");
      const brief = briefId === undefined ? undefined : briefs.get(briefId);
      if (!brief) return failed("No brief has that id. The server may have restarted: call verify_brief again.");
      if (!Array.isArray(args.findings)) return failed('"findings" must be an array');
      const { input, repo } = brief;
      const findings = { findings: args.findings, task: args.task };
      const checker: CheckerInfo = { id: "self-reported", lab: "other", model: null, independence: "self-reported" };
      const key = JSON.stringify([briefId, findings]);
      const job = start(key, repo, input.run_id, async (signal) => {
        const settled = await deps.settleFindings({ input, findings, repo, checker, signal, env: ctx.env, ...(options.proofEnv ? { proofEnv: options.proofEnv } : {}), ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) });
        const result: Checked = redactResult(settled, { ...options.proofEnv, ...ctx.env });
        const warnings = [...result.warnings, ...brief.warnings, ...(options.warnings ?? [])];
        if (brief.fingerprint && brief.fingerprint !== fingerprintOf(repo)) warnings.push("the repository changed after the brief was written; the proofs were run on it as it is now");
        let runId: string | undefined;
        try {
          // The same rule as verify_done: a check with no run of its own is the whole run.
          const status = input.run_id === undefined ? deps.finalStatus(input, result) : {};
          const posted = await deps.postVerdict(deps.openRunStore(ctx.env), input.run_id, result, input, { repo, ...status });
          runId = posted.runId;
          warnings.push(...posted.warnings);
        } catch (err) {
          warnings.push(`run state not posted: ${(err as Error).message}`);
        }
        return { ...result, warnings, ...(runId ? { run_id: runId } : {}) };
      });
      return collect(job, ctx, waitMs);
    },
  };

  return [verifyDone, verifyResult, verifyBrief, verifySubmit];
}
