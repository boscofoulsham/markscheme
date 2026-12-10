// Judge factory: turns a spec string such as "anthropic:claude-haiku-5-5" into a Judge.
// Spec forms: "anthropic[:<model>]", "openai-compatible:<model>", "claude-cli[:<model>]", "mock[:<fixture.json>]", "none".
// env.MARKSCHEME_JUDGE, when set, wins over the spec passed in.

import type { Judge, JudgeRequest, JudgeResponse } from "../types.ts";
import { createAnthropicJudge, type Sleep } from "./anthropic.ts";
import { withCache } from "./cache.ts";
import { createClaudeCliJudge } from "./claude-cli.ts";
import { createMockJudge, loadMockFixture } from "./mock.ts";
import { createOpenAICompatibleJudge } from "./openai-compatible.ts";

export { buildSystemPrompt, escapeMaterial, wrapMaterial, parseJudgeOutput, validateAgainstSchema } from "./prompt.ts";
export { cacheKey, sha256, withCache } from "./cache.ts";
export { createAnthropicJudge } from "./anthropic.ts";
export { createOpenAICompatibleJudge } from "./openai-compatible.ts";
export { createClaudeCliJudge } from "./claude-cli.ts";
export { createMockJudge, loadMockFixture } from "./mock.ts";

/** Environment variable that overrides any configured judge spec. */
export const JUDGE_ENV_VAR = "MARKSCHEME_JUDGE";
export const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-5-5";

export interface CreateJudgeOptions {
  /** Directory for the disk cache. No caching when undefined. */
  cacheDir?: string;
  /** Injected fetch (tests). Defaults to the global fetch. */
  fetch?: typeof fetch;
  /**
   * Spec of a stronger judge asked once when the first answer's verdict is "unclear" or "unknown". Set from the
   * suite's judge.escalate_to or the --escalate-to flag (run, rejudge and copy). Not overridden by MARKSCHEME_JUDGE.
   */
  escalateTo?: string;
  /** Injected sleep for retry backoff (tests). */
  sleep?: Sleep;
  /** Per-request timeout in milliseconds. Default 60 s. */
  timeoutMs?: number;
}

type Env = Record<string, string | undefined>;

/** The spec that will be used: env.MARKSCHEME_JUDGE if set, otherwise the given spec. */
export function resolveJudgeSpec(spec: string | undefined, env: Env = process.env): string | undefined {
  const override = env[JUDGE_ENV_VAR]?.trim();
  if (override) return override;
  const trimmed = spec?.trim();
  return trimmed ? trimmed : undefined;
}

/** Split "provider:model" on the first colon only, so model ids like "llama3:8b" survive. */
export function parseJudgeSpec(spec: string): { provider: string; model?: string } {
  const i = spec.indexOf(":");
  if (i === -1) return { provider: spec.trim().toLowerCase() };
  const model = spec.slice(i + 1).trim();
  return { provider: spec.slice(0, i).trim().toLowerCase(), ...(model ? { model } : {}) };
}

/** A judge that is never available and always answers "skipped". */
export function skippedJudge(id: string, reason: string): Judge {
  return {
    id,
    available: () => false,
    unavailableReason: reason,
    async judge<T>(_req: JudgeRequest): Promise<JudgeResponse<T>> {
      return { status: "skipped", reason };
    },
  };
}

function verdictOf(output: unknown): unknown {
  return output && typeof output === "object" ? (output as Record<string, unknown>).verdict : undefined;
}

/**
 * Verdicts that mean the judge could not decide: "unclear" from the claims check (copy) and "unknown" from a
 * calibrated llm-rubric. A v1 rubric answer ({pass, score, reason}) has no such verdict, so it is never escalated.
 */
const UNDECIDED_VERDICTS: ReadonlySet<unknown> = new Set(["unclear", "unknown"]);

/**
 * Ask `escalation` once when `base` answers with an undecided verdict ("unclear" or "unknown"). If the escalation
 * judge is unavailable or does not answer ok, the original (undecided) answer is returned. The answer keeps the
 * model that gave it, so results show which judge decided. The returned judge keeps the base judge's id, so a
 * calibration gate checks the base judge: an escalated answer comes from a judge that calibration did not measure.
 */
