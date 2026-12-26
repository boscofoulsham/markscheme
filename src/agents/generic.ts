// Any other agent CLI, run from a command the user wrote (see config.ts): prompt on stdin, answer on stdout.
//
// Placeholders: {model}, {effort}, {tools} and {cwd}. An argument with a placeholder that has no value is left out,
// so write "--model={model}" as one argument. No shell is used.
//
// Limits: markscheme cannot enforce a tool level on a program it does not know; it passes the level in {tools} and
// MARKSCHEME_TOOLS. It reports no token counts and has no sign-in check.

import { parseAnswer, schemaInstruction, type Schema } from "./answer.ts";
import { clip, refusal, spawnCall, withCall, type Call, type Env } from "./common.ts";
import { loadUserConfig } from "./config.ts";
import { childEnvironment } from "./env.ts";
import { programNamed } from "./program.ts";
import { repairPrompt } from "./repair.ts";
import type { AgentAdapter, AgentRequest, AgentResult, SignIn } from "./types.ts";

const NAME = "the generic command";
const NOT_CONFIGURED = "no generic command is configured";

export interface GenericAdapter extends AgentAdapter {
  /** False when the config does not say whose model the command runs. */
  readonly labKnown: boolean;
}

export function fillCommand(command: readonly string[], values: Record<string, string | undefined>): string[] {
  return command.slice(1).flatMap((arg) => {
    let missing = false;
    const filled = arg.replace(/\{(model|effort|tools|cwd)\}/g, (_all, name: string) => {
      const value = values[name];
      if (value === undefined) missing = true;
      return value ?? "";
    });
    return missing ? [] : [filled];
  });
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

async function ask(call: Call, args: string[], env: NodeJS.ProcessEnv, prompt: string): Promise<{ text: string } | { result: AgentResult }> {
  const ran = await spawnCall(call, args, { env, stdin: prompt });
  if ("result" in ran) return ran;
  const { code, stdout, stderr } = ran.exit;
  const ms = Date.now() - call.started;
  if (code !== 0) return { result: { status: "error", reason: `${NAME} failed: ${clip(stderr.trim() || stdout.slice(-500) || `exit code ${code}`, call.env)}`, ms } };
  const text = stdout.replace(ANSI, "").trim();
  if (!text) return { result: { status: "error", reason: `${NAME} gave no answer${stderr ? `: ${clip(stderr, call.env)}` : ""}`, ms } };
  return { text };
}

export function createGenericAdapter(env: Env, avoid: readonly string[] = []): GenericAdapter {
  const config = loadUserConfig(env);
  const generic = config.generic;
  const program = programNamed(NAME, generic?.command[0] ?? "", env, avoid);

  async function signIn(): Promise<SignIn> {
    if (!generic) return { state: "not_installed", reason: config.error ?? NOT_CONFIGURED };
    if (!program.find()) return program.missing();
    return { state: "ready" };
  }

  async function run(req: AgentRequest): Promise<AgentResult> {
    if (!generic) return { status: "skipped", reason: config.error ?? NOT_CONFIGURED };
    return withCall(NAME, program, env, req, async (call) => {
      const refused = refusal(await signIn());
      if (refused) return refused;
      const args = fillCommand(generic.command, { model: req.model, effort: req.effort, tools: req.tools, cwd: req.cwd });
      const child = childEnvironment(env, generic.passEnv);
      child.MARKSCHEME_TOOLS = req.tools;
      const notes = [`markscheme cannot enforce the tool level "${req.tools}" on a generic command`];
      if (req.effort && !generic.command.some((arg) => arg.includes("{effort}"))) notes.push("the generic command takes no effort level");
      if (req.model && !generic.command.some((arg) => arg.includes("{model}"))) notes.push("the generic command takes no model name");

      const schema = req.schema as Schema | undefined;
      const first = await ask(call, args, child, schema ? req.prompt + schemaInstruction(schema) : req.prompt);
      if ("result" in first) return first.result;
      let text = first.text;
      let json: unknown;
      if (schema) {
        let parsed = parseAnswer(text, schema);
        if (!parsed.ok) {
          const second = await ask(call, args, child, repairPrompt(text, parsed.reason, schema));
          if ("result" in second) return second.result;
          text = second.text;
          parsed = parseAnswer(text, schema);
          notes.push("the answer needed one repair call to match the schema");
        }
        if (!parsed.ok) return { status: "error", reason: `${NAME} did not answer as asked: ${parsed.reason}`, ms: Date.now() - call.started };
        json = parsed.value;
      }
      return {
        status: "ok",
        text,
        ...(schema ? { json } : {}),
        model: (generic.command.some((arg) => arg.includes("{model}")) ? req.model : undefined) ?? "generic-default",
        ms: Date.now() - call.started,
        notes,
      };
    });
  }

  return { id: "generic", lab: generic?.lab ?? "other", labKnown: generic?.lab !== undefined, provenLive: false, signIn, run };
}
