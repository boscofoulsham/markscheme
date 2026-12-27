// Claude Code headless (claude -p) on the user's own sign-in. The prompt goes in on stdin. No settings files,
// hooks, CLAUDE.md, skills, plugins, MCP servers or saved session, so nothing in the repo under check or in the
// builder's session can steer the checker.
//
// Tool limits: --tools decides what exists and --allowedTools what runs without asking; dontAsk refuses the rest.
// --safe-mode turns off customisations only, and built-in tools keep working (checked live, as root, inside a
// Claude Code session). "read" is held to the working folder: Read, Grep and Glob outside it are refused, by an absolute
// path, by ".." or through a symbolic link (checked live, version 2.1.358). "run" and "write" have a shell, which can
// read and write anywhere the user can, so cwd must be disposable and a copy is not a sandbox.
//
// A done check gives a shellGuard. Claude Code starts every shell command with it (CLAUDE_CODE_SHELL_PREFIX, checked
// live, version 2.1.358), and the plainest pushes and publishes are denied by name as well.

import { parseAnswer, validate } from "./answer.ts";
import { askSignIn, clip, failure, refusal, rememberReady, spawnCall, withCall, type Env } from "./common.ts";
import { allowsApiKeys, childEnvironment, HOW_TO_ALLOW, isGateway } from "./env.ts";
import { NOT_FROM_A_CHECK } from "./outside.ts";
import { labProgram } from "./program.ts";
import type { AgentAdapter, AgentRequest, AgentResult, AgentUsage, SignIn, ToolLevel } from "./types.ts";
import { CLAUDE_BIN_VARIABLE } from "./variables.ts";

const NAME = "claude CLI";

const TOOLS: Record<ToolLevel, readonly string[]> = {
  none: [],
  read: ["Read", "Grep", "Glob"],
  run: ["Bash", "Read", "Grep", "Glob"],
  write: ["Bash", "Read", "Grep", "Glob", "Edit", "Write"],
};

/** What runs without asking. dontAsk refuses the rest, and the CLI applies a Read rule to Grep and Glob as well. */
const allowedTools = (level: ToolLevel): string => (level === "read" ? "Read(./**)" : TOOLS[level].join(","));

/** Secret-named variables that are how the CLI signs in, so they must reach it. */
const SIGN_IN_VARIABLES = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
  "CLAUDE_SESSION_INGRESS_TOKEN_FILE",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
];

/**
 * Belong to the session that started us; a fresh checker must not look like part of it. With the remote session id
 * present, the child takes on the parent's session id (seen live in a cloud session).
 */
const PARENT_SESSION_VARIABLES = [
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_REMOTE_SESSION_ID",
  "CLAUDE_CODE_REMOTE_SDK_URL",
  "CLAUDE_CODE_WORKER_EPOCH",
  "CLAUDE_CODE_DIAGNOSTICS_FILE",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  // Would add folders to the ones the checker may read.
  "CLAUDE_ADDITIONAL_DIRECTORIES",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
];

export function claudeEnvironment(env: Env, effort: string | undefined): NodeJS.ProcessEnv {
  const child = childEnvironment(env, SIGN_IN_VARIABLES);
  for (const name of PARENT_SESSION_VARIABLES) delete child[name];
  // It would override --effort, and a comparison must run at the level it says it ran at.
  if (effort) delete child.CLAUDE_CODE_EFFORT_LEVEL;
  return child;
}

export function claudeArgs(req: AgentRequest): string[] {
  const tools = TOOLS[req.tools].join(",");
  const args = [
    "-p",
    "--output-format", "json",
    "--setting-sources", "",
    "--strict-mcp-config",
    "--safe-mode",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--permission-mode", "dontAsk",
    "--tools", tools,
  ];
  if (tools) args.push("--allowedTools", allowedTools(req.tools));
  if (req.shellGuard && tools.includes("Bash")) args.push("--disallowedTools", NOT_FROM_A_CHECK.map((start) => `Bash(${start}:*)`).join(","));
  if (req.schema) args.push("--json-schema", JSON.stringify(req.schema));
  if (req.model) args.push("--model", req.model);
  if (req.effort) args.push("--effort", req.effort);
  return args;
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text.trim());
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

function usageOf(result: Record<string, unknown>): AgentUsage | undefined {
  const usage = result.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage.input_tokens !== "number") return undefined;
  const cached = count(usage.cache_read_input_tokens);
  // All input, cached or not, so the figure means the same thing as the other labs' prompt count.
  return {
    inputTokens: count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + cached,
    outputTokens: count(usage.output_tokens),
    cachedInputTokens: cached,
  };
}

/** The model that wrote most of the answer; the CLI can also use a small one for its own housekeeping. */
function modelOf(result: Record<string, unknown>, requested: string | undefined): string {
  const used = result.modelUsage as Record<string, Record<string, unknown>> | undefined;
  const main = Object.entries(used ?? {}).sort((a, b) => count(b[1]?.outputTokens) - count(a[1]?.outputTokens))[0];
  return main?.[0] ?? requested ?? "claude-default";
}

