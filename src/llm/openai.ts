import OpenAI from "openai";
import { zodResponseFormat } from "openai/helpers/zod";
import type { z } from "zod";
import { requireEnv } from "@/env";
import { openAiReasoningEffort, type LlmEffort } from "@/llm/model-config";

/**
 * OpenAI sibling of the Anthropic structured/text call paths. Providers are
 * selected per model name (model-config.providerForModel); the Anthropic
 * code paths are untouched, and every call site branches to these helpers
 * when an LLM_*_MODEL slot names a `gpt-*` model (e.g. gpt-5.6-terra,
 * gpt-5.6-luna). Contract parity with the Anthropic paths:
 *  - structured output is schema-enforced (zodResponseFormat) and the parsed
 *    object is returned, or null on a parse miss (caller owns retries);
 *  - truncation is loud, never silent (repo LLM policy);
 *  - token usage is reported so caps/ledger accounting stays uniform.
 */

export interface OpenAiCallOptions {
  /** Injectable for tests; defaults to a client bound to OPENAI_API_KEY. */
  client?: OpenAI;
  timeoutMs?: number;
  maxRetries?: number;
}

export function createOpenAiClient(options?: OpenAiCallOptions): OpenAI {
  return (
    options?.client ??
    new OpenAI({
      apiKey: requireEnv("OPENAI_API_KEY"),
      timeout: options?.timeoutMs ?? 60_000,
      maxRetries: options?.maxRetries ?? 1,
    })
  );
}

export interface OpenAiMessage {
  role: "user" | "assistant";
  content: string;
}

export interface OpenAiStructuredRequest<T> {
  model: string;
  effort: LlmEffort | null;
  /** Ordered system blocks; joined for OpenAI (Anthropic uses them for caching). */
  system: string[];
  messages: OpenAiMessage[];
  schema: z.ZodType<T>;
  schemaName: string;
  maxOutputTokens: number;
  /**
   * Stable key improving OpenAI prompt-cache routing across requests that share
   * a long static prefix (the joined system blocks). Caching itself is
   * automatic for prompts ≥1024 tokens with static-content-first ordering
   * (which these calls use); the key just pins consistent cache routing.
   */
  promptCacheKey?: string;
}

export interface OpenAiCallResult<T> {
  output: T | null;
  tokensIn: number;
  tokensOut: number;
  /** Prompt tokens served from cache (already included in tokensIn). */
  cachedTokens: number;
  /** Subset of tokensIn written to cache; undefined when the provider omits it. */
  cacheWriteTokens?: number;
  truncated: boolean;
}

export async function openAiStructuredCall<T>(
  request: OpenAiStructuredRequest<T>,
  options?: OpenAiCallOptions,
): Promise<OpenAiCallResult<T>> {
  const client = createOpenAiClient(options);
  const effort = openAiReasoningEffort(request.effort);
  const response = await client.chat.completions.parse({
    model: request.model,
    max_completion_tokens: request.maxOutputTokens,
    ...(effort ? { reasoning_effort: effort } : {}),
    ...(request.promptCacheKey ? { prompt_cache_key: request.promptCacheKey } : {}),
    messages: [
      { role: "system" as const, content: request.system.join("\n\n") },
      ...request.messages,
    ],
    response_format: zodResponseFormat(request.schema, request.schemaName),
  });
  const choice = response.choices[0];
  const truncated = choice?.finish_reason === "length";
  if (truncated) {
    console.error(
      `openai structured call (${request.model}) truncated at ${request.maxOutputTokens} tokens — refusing partial output`,
    );
  }
  return {
    output: truncated ? null : ((choice?.message.parsed as T | null) ?? null),
    tokensIn: response.usage?.prompt_tokens ?? 0,
    tokensOut: response.usage?.completion_tokens ?? 0,
    cachedTokens: response.usage?.prompt_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens: response.usage?.prompt_tokens_details?.cache_write_tokens,
    truncated,
  };
}

export interface OpenAiTextRequest {
  model: string;
  effort: LlmEffort | null;
  system: string[];
  messages: OpenAiMessage[];
  maxOutputTokens: number;
}

export async function openAiTextCall(
  request: OpenAiTextRequest,
  options?: OpenAiCallOptions,
): Promise<OpenAiCallResult<string>> {
  const client = createOpenAiClient(options);
  const effort = openAiReasoningEffort(request.effort);
  const response = await client.chat.completions.create({
    model: request.model,
    max_completion_tokens: request.maxOutputTokens,
    ...(effort ? { reasoning_effort: effort } : {}),
    messages: [
      { role: "system" as const, content: request.system.join("\n\n") },
      ...request.messages,
    ],
  });
  const choice = response.choices[0];
  const truncated = choice?.finish_reason === "length";
  if (truncated) {
    console.error(
      `openai text call (${request.model}) truncated at ${request.maxOutputTokens} tokens`,
    );
  }
  return {
    output: choice?.message.content ?? null,
    tokensIn: response.usage?.prompt_tokens ?? 0,
    tokensOut: response.usage?.completion_tokens ?? 0,
    cachedTokens: response.usage?.prompt_tokens_details?.cached_tokens ?? 0,
    truncated,
  };
}
