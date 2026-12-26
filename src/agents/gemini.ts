// Gemini CLI headless on the user's Google sign-in. The prompt goes in on stdin. It has no schema flag, so JSON is
// asked for in the prompt and parsed strictly, with one repair attempt.
//
// A headless run has to trust its working folder, and a trusted folder can set up hooks, MCP servers, environment
// variables and instructions. So gemini does not run in the repo under check: it runs in a fresh private folder
// whose own .gemini/ turns those off. To run commands, the agent is told where the repo is and changes into it from
// its shell, so nothing of the repo is loaded. (A system settings file would not do for the restrictions: gemini
// ignores one unless it is owned by root in folders nobody else can write.)
//
// Gemini documents that its file tools work only in the workspace, which here is the private folder and, for "read", the
// repo; that is gemini's own check, and what it does with symbolic links has not been tried.
//
// Limits: not run live in this project, as no sign-in was available. It has been run against a local stand-in for
// the API. "read" has no shell, so the repo is added with --include-directories and gemini then reads the repo's
// GEMINI.md as instructions. "run" needs approval mode yolo, which also allows edits, so cwd must be disposable.
// The user's own ~/.gemini/GEMINI.md is still read. It has no effort setting.

import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseAnswer, schemaInstruction } from "./answer.ts";
import { failure, refusal, rememberReady, spawnCall, withCall, type Call, type Env } from "./common.ts";
import { allowsApiKeys, childEnvironment, HOW_TO_ALLOW, isGateway } from "./env.ts";
import { labProgram } from "./program.ts";
import { NOT_FROM_A_CHECK } from "./outside.ts";
import { repairPrompt } from "./repair.ts";
import type { AgentAdapter, AgentRequest, AgentResult, AgentUsage, SignIn, ToolLevel } from "./types.ts";
import { GEMINI_BIN_VARIABLE } from "./variables.ts";

const NAME = "gemini CLI";
/** A name nothing has: an empty list could be read as "no restriction". */
const NONE = "markscheme-none";

export function geminiArgs(req: Pick<AgentRequest, "tools" | "model">, repo?: string): string[] {
  const mode: Record<ToolLevel, string> = { none: "plan", read: "plan", run: "yolo", write: "yolo" };
  const args = ["-o", "json", "--approval-mode", mode[req.tools], "--skip-trust", "-e", "none", "--allowed-mcp-server-names", NONE];
  if (repo !== undefined) args.push("--include-directories", repo);
  if (req.model) args.push("-m", req.model);
  return args;
}

/** Settings of the private folder gemini runs in. A folder's settings outrank the user's own. */
export const FOLDER_SETTINGS = {
  hooksConfig: { enabled: false },
  context: { loadMemoryFromIncludeDirectories: false },
  mcp: { allowed: [NONE], serverCommand: "" },
  tools: { sandbox: false, discoveryCommand: "", callCommand: "" },
  skills: { enabled: false },
};

type Settings = Record<string, unknown>;

const asObject = (value: unknown): Settings => (value && typeof value === "object" && !Array.isArray(value) ? (value as Settings) : {});

/** Gemini's settings files may have comments. Strings are matched first, so "//" inside one survives. */
function withoutComments(text: string): string {
  return text.replace(/("(?:\\.|[^"\\\n])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_all, quoted: string | undefined) => quoted ?? "");
}

async function readSettings(path: string): Promise<Settings | undefined> {
  try {
    return asObject(JSON.parse(withoutComments(await readFile(path, "utf8"))));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? {} : undefined;
  }
}

/** Only gemini's own settings: the rest of a home .env may be secrets the checker's shell has no need of. */
function googleLines(text: string): string {
  return text.split("\n").filter((line) => /^\s*(?:export\s+)?(?:GOOGLE|GEMINI)_[A-Z0-9_]*\s*=/.test(line)).map((line) => `${line}\n`).join("");
}

