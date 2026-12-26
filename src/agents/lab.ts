// Which lab a model or an agent belongs to, and which lab's app we are running inside. Used to pick a checker from a
// different lab than the builder. A name this does not know stays unknown, so no independence is claimed for it.

import type { Lab } from "./types.ts";

type Env = Record<string, string | undefined>;

const NAMES: readonly [Lab, RegExp][] = [
  ["anthropic", /claude|anthropic|\b(?:opus|sonnet|haiku|fable)\b/i],
  ["openai", /codex|openai|chatgpt|\bgpt|\bo[134](?:-mini|-pro)?\b/i],
  ["google", /gemini|google|gemma|antigravity|\bjules\b/i],
  ["other", /llama|mistral|mixtral|codestral|qwen|deepseek|grok|\bkimi\b|\bglm\b|cohere/i],
];

export function labOf(text: string | undefined): Lab | undefined {
  if (!text) return undefined;
  return NAMES.find(([, pattern]) => pattern.test(text))?.[0];
}

/** Variables each app sets for the commands it runs. */
const HOSTS: readonly [Lab, readonly string[]][] = [
  ["anthropic", ["CLAUDECODE"]],
  ["openai", ["CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CODEX_CI"]],
  ["google", ["GEMINI_CLI"]],
];

/** Undefined when no app, or more than one (one agent started inside another), has left its mark. */
export function detectHostLab(env: Env): Lab | undefined {
  const found = HOSTS.filter(([, names]) => names.some((name) => env[name]));
  return found.length === 1 ? found[0]![0] : undefined;
}
