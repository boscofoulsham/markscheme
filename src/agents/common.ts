// What every adapter does the same way: checking the request, finding the program, and telling "this checker could
// not run" (skipped) apart from "it ran and went wrong" (error).

import { mkdtempSync, rmSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactText, secretValues } from "../secrets.ts";
import { onInterrupt } from "../util/interrupt.ts";
import { launchPath, type Program } from "./program.ts";
import { runProcess, type ProcessOptions, type ProcessResult } from "./process.ts";
import type { AgentRequest, AgentResult, SignIn } from "./types.ts";

export type Env = Record<string, string | undefined>;

export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const SIGN_IN_TIMEOUT_MS = 20_000;
const MAX_REASON = 300;

// The apps' own words, at the start of a whole message. A stack trace or a sentence that has them further on is no match.
const words = (list: string) => new RegExp(`^(?:\\[?(?:api )?error: )*(?:${list})`, "i");
const USAGE_LIMIT = words(
  "you(?:['\u2019]ve| have)? (?:hit|reached|exceeded|exhausted) your (?![^.:]*(?:context|output|token|turn))[^.:]{0,40}(?:limit|quota|capacity)\\b|(?:claude (?:ai )?)?(?:usage|session|weekly|opus|sonnet|5-hour) limit reached|(?:your )?credit balance is too low|(?:you(?:['\u2019]re| are) |your org(?:anization)? is )?out of (?:extra )?usage\\b|quota exceeded|(?:exceeded retry limit, last status: )?429 too many requests|resource_exhausted",
);
const SIGNED_OUT = words(
  "(?:you are )?not (?:logged|signed) in|failed to authenticate|authentication (?:failed|required)|invalid (?:api key|bearer token)|oauth token|please (?:run /login|log ?in|sign in|set an auth method)|(?:your access token could not be refreshed|your refresh token)|(?:unexpected status )?401 unauthorized",
);

/** Text from a CLI, made safe to put in a result: no secrets, one line, short. */
export function clip(text: string, env: Env): string {
  return redactText(text, secretValues(env)).replace(/\s+/g, " ").trim().slice(0, MAX_REASON);
}

/**
 * Sorts a failure. Only ever give this the CLI's own error message, never the agent's answer: an answer that talks
 * about a "rate limit" must not turn a finished check into a skipped one.
 */
export function failure(name: string, message: string, env: Env, ms: number, status?: number): AgentResult {
  const detail = clip(message, env);
  const suffix = detail ? `: ${detail}` : "";
  if (status === 429 || USAGE_LIMIT.test(message.trim())) return { status: "skipped", reason: `${name} has reached a usage limit${suffix}` };
  if (status === 401 || status === 403 || SIGNED_OUT.test(message.trim())) return { status: "skipped", reason: `${name} is not signed in${suffix}` };
  return { status: "error", reason: `${name} failed${suffix}`, ms };
}

const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,199}$/;
const SAFE_EFFORT = /^[a-z][a-z-]{0,19}$/;

/** Model and effort go on argv, so neither may look like a flag or carry anything but a name. */
export function badRequest(req: AgentRequest): string | undefined {
  if (req.model !== undefined && !SAFE_MODEL.test(req.model)) return "the model name has characters markscheme will not pass to a program";
  if (req.effort !== undefined && !SAFE_EFFORT.test(req.effort)) return "the effort level is not a plain word";
  return undefined;
}

export interface Call {
  /** Name used in messages. */
  name: string;
  bin: string;
  program: Program;
  env: Env;
  req: AgentRequest;
  started: number;
}

/**
 * The part of run() before anything is spawned, then `body` with a private temporary folder for prompt side files.
 * The folder is removed whatever happens.
 */
export async function withCall(
  name: string,
  program: Program,
  env: Env,
  req: AgentRequest,
  body: (call: Call, folder: string) => Promise<AgentResult>,
): Promise<AgentResult> {
  const started = Date.now();
  const bad = badRequest(req);
  if (bad) return { status: "error", reason: bad, ms: 0 };
  const bin = program.find();
  if (!bin) return { status: "skipped", reason: program.missing().reason };
  if (!(await stat(req.cwd).catch(() => undefined))?.isDirectory()) return { status: "error", reason: "the working folder does not exist", ms: 0 };
  let folder: string | undefined;
  let forget: (() => void) | undefined;
  try {
    const made = mkdtempSync(join(tmpdir(), "markscheme-agent-"));
    folder = made;
    forget = onInterrupt(() => rmSync(made, { recursive: true, force: true }));
    return await body({ name, bin, program, env, req, started }, folder);
  } catch (err) {
    return { status: "error", reason: `${name} could not be run (${(err as NodeJS.ErrnoException).code ?? "unknown error"})`, ms: Date.now() - started };
  } finally {
    if (folder) await rm(folder, { recursive: true, force: true });
    forget?.();
  }
}

export function timeLeft(call: Call): number {
  return (call.req.timeoutMs ?? DEFAULT_TIMEOUT_MS) - (Date.now() - call.started);
}

function withLaunchPath(bin: string, env: NodeJS.ProcessEnv, program: Program): NodeJS.ProcessEnv {
  const path = launchPath(bin, env, program.avoid);
  return path === undefined ? env : { ...env, PATH: path };
}

/** Runs the CLI for a call. Returns its output, or the AgentResult that says why there is none. */
export async function spawnCall(
  call: Call,
  args: string[],
  opts: Pick<ProcessOptions, "env" | "stdin" | "overflow"> & { cwd?: string },
): Promise<{ exit: Extract<ProcessResult, { kind: "exited" }> } | { result: AgentResult }> {
  const env = withLaunchPath(call.bin, opts.env, call.program);
  const ran = await runProcess(call.bin, args, { ...opts, env, cwd: opts.cwd ?? call.req.cwd, timeoutMs: timeLeft(call), signal: call.req.signal });
  const ms = Date.now() - call.started;
  switch (ran.kind) {
    case "exited": return { exit: ran };
    case "not-found": return { result: { status: "skipped", reason: `${call.name} is not installed` } };
    case "timeout": return { result: { status: "error", reason: `${call.name} timed out after ${Math.round(ms / 1000)} s`, ms } };
    case "aborted": return { result: { status: "error", reason: `${call.name} was cancelled`, ms } };
    case "failed": return { result: { status: "error", reason: `${call.name} ${ran.reason}`, ms } };
  }
}

/** Runs a CLI's own "am I signed in" command. Costs no usage. Undefined when it did not answer. */
export async function askSignIn(program: Program, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string } | undefined> {
  const bin = program.find();
  if (!bin) return undefined;
  const ran = await runProcess(bin, args, { cwd: tmpdir(), env: withLaunchPath(bin, env, program), stdin: "", timeoutMs: SIGN_IN_TIMEOUT_MS });
  return ran.kind === "exited" ? ran : undefined;
}

/** Why run() must not go ahead: known not to be usable, which includes being set up to bill an API account. */
export function refusal(signIn: SignIn): AgentResult | undefined {
  if (signIn.state === "not_installed" || signIn.state === "not_signed_in") return { status: "skipped", reason: signIn.reason };
  return undefined;
}

/** Remembers a "ready" answer only, so signing in later is noticed by a long-lived process. */
export function rememberReady(check: () => Promise<SignIn>): () => Promise<SignIn> {
  let ready: SignIn | undefined;
  return async () => {
    if (ready) return ready;
    const answer = await check();
    if (answer.state === "ready") ready = answer;
    return answer;
  };
}