/** The Google lines of the .env file gemini would find in the user's home. */
async function ownEnvFile(env: Env): Promise<string> {
  const home = env.GEMINI_CLI_HOME || env.HOME || homedir();
  const own = [join(home, ".gemini", ".env"), join(home, ".env")].find((path) => existsSync(path));
  return googleLines(own ? await readFile(own, "utf8").catch(() => "") : "");
}

/** The setting that would send a check to a gateway or bill a key even with a Google sign-in, if there is one. */
async function billedBy(env: Env): Promise<string | undefined> {
  const file = await ownEnvFile(env);
  const valueOf = (name: string): string | undefined =>
    env[name] ?? new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*?)\\s*$`, "m").exec(file)?.[1]?.replace(/^(['"])(.*)\1$/, "$2");
  const gateway = ["GOOGLE_GEMINI_BASE_URL", "GOOGLE_VERTEX_BASE_URL", "CODE_ASSIST_ENDPOINT"].find((name) => isGateway(valueOf(name), ["googleapis.com"]));
  if (gateway) return gateway;
  return /(?:^|,)\s*(?:x-goog-api-key|authorization)\s*:/i.test(valueOf("GEMINI_CLI_CUSTOM_HEADERS") ?? "") ? "GEMINI_CLI_CUSTOM_HEADERS" : undefined;
}

/**
 * The private folder gemini runs in. gemini loads the first .env file it finds walking up from there, so one is put
 * in place: the Google lines of the user's own (which gemini would otherwise have reached), or an empty file.
 */
async function privateWorkspace(folder: string, env: Env, shell: boolean): Promise<string> {
  const workspace = join(folder, "workspace");
  await mkdir(join(workspace, ".gemini"), { recursive: true, mode: 0o700 });
  await writeFile(join(workspace, ".gemini", ".env"), await ownEnvFile(env), { mode: 0o600 });
  await writeFile(join(workspace, ".gemini", "settings.json"), JSON.stringify(shell ? { ...FOLDER_SETTINGS, tools: { ...FOLDER_SETTINGS.tools, exclude: NOT_FROM_A_CHECK.map((start) => `run_shell_command(${start})`) } } : FOLDER_SETTINGS), { mode: 0o600 });
  return workspace;
}

/** The agent starts in an empty folder, so it has to be told where the work is, and how to reach it. */
function whereTheRepoIs(repo: string, shell: boolean): string {
  const how = shell
    ? `Your file tools cannot reach it: use the shell, and start every command with cd '${repo.replaceAll("'", `'\\''`)}' &&`
    : "Read the files there.";
  return (
    `The repository is in the directory ${JSON.stringify(repo)}. Your starting directory is an empty scratch folder, not the repository. ` +
    `${how} Every path mentioned below is relative to the repository.\n\n`
  );
}

function geminiEnvironment(env: Env): NodeJS.ProcessEnv {
  const child = childEnvironment(env, allowsApiKeys(env) ? ["GOOGLE_APPLICATION_CREDENTIALS"] : []);
  if (!allowsApiKeys(env)) {
    // Set but empty, not absent: gemini fills in only absent variables from .env files.
    child.GEMINI_API_KEY = "";
    child.GOOGLE_API_KEY = "";
    child.GOOGLE_GENAI_USE_VERTEXAI = "false";
  }
  // --skip-trust alone takes effect after the settings have been read, which would leave the private folder's
  // restrictions out.
  child.GEMINI_CLI_TRUST_WORKSPACE = "true";
  child.GEMINI_SYSTEM_MD = "false";
  child.GEMINI_SANDBOX = "false";
  child.NO_BROWSER = "true";
  return child;
}

function authTypeFromEnvironment(env: Env): string | undefined {
  if (env.GOOGLE_GENAI_USE_GCA === "true") return "oauth-personal";
  if (env.GOOGLE_GENAI_USE_VERTEXAI === "true") return "vertex-ai";
  if (env.GOOGLE_GEMINI_BASE_URL) return "gateway";
  if (env.GEMINI_API_KEY) return "gemini-api-key";
  return undefined;
}

