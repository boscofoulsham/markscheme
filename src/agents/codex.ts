// Codex CLI (codex exec) on the user's ChatGPT sign-in. The prompt goes in on stdin. The user's config, exec rules,
// project config and AGENTS.md are all left out, so nothing in the repo under check can steer the checker.
//
// Limits: not run live in this project, as no sign-in was available. The sandbox is codex's own: "read-only" or
// "workspace-write", with no network for commands. It has no way to turn its shell off, so "none" runs read-only.
// "read-only" stops writing, not reading: the agent can read any file the user can. Codex documents permission profiles
// with rules for reading, but --sandbox outranks them, and they could not be tried here, so they are not used.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dropNulls, parseAnswer, schemaInstruction, toStrictSchema, validate } from "./answer.ts";
import { askSignIn, failure, refusal, rememberReady, spawnCall, withCall, type Env } from "./common.ts";
import { allowsApiKeys, childEnvironment, HOW_TO_ALLOW, isGateway } from "./env.ts";
import { labProgram } from "./program.ts";
import type { AgentAdapter, AgentRequest, AgentResult, AgentUsage, SignIn } from "./types.ts";
import { CODEX_BIN_VARIABLE } from "./variables.ts";

const NAME = "codex CLI";
/** The access token of a workspace sign-in. */
const SIGN_IN_VARIABLES = ["CODEX_ACCESS_TOKEN"];
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

export function codexArgs(req: AgentRequest, files: { lastMessage: string; schema?: string }): string[] {
  const sandbox = req.tools === "run" || req.tools === "write" ? "workspace-write" : "read-only";
  const args = [
    "exec",
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "-c", "project_doc_max_bytes=0",
    // A check is one agent's work: helpers and web searches would spend usage without proving anything.
    "--no-subagents",
    "--web-search", "disabled",
    "-C", req.cwd,
    "-s", sandbox,
    "--json",
    "-o", files.lastMessage,
  ];
  if (files.schema) args.push("--output-schema", files.schema);
  if (req.model) args.push("-m", req.model);
  if (req.effort) args.push("--effort", req.effort);
  args.push("-");
  return args;
}

interface Events {
  errors: string[];
  failed: boolean;
  message: string;
  usage?: AgentUsage;
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

function readEvents(stdout: string): Events {
  const events: Events = { errors: [], failed: false, message: "" };
  for (const line of stdout.split("\n")) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!event || typeof event !== "object") continue;
    const item = event.item as Record<string, unknown> | undefined;
    const error = event.error as Record<string, unknown> | undefined;
    if (event.type === "error" && typeof event.message === "string") events.errors.push(event.message);
    if (event.type === "turn.failed") {
      events.failed = true;
      if (typeof error?.message === "string") events.errors.push(error.message);
    }
    if (event.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string") events.message = item.text;
    if (event.type === "turn.completed") {
      const usage = event.usage as Record<string, unknown> | undefined;
      if (!usage) continue;
      const before = events.usage ?? { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
      events.usage = {
        inputTokens: before.inputTokens + count(usage.input_tokens),
        outputTokens: before.outputTokens + count(usage.output_tokens),
        cachedInputTokens: (before.cachedInputTokens ?? 0) + count(usage.cached_input_tokens),
      };
    }
  }
  return events;
}

export function createCodexAdapter(env: Env, avoid: readonly string[] = []): AgentAdapter {
  const program = labProgram(NAME, "codex", CODEX_BIN_VARIABLE, env, avoid);
  const childEnv = (): NodeJS.ProcessEnv => childEnvironment(env, SIGN_IN_VARIABLES);

  const signIn = rememberReady(async (): Promise<SignIn> => {
    if (!program.find()) return program.missing();
    const gateway = isGateway(env.OPENAI_BASE_URL, ["openai.com"]);
    if (gateway && !allowsApiKeys(env)) return { state: "not_signed_in", reason: `${NAME} is set by OPENAI_BASE_URL to use a gateway, not a subscription; ${HOW_TO_ALLOW}` };
    if (allowsApiKeys(env) && env.CODEX_API_KEY) return { state: "ready" };
    const status = await askSignIn(program, ["login", "status"], childEnv());
    const text = status ? `${status.stdout}\n${status.stderr}` : "";
    if (/not logged in/i.test(text)) return { state: "not_signed_in", reason: `${NAME} is not signed in; run "codex login"` };
    const how = /logged in using ([^\r\n]*)/i.exec(text)?.[1];
    if (how === undefined || status?.code !== 0) return { state: "unknown", reason: `${NAME} did not say whether it is signed in` };
    if (!allowsApiKeys(env) && /api key|bedrock/i.test(how)) {
      return { state: "not_signed_in", reason: `${NAME} is signed in with an API key, not a subscription; ${HOW_TO_ALLOW}` };
    }
    return { state: "ready" };
  });

  async function run(req: AgentRequest): Promise<AgentResult> {
    return withCall(NAME, program, env, req, async (call, folder) => {
      const refused = refusal(await signIn());
      if (refused) return refused;
      const files: { lastMessage: string; schema?: string } = { lastMessage: join(folder, "last-message.txt") };
      let prompt = req.prompt;
      const strict = req.schema ? toStrictSchema(req.schema) : undefined;
      if (strict) {
        files.schema = join(folder, "schema.json");
        await writeFile(files.schema, JSON.stringify(strict), { mode: 0o600 });
      } else if (req.schema) {
        prompt += schemaInstruction(req.schema);
      }
      const ran = await spawnCall(call, codexArgs(req, files), { env: childEnv(), stdin: prompt, overflow: "tail" });
      if ("result" in ran) return ran.result;
      const { code, stdout, stderr } = ran.exit;
      const ms = Date.now() - call.started;
      const events = readEvents(stdout);
      // Error events also report retries that later worked, so they count only when the run itself failed.
      if (code !== 0 || events.failed) {
        return failure(NAME, events.errors.join("; ") || /^Error:.*$/m.exec(stderr)?.[0] || stderr.slice(-2000) || `exit code ${code}`, env, ms);
      }
      const written = await readFile(files.lastMessage, "utf8").catch(() => "");
      if (written.length > MAX_ANSWER_BYTES) return { status: "error", reason: `${NAME} answer was too large`, ms };
      const text = written.trim() || events.message.trim();
      if (!text) return failure(NAME, events.errors.join("; ") || "it gave no answer", env, ms);
      let json: unknown;
      if (req.schema) {
        // Parsed loosely first: the nulls strict mode asks for are removed before checking the caller's schema.
        const parsed = parseAnswer(text, {});
        const checked = parsed.ok ? validate(dropNulls(parsed.value, req.schema), req.schema) : parsed;
        if (!checked.ok) return { status: "error", reason: `${NAME} did not answer as asked: ${checked.reason}`, ms };
        json = checked.value;
      }
      const notes = ["codex CLI has not been run live by markscheme"];
      if (req.tools === "none") notes.push("codex cannot turn its tools off, so it ran in a read-only sandbox");
      return {
        status: "ok",
        text,
        ...(req.schema ? { json } : {}),
        // The event stream does not name the model, so without --model it is not known.
        model: req.model ?? "codex-default",
        ms,
        ...(events.usage ? { usage: events.usage } : {}),
        notes,
      };
    });
  }

  return { id: "codex", lab: "openai", provenLive: false, signIn, run };
}
