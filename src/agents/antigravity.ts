// Antigravity CLI (`agy`) headless on a personal Google sign-in: free, AI Pro or Ultra. Google stopped serving those
// accounts through Gemini CLI on 18 June 2026.
//
// The prompt goes in on stdin as one stream-json message. JSON answers are asked for in the prompt, with one repair
// attempt: agy's own --json-schema spends a second turn anyway.
//
// agy loads AGENTS.md, hooks and MCP servers from the folder it starts in and from every --add-dir, and has no switch
// for that. So it starts in an empty private folder and is only told where the repo is. Its tools are limited by
// permission rules in --settings, which take the place of the user's own rules for this run and are never saved.
//
// Sources, December 2026: antigravity.google/docs/cli/headless, /docs/cli/reference, /docs/permissions, the changelog
// in github.com/google-antigravity/antigravity-cli, and agy 1.6.1 run signed out and against a local stand-in for the
// API.
//
// Limits: not run live in this project, as no sign-in was available. The user's own rules, hooks and MCP servers
// (~/.gemini) are still loaded, though the agent may not call MCP tools. Web search has no permission rule, so it
// stays on. agy keeps each conversation under ~/.gemini/antigravity-cli.

import { mkdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseAnswer, schemaInstruction } from "./answer.ts";
import { askSignIn, failure, refusal, rememberReady, spawnCall, withCall, type Call, type Env } from "./common.ts";
import { allowsApiKeys, childEnvironment, HOW_TO_ALLOW } from "./env.ts";
import { labOf } from "./lab.ts";
import { labProgram } from "./program.ts";
import { repairPrompt } from "./repair.ts";
import type { AgentAdapter, AgentRequest, AgentResult, AgentUsage, SignIn, ToolLevel } from "./types.ts";
import { ANTIGRAVITY_BIN_VARIABLE } from "./variables.ts";

const NAME = "antigravity CLI";
/** The first version with `agy login --status`. */
const OLDEST = [1, 5, 28] as const;

type Json = Record<string, unknown>;
const asObject = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});

/** What each level may do. The rest is denied by name: an action with no rule ends the whole turn with no answer. */
const ALLOWED: Record<ToolLevel, readonly string[]> = {
  none: [],
  read: ["read_file(*)"],
  run: ["read_file(*)", "command(*)"],
  write: ["read_file(*)", "command(*)", "write_file(*)"],
};
const ACTIONS = ["read_file(*)", "command(*)", "write_file(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"];

export function runSettings(tools: ToolLevel, opts: { allowKeys: boolean; dropModel: boolean }): Json {
  const allow = ALLOWED[tools];
  return {
    // Otherwise agy may start in its automatic mode, where a model decides what is allowed.
    agentMode: "",
    toolPermission: tools === "none" ? "strict" : "request-review",
    permissions: { allow, ask: [], deny: ACTIONS.filter((action) => !allow.includes(action)) },
    // Credits are bought on top of the plan.
    ...(opts.allowKeys ? {} : { useG1Credits: false, modelProvider: "" }),
    ...(opts.dropModel ? { model: "" } : {}),
  };
}

export function antigravityArgs(req: Pick<AgentRequest, "model" | "effort">, settings: Json): string[] {
  const args = [
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    // A shared server would keep the environment of whoever started it.
    "--no-server",
    "--disable-slash-commands",
    "--settings", JSON.stringify(settings),
  ];
  if (req.model) args.push("--model", req.model);
  if (req.effort) args.push("--effort", req.effort);
  return args;
}

function antigravityEnvironment(env: Env): NodeJS.ProcessEnv {
  const child = childEnvironment(env, allowsApiKeys(env) ? ["GOOGLE_APPLICATION_CREDENTIALS"] : []);
  child.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return child;
}

function tooOld(version: string): boolean {
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);
  if (!found) return false;
  const at = OLDEST.findIndex((part, i) => part !== found[i]);
  return at !== -1 && found[at]! < OLDEST[at]!;
}

