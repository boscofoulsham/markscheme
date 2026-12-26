// The environment a checker process gets. Its shell commands inherit it, and those run text from the repo under
// check, so it is cut down: no paid API keys, no other secrets, only what the CLI needs to sign itself in.
//
// Limits: what a CLI needs to sign in, and a proxy address with a password in it, can still be read by commands the
// agent runs, as can the CLI's own credential files under HOME. This stops accidents, not a hostile repo.

import { agentEnvironment } from "../secrets.ts";

type Env = Record<string, string | undefined>;

/**
 * Variables that make a CLI bill an API or cloud account instead of the user's subscription. Removed unless
 * MARKSCHEME_ALLOW_API_KEYS=1.
 */
export const PAID_VARIABLES: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "CODEX_API_KEY",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "GOOGLE_GENAI_USE_VERTEXAI",
];

/** Without these a CLI behind a proxy cannot reach its own service. */
const PROXY_VARIABLES: readonly string[] = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];

export function allowsApiKeys(env: Env): boolean {
  return env.MARKSCHEME_ALLOW_API_KEYS === "1";
}

export function childEnvironment(env: Env, signInVariables: readonly string[] = []): NodeJS.ProcessEnv {
  const allow = allowsApiKeys(env);
  const passthrough = [...PROXY_VARIABLES, ...signInVariables, ...(allow ? PAID_VARIABLES : [])];
  const child = agentEnvironment(env as NodeJS.ProcessEnv, passthrough);
  if (!allow) for (const name of PAID_VARIABLES) delete child[name];
  // The stop hook exits at once when this is set, so a checker never checks itself.
  child.MARKSCHEME_CHECKING = "1";
  return child;
}