/**
 * What the CLI warned about a model or effort it did not use. For an unknown effort it only warns and goes on at the
 * default (seen live, version 2.1.358).
 */
function notApplied(stderr: string, env: Env): string[] {
  return stderr
    .split("\n")
    .filter((line) => /effort|model/i.test(line) && /unknown|ignor|unsupported|not supported|not available|invalid|fall(?:ing|en)? ?back/i.test(line))
    .slice(0, 3)
    .map((line) => clip(line, env));
}

/** The variable that would send a check to a gateway or bill a key, if there is one. */
export function billedBy(env: Env): string | undefined {
  // The usual way to use OpenRouter, LiteLLM and the like. "claude auth status" calls such a token a normal sign-in.
  if (env.ANTHROPIC_AUTH_TOKEN?.trim()) return "ANTHROPIC_AUTH_TOKEN";
  if (isGateway(env.ANTHROPIC_BASE_URL, ["anthropic.com"])) return "ANTHROPIC_BASE_URL";
  if (/^\s*(?:x-api-key|authorization)\s*:/im.test(env.ANTHROPIC_CUSTOM_HEADERS ?? "")) return "ANTHROPIC_CUSTOM_HEADERS";
  return undefined;
}

export function createClaudeAdapter(env: Env, avoid: readonly string[] = []): AgentAdapter {
  const program = labProgram(NAME, "claude", CLAUDE_BIN_VARIABLE, env, avoid);

  const signIn = rememberReady(async (): Promise<SignIn> => {
    if (!program.find()) return program.missing();
    const billed = allowsApiKeys(env) ? undefined : billedBy(env);
    if (billed) return { state: "not_signed_in", reason: `${NAME} is set by ${billed} to use an account billed by use, not a subscription; ${HOW_TO_ALLOW}` };
    const status = await askSignIn(program, ["auth", "status"], claudeEnvironment(env, undefined));
    const answer = status && jsonObject(status.stdout);
    if (!answer || typeof answer.loggedIn !== "boolean") return { state: "unknown", reason: `${NAME} did not say whether it is signed in` };
    if (!answer.loggedIn) return { state: "not_signed_in", reason: `${NAME} is not signed in; run "claude auth login"` };
    const method = typeof answer.authMethod === "string" ? answer.authMethod : "";
    const provider = typeof answer.apiProvider === "string" ? answer.apiProvider : "firstParty";
    if (!allowsApiKeys(env) && (/api[ _-]?key|console/i.test(method) || provider !== "firstParty")) {
      return { state: "not_signed_in", reason: `${NAME} is signed in to an account billed by use, not a subscription; ${HOW_TO_ALLOW}` };
    }
    return { state: "ready" };
  });

  async function run(req: AgentRequest): Promise<AgentResult> {
    return withCall(NAME, program, env, req, async (call) => {
      const refused = refusal(await signIn());
      if (refused) return refused;
      const ran = await spawnCall(call, claudeArgs(req), { env: { ...claudeEnvironment(env, req.effort), ...(req.shellGuard ? { CLAUDE_CODE_SHELL_PREFIX: req.shellGuard } : {}) }, stdin: req.prompt });
      if ("result" in ran) return ran.result;
      const { code, stdout, stderr } = ran.exit;
      const ms = Date.now() - call.started;
      // A signed-out state and API errors arrive as JSON with a non-zero exit, so read the JSON first.
      const result = jsonObject(stdout);
      if (!result) {
        if (code !== 0) return failure(NAME, stderr || `exit code ${code}`, env, ms);
        return { status: "error", reason: `${NAME} output was not valid JSON`, ms };
      }
      const answer = typeof result.result === "string" ? result.result : "";
      if (result.is_error === true) {
        const message = answer || String(result.api_error ?? result.subtype ?? "unknown error");
        const status = typeof result.api_error_status === "number" ? result.api_error_status : undefined;
        return failure(NAME, message, env, ms, status);
      }
      if (code !== 0) return failure(NAME, stderr || `exit code ${code}`, env, ms);
      let json: unknown;
      if (req.schema) {
        const checked = result.structured_output === undefined ? parseAnswer(answer, req.schema) : validate(result.structured_output, req.schema);
        if (!checked.ok) return { status: "error", reason: `${NAME} did not answer as asked: ${checked.reason}`, ms };
        json = checked.value;
      }
      const usage = usageOf(result);
      const ignored = notApplied(stderr, env);
      return {
        status: "ok",
        text: answer || (json === undefined ? "" : JSON.stringify(json)),
        ...(req.schema ? { json } : {}),
        model: modelOf(result, req.model),
        ms,
        ...(usage ? { usage } : {}),
        notes: [],
        ...(ignored.length > 0 ? { notApplied: ignored } : {}),
      };
    });
  }

  return { id: "claude", lab: "anthropic", provenLive: true, checkerModel: "claude-haiku-5-5", signIn, run };
}