/** The model the user saved with /model. Undefined when there is none, or the file cannot be read. */
async function savedModel(env: Env): Promise<string | undefined> {
  try {
    const { model } = asObject(JSON.parse(await readFile(join(env.HOME || homedir(), ".gemini", "antigravity-cli", "settings.json"), "utf8")));
    return typeof model === "string" && model ? model : undefined;
  } catch {
    return undefined;
  }
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** The last "result" event of the stream. */
function resultOf(stdout: string): Json | undefined {
  let result: Json | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const event = asObject(JSON.parse(line));
      if (event.event === "result") result = asObject(event.result);
    } catch {
      // Not an event.
    }
  }
  return result;
}

/** agy counts cached input apart from input_tokens, and thinking inside output_tokens. */
export function readUsage(value: unknown): AgentUsage | undefined {
  const raw = asObject(value);
  const cached = count(raw.cache_read_tokens);
  const usage = { inputTokens: count(raw.input_tokens) + cached, outputTokens: count(raw.output_tokens), cachedInputTokens: cached };
  return usage.inputTokens + usage.outputTokens > 0 ? usage : undefined;
}

function addUsage(a: AgentUsage | undefined, b: AgentUsage | undefined): AgentUsage | undefined {
  if (!a || !b) return a ?? b;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedInputTokens: (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0),
  };
}

function deniedActions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((entry) => asObject(entry).action).filter((action): action is string => typeof action === "string"))];
}

type Reply = { text: string; denied: string[]; usage?: AgentUsage } | { result: AgentResult };

async function ask(call: Call, args: string[], prompt: string, where: { cwd: string; env: NodeJS.ProcessEnv }): Promise<Reply> {
  const stdin = `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
  const ran = await spawnCall(call, args, { ...where, stdin, overflow: "tail" });
  if ("result" in ran) return ran;
  const { code, stdout, stderr } = ran.exit;
  const ms = Date.now() - call.started;
  const result = resultOf(stdout);
  if (code !== 0 || (result && result.status !== "SUCCESS")) {
    const error = typeof result?.error === "string" ? result.error : "";
    return { result: failure(NAME, error || stderr.slice(-2000) || `exit code ${code}`, call.env, ms) };
  }
  if (!result) return { result: { status: "error", reason: `${NAME} gave no result`, ms } };
  const denied = deniedActions(result.denied_actions);
  const text = typeof result.response === "string" ? result.response.trim() : "";
  if (!text) {
    // agy calls this a success: a refused action ends the turn with an empty answer.
    const why = denied.length > 0 ? `: it was refused permission for ${denied.join(", ").slice(0, 200)}` : "";
    return { result: { status: "error", reason: `${NAME} gave no answer${why}`, ms } };
  }
  const usage = readUsage(result.usage);
  return { text, denied, ...(usage ? { usage } : {}) };
}

function whereTheRepoIs(repo: string, shell: boolean): string {
  const how = shell ? `Start every shell command with cd '${repo.replaceAll("'", `'\\''`)}' && and give file tools full paths.` : "Read the files there by their full paths.";
  return (
    `The repository is in the directory ${JSON.stringify(repo)}. Your starting directory is an empty scratch folder, not the repository. ` +
    `${how} Every path mentioned below is relative to the repository.\n\n`
  );
}

