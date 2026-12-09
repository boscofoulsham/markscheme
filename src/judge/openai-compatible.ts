// Judge for any OpenAI-compatible /chat/completions endpoint (OpenAI, OpenRouter, vLLM, Ollama and so on).

import type { Judge, JudgeRequest, JudgeResponse, JudgeUsage } from "../types.ts";
import { postWithTemperatureFallback, resolveTransport, type TransportOptions } from "./anthropic.ts";
import { buildSystemPrompt, parseJudgeOutput, wrapMaterial } from "./prompt.ts";

export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

export interface OpenAICompatibleJudgeOptions extends TransportOptions {
  apiKey: string;
  model: string;
  /** Default https://api.openai.com/v1. The adapter appends /chat/completions. */
  baseUrl?: string;
}

interface ChatCompletion {
  choices?: Array<{ finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** response_format names must match ^[a-zA-Z0-9_-]{1,64}$. */
export function schemaName(rubricId: string): string {
  return rubricId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "judgement";
}

export function createOpenAICompatibleJudge(opts: OpenAICompatibleJudgeOptions): Judge {
  const base = (opts.baseUrl || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, "");
  const url = `${base}/chat/completions`;
  const transport = resolveTransport(opts, opts.apiKey);
  const model = opts.model;
  return {
    id: `openai-compatible:${model}`,
    available: () => true,
    async judge<T>(req: JudgeRequest): Promise<JudgeResponse<T>> {
      const body: Record<string, unknown> = {
        model,
        temperature: 0,
        messages: [
          { role: "system", content: buildSystemPrompt(req.rubric, req.schema) },
          { role: "user", content: wrapMaterial(req.input, req.inputEscaped === true) },
        ],
        response_format: {
          type: "json_schema",
          json_schema: { name: schemaName(req.rubricId), schema: req.schema, strict: true },
        },
        ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
      };
      const headers = { authorization: `Bearer ${opts.apiKey}`, "content-type": "application/json" };
      const res = await postWithTemperatureFallback(url, headers, body, transport);
      if (!res.ok) return { status: "error", reason: `openai-compatible: ${res.message}`, model };

      const completion = res.body as ChatCompletion;
      const choice = completion.choices?.[0];
      if (choice?.message?.refusal) return { status: "error", reason: "openai-compatible: the model refused to answer", model };
      if (choice?.finish_reason === "length") {
        return { status: "error", reason: "openai-compatible: answer was cut off at the token limit", model };
      }
      const text = choice?.message?.content;
      if (typeof text !== "string") return { status: "error", reason: "openai-compatible: response has no message content", model };
      const parsed = parseJudgeOutput(text, req.schema);
      if (!parsed.ok) return { status: "error", reason: `openai-compatible: ${parsed.reason}`, model };
      const usage: JudgeUsage | undefined = completion.usage
        ? { inputTokens: completion.usage.prompt_tokens ?? 0, outputTokens: completion.usage.completion_tokens ?? 0 }
        : undefined;
      return { status: "ok", output: parsed.value as T, model, cached: false, ...(usage ? { usage } : {}) };
    },
  };
}