/** Reads gemini's own settings and credential files, so nothing is spent finding out. */
async function geminiSignIn(env: Env): Promise<SignIn> {
  const billed = allowsApiKeys(env) ? undefined : await billedBy(env);
  if (billed) return { state: "not_signed_in", reason: `${NAME} is set by ${billed} to use an account billed by use, not a subscription; ${HOW_TO_ALLOW}` };
  const folder = join(env.GEMINI_CLI_HOME || env.HOME || homedir(), ".gemini");
  const settings = await readSettings(join(folder, "settings.json"));
  if (!settings) return { state: "unknown", reason: `${NAME} settings.json could not be read` };
  const chosen = asObject(asObject(settings.security).auth).selectedType ?? settings.selectedAuthType;
  const type = typeof chosen === "string" ? chosen : authTypeFromEnvironment(env);
  const signedOut = (why: string): SignIn => ({ state: "not_signed_in", reason: why });
  if (!type) return signedOut(`${NAME} is not signed in; run "gemini" once and choose Sign in with Google`);
  if (type === "oauth-personal") {
    if (existsSync(join(folder, "oauth_creds.json")) || existsSync(join(folder, "gemini-credentials.json"))) return { state: "ready" };
    const accounts = await readSettings(join(folder, "google_accounts.json"));
    if (accounts?.active) return { state: "unknown", reason: `${NAME} names a Google account but keeps no credential file; it may be in the system keychain` };
    return signedOut(`${NAME} is not signed in; run "gemini" once and choose Sign in with Google`);
  }
  if (type === "cloud-shell") return { state: "unknown", reason: `${NAME} uses Cloud Shell sign-in, which cannot be checked` };
  if (!allowsApiKeys(env)) return signedOut(`${NAME} is set to use an API key or cloud project, not a subscription; ${HOW_TO_ALLOW}`);
  if (type === "gemini-api-key" && env.GEMINI_API_KEY) return { state: "ready" };
  return { state: "unknown", reason: `${NAME} uses ${type.slice(0, 40)}, which cannot be checked without a call` };
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

interface Stats {
  usage?: AgentUsage;
  model?: string;
}

/** Sums every model's tokens (gemini may use a small one to route) and names the one that did the main work. */
export function readStats(stats: unknown): Stats {
  const models = Object.entries(asObject(asObject(stats).models));
  if (models.length === 0) return {};
  const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  const ranked: { name: string; main: boolean; output: number }[] = [];
  for (const [name, model] of models) {
    const tokens = asObject(asObject(model).tokens);
    const output = count(tokens.candidates) + count(tokens.thoughts);
    usage.inputTokens += count(tokens.prompt);
    usage.outputTokens += output;
    usage.cachedInputTokens += count(tokens.cached);
    ranked.push({ name, main: "main" in asObject(asObject(model).roles), output });
  }
  ranked.sort((a, b) => Number(b.main) - Number(a.main) || b.output - a.output);
  return { usage, model: ranked[0]!.name };
}

/** The CLI's JSON, which on failure goes to stderr after any log lines. */
function jsonReport(text: string): Settings | undefined {
  for (let at = text.indexOf("{"); at !== -1; at = text.indexOf("\n{", at + 1)) {
    try {
      return asObject(JSON.parse(text.slice(at).trim()));
    } catch {
      // Not the start of the report; try the next line that begins with "{".
    }
  }
  return undefined;
}

type Reply = { text: string; stats: Stats } | { result: AgentResult };

interface Where {
  workspace: string;
  /** Left out of a call that needs no files. */
  repo?: string;
  env: NodeJS.ProcessEnv;
}

async function ask(call: Call, req: Pick<AgentRequest, "tools" | "model">, prompt: string, where: Where): Promise<Reply> {
  const ran = await spawnCall(call, geminiArgs(req, where.repo), { cwd: where.workspace, env: where.env, stdin: prompt });
  if ("result" in ran) return ran;
  const { code, stdout, stderr } = ran.exit;
  const ms = Date.now() - call.started;
  const report = jsonReport(stdout) ?? (code === 0 ? undefined : jsonReport(stderr));
  const error = asObject(report?.error);
  const text = typeof report?.response === "string" ? report.response : "";
  if (code !== 0 || (error.message !== undefined && !text)) {
    const message = typeof error.message === "string" ? error.message : stderr.slice(-2000) || `exit code ${code}`;
    // 41 is gemini's own exit code for a sign-in failure.
    return { result: failure(NAME, message, call.env, ms, code === 41 ? 401 : undefined) };
  }
  if (!report) return { result: { status: "error", reason: `${NAME} output was not valid JSON`, ms } };
  if (!text.trim()) return { result: { status: "error", reason: `${NAME} gave no answer`, ms } };
  return { text, stats: readStats(report.stats) };
}

function addUsage(a: AgentUsage | undefined, b: AgentUsage | undefined): AgentUsage | undefined {
  if (!a || !b) return a ?? b;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedInputTokens: (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0),
  };
}