export function createAntigravityAdapter(env: Env, avoid: readonly string[] = []): AgentAdapter {
  const program = labProgram(NAME, "antigravity", ANTIGRAVITY_BIN_VARIABLE, env, avoid, "agy");

  const signIn = rememberReady(async (): Promise<SignIn> => {
    if (!program.find()) return program.missing();
    const child = antigravityEnvironment(env);
    const version = (await askSignIn(program, ["--version"], child))?.stdout.trim() ?? "";
    if (tooOld(version)) return { state: "not_installed", reason: `${NAME} ${version.slice(0, 20)} is too old: ${OLDEST.join(".")} or later is needed; run "agy update"` };
    const allowKeys = allowsApiKeys(env);
    // Asked with the setting a run uses, so that a saved API key setup does not count as signed in.
    const status = await askSignIn(program, [...(allowKeys ? [] : ["--settings", JSON.stringify({ modelProvider: "" })]), "login", "--status"], child);
    const text = status ? `${status.stdout}\n${status.stderr}` : "";
    if (/not signed in/i.test(text)) return { state: "not_signed_in", reason: `${NAME} is not signed in; run "agy login"` };
    if (status?.code !== 0) return { state: "unknown", reason: `${NAME} did not say whether it is signed in` };
    const how = /signed in via ([^\r\n(]*)/i.exec(text)?.[1]?.trim();
    if (how && !allowKeys) return { state: "not_signed_in", reason: `${NAME} is signed in via ${how.slice(0, 60)}, not a subscription; ${HOW_TO_ALLOW}` };
    return { state: "ready" };
  });

  async function run(req: AgentRequest): Promise<AgentResult> {
    return withCall(NAME, program, env, req, async (call, folder) => {
      // agy also serves Claude and GPT models. This adapter answers for Google, so another lab's model would make a
      // check look independent when it is not.
      if (req.model && labOf(req.model) !== "google") return { status: "error", reason: `${NAME} is only used with Gemini models here, so that the checker's lab is known`, ms: 0 };
      const refused = refusal(await signIn());
      if (refused) return refused;
      const notes = ["antigravity CLI has not been run live by markscheme", "antigravity still loads your own rules, hooks and MCP servers from ~/.gemini"];
      if (req.tools === "none") notes.push("antigravity has no rule that turns its web search off");
      const saved = req.model ? undefined : await savedModel(env);
      const dropModel = saved !== undefined && labOf(saved) !== "google";
      if (dropModel) notes.push("your saved antigravity model is not a Gemini model, so the CLI's default was used");

      const settings = (tools: ToolLevel): Json => runSettings(tools, { allowKeys: allowsApiKeys(env), dropModel });
      const workspace = join(folder, "workspace");
      await mkdir(workspace, { mode: 0o700 });
      const where = { cwd: workspace, env: antigravityEnvironment(env) };
      const prompt = (req.tools === "none" ? "" : whereTheRepoIs(await realpath(req.cwd), req.tools !== "read")) + req.prompt;

      const first = await ask(call, antigravityArgs(req, settings(req.tools)), req.schema ? prompt + schemaInstruction(req.schema) : prompt, where);
      if ("result" in first) return first.result;
      if (first.denied.length > 0) notes.push(`antigravity was refused permission for ${first.denied.join(", ").slice(0, 200)}`);
      let { text, usage } = first;
      let json: unknown;
      if (req.schema) {
        let parsed = parseAnswer(text, req.schema);
        if (!parsed.ok) {
          const second = await ask(call, antigravityArgs(req, settings("none")), repairPrompt(text, parsed.reason, req.schema), where);
          if ("result" in second) return second.result;
          text = second.text;
          usage = addUsage(usage, second.usage);
          parsed = parseAnswer(text, req.schema);
          notes.push("the answer needed one repair call to match the schema");
        }
        if (!parsed.ok) return { status: "error", reason: `${NAME} did not answer as asked: ${parsed.reason}`, ms: Date.now() - call.started };
        json = parsed.value;
      }
      return {
        status: "ok",
        text,
        ...(req.schema ? { json } : {}),
        // The stream does not name the model it used.
        model: req.model ?? "antigravity-default",
        ms: Date.now() - call.started,
        ...(usage ? { usage } : {}),
        notes,
      };
    });
  }

  return { id: "antigravity", lab: "google", provenLive: false, signIn, run };
}
