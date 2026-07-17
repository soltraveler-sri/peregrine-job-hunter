import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { requireEnv } from "@/env";
import {
  effortConfig,
  openAiReasoningEffort,
  providerForModel,
  thinkingConfig,
  type LlmEffort,
} from "@/llm/model-config";

/**
 * Provider-agnostic streaming chat for conversational features (the letter
 * workspace). Both providers honor the same contract:
 *  - `system` is an ordered list of blocks, STABLE PREFIX FIRST: on Anthropic
 *    the last block gets cache_control so the stable prefix is prompt-cached
 *    across turns (the enrichment pattern); OpenAI receives them joined.
 *  - tokens stream through `onToken` as they arrive; the resolved result
 *    carries the full text plus real usage for llm_usage accounting.
 *  - truncation is loud, never silent (repo LLM policy).
 */

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ChatRequest {
  model: string;
  effort: LlmEffort | null;
  system: string[];
  messages: ChatMessage[];
  maxOutputTokens: number;
}

export interface ChatResult {
  text: string;
  tokensIn: number;
  tokensOut: number;
  truncated: boolean;
}

export interface ChatOptions {
  onToken?: (token: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Injectable for tests. */
  anthropicClient?: Anthropic;
  openAiClient?: OpenAI;
}

export async function streamChat(
  request: ChatRequest,
  options: ChatOptions = {},
): Promise<ChatResult> {
  return providerForModel(request.model) === "openai"
    ? streamOpenAi(request, options)
    : streamAnthropic(request, options);
}

async function streamAnthropic(request: ChatRequest, options: ChatOptions): Promise<ChatResult> {
  const client =
    options.anthropicClient ??
    new Anthropic({
      apiKey: requireEnv("ANTHROPIC_API_KEY"),
      timeout: options.timeoutMs ?? 120_000,
      maxRetries: 1,
    });
  const system = request.system.map((text, index) => ({
    type: "text" as const,
    text,
    ...(index === request.system.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}),
  }));
  const stream = client.messages.stream(
    {
      model: request.model,
      max_tokens: request.maxOutputTokens,
      ...thinkingConfig(request.model),
      output_config: { ...effortConfig({ model: request.model, effort: request.effort }) },
      system,
      messages: request.messages,
    },
    { signal: options.signal },
  );
  if (options.onToken) stream.on("text", options.onToken);
  const final = await stream.finalMessage();
  const truncated = final.stop_reason === "max_tokens";
  if (truncated) {
    console.error(`chat (${request.model}) truncated at ${request.maxOutputTokens} tokens`);
  }
  const text = final.content
    .filter((block): block is Anthropic.TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("");
  return {
    text,
    tokensIn: final.usage.input_tokens,
    tokensOut: final.usage.output_tokens,
    truncated,
  };
}

async function streamOpenAi(request: ChatRequest, options: ChatOptions): Promise<ChatResult> {
  const client =
    options.openAiClient ??
    new OpenAI({
      apiKey: requireEnv("OPENAI_API_KEY"),
      timeout: options.timeoutMs ?? 120_000,
      maxRetries: 1,
    });
  const effort = openAiReasoningEffort(request.effort);
  const stream = await client.chat.completions.create(
    {
      model: request.model,
      max_completion_tokens: request.maxOutputTokens,
      ...(effort ? { reasoning_effort: effort } : {}),
      messages: [
        { role: "system" as const, content: request.system.join("\n\n") },
        ...request.messages,
      ],
      stream: true,
      stream_options: { include_usage: true },
    },
    { signal: options.signal },
  );
  let text = "";
  let tokensIn = 0;
  let tokensOut = 0;
  let truncated = false;
  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta?.content;
    if (delta) {
      text += delta;
      options.onToken?.(delta);
    }
    if (chunk.choices[0]?.finish_reason === "length") truncated = true;
    if (chunk.usage) {
      tokensIn = chunk.usage.prompt_tokens ?? 0;
      tokensOut = chunk.usage.completion_tokens ?? 0;
    }
  }
  if (truncated) {
    console.error(`chat (${request.model}) truncated at ${request.maxOutputTokens} tokens`);
  }
  return { text, tokensIn, tokensOut, truncated };
}