export function withEscalation(base: Judge, escalation: Judge): Judge {
  return {
    id: base.id,
    available: () => base.available(),
    async judge<T>(req: JudgeRequest): Promise<JudgeResponse<T>> {
      const first = await base.judge<T>(req);
      if (first.status !== "ok" || !UNDECIDED_VERDICTS.has(verdictOf(first.output)) || !escalation.available()) return first;
      const second = await escalation.judge<T>(req);
      return second.status === "ok" ? second : first;
    },
  };
}

function createBaseJudge(spec: string | undefined, env: Env, opts: CreateJudgeOptions): Judge {
  if (spec === undefined || spec.toLowerCase() === "none") {
    return skippedJudge("none", "no judge configured");
  }
  const { provider, model } = parseJudgeSpec(spec);
  const transport = { fetch: opts.fetch, sleep: opts.sleep, timeoutMs: opts.timeoutMs };
  switch (provider) {
    case "anthropic": {
      const m = model ?? DEFAULT_ANTHROPIC_MODEL;
      const apiKey = env.ANTHROPIC_API_KEY?.trim();
      if (!apiKey) return skippedJudge(`anthropic:${m}`, "ANTHROPIC_API_KEY is not set");
      return createAnthropicJudge({ ...transport, apiKey, model: m, baseUrl: env.ANTHROPIC_BASE_URL?.trim() || undefined });
    }
    case "openai-compatible": {
      if (!model) {
        throw new Error('Judge spec "openai-compatible" needs a model, e.g. "openai-compatible:gpt-5-mini".');
      }
      const apiKey = env.OPENAI_API_KEY?.trim();
      if (!apiKey) {
        return skippedJudge(`openai-compatible:${model}`, "OPENAI_API_KEY is not set (any value works for local servers that ignore it)");
      }
      return createOpenAICompatibleJudge({ ...transport, apiKey, model, baseUrl: env.OPENAI_BASE_URL?.trim() || undefined });
    }
    case "claude-cli":
      return createClaudeCliJudge({ model, env, timeoutMs: opts.timeoutMs });
    case "mock":
      return model ? createMockJudge(loadMockFixture(model), `mock:${model}`) : createMockJudge();
    default:
      throw new Error(
        `Unknown judge provider "${provider}" in spec "${spec}". Use "anthropic:<model>", "openai-compatible:<model>", "claude-cli[:<model>]", "mock[:<fixture.json>]" or "none".`,
      );
  }
}

/** Cache scope: the judge id, plus the base URL when one is set, so different endpoints never share answers. */
function cacheScope(judge: Judge, env: Env): string {
  const provider = parseJudgeSpec(judge.id).provider;
  const baseUrl =
    provider === "anthropic" ? env.ANTHROPIC_BASE_URL?.trim() : provider === "openai-compatible" ? env.OPENAI_BASE_URL?.trim() : undefined;
  return baseUrl ? `${judge.id}@${baseUrl.replace(/\/+$/, "")}` : judge.id;
}

function cached(judge: Judge, env: Env, cacheDir: string | undefined): Judge {
  return withCache(judge, cacheDir, cacheScope(judge, env));
}

/**
 * Build a judge from a spec string. env.MARKSCHEME_JUDGE wins over `spec`. An undefined spec or a
 * missing API key gives a judge whose available() is false and whose judge() answers "skipped".
 * Throws for an unknown provider.
 */
export function createJudge(spec: string | undefined, env: Env = process.env, opts: CreateJudgeOptions = {}): Judge {
  const base = cached(createBaseJudge(resolveJudgeSpec(spec, env), env, opts), env, opts.cacheDir);
  if (!opts.escalateTo || !base.available()) return base;
  const escalation = cached(createBaseJudge(opts.escalateTo.trim(), env, opts), env, opts.cacheDir);
  return withEscalation(base, escalation);
}