export function createGeminiAdapter(env: Env, avoid: readonly string[] = []): AgentAdapter {
  const program = labProgram(NAME, "gemini", GEMINI_BIN_VARIABLE, env, avoid);
  const signIn = rememberReady(async () => (program.find() ? geminiSignIn(env) : program.missing()));

  async function run(req: AgentRequest): Promise<AgentResult> {
    return withCall(NAME, program, env, req, async (call, folder) => {
      const refused = refusal(await signIn());
      if (refused) return refused;
      const notes = ["gemini CLI has not been run live by markscheme"];
      if (req.effort) notes.push("gemini CLI has no effort setting, so the effort level was not applied");
      if (req.tools === "none") notes.push("gemini cannot turn its tools off, so it ran in plan (read-only) mode with no files added");
      if (req.tools === "run") notes.push("gemini needs approval mode yolo to run commands, which also allows edits to the copy");

      const repo = req.tools === "none" ? undefined : await realpath(req.cwd);
      // Only a run with no shell needs the folder added to what gemini's file tools may read.
      const included = req.tools === "read" ? repo : undefined;
      // gemini splits this argument at commas.
      if (included?.includes(",")) return { status: "error", reason: `${NAME} cannot be given a folder with a comma in its path`, ms: 0 };
      if (included) notes.push("gemini reads the repo's GEMINI.md as instructions in read mode");
      const where: Where = { workspace: await privateWorkspace(folder, env, req.tools === "run" || req.tools === "write"), env: geminiEnvironment(env), ...(included ? { repo: included } : {}) };
      const prompt = (repo === undefined ? "" : whereTheRepoIs(repo, req.tools !== "read")) + req.prompt;

      const first = await ask(call, req, req.schema ? prompt + schemaInstruction(req.schema) : prompt, where);
      if ("result" in first) return first.result;
      const { stats } = first;
      let { text } = first;
      let usage = stats.usage;
      let json: unknown;
      if (req.schema) {
        let parsed = parseAnswer(text, req.schema);
        if (!parsed.ok) {
          const second = await ask(call, { tools: "none", model: req.model }, repairPrompt(text, parsed.reason, req.schema), { workspace: where.workspace, env: where.env });
          if ("result" in second) return second.result;
          text = second.text;
          usage = addUsage(usage, second.stats.usage);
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
        model: stats.model ?? req.model ?? "gemini-default",
        ms: Date.now() - call.started,
        ...(usage ? { usage } : {}),
        notes,
      };
    });
  }

  return { id: "gemini", lab: "google", provenLive: false, signIn, run };
}
