import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { EnrichmentOutput } from "@/core/types";
import { requireEnv } from "@/env";
import { claudeCliJsonCall } from "@/llm/claude-cli";
import {
  effortConfig,
  MODEL_CALL_TIMEOUT_MS,
  providerForModel,
  thinkingConfig,
  type LlmSlotConfig,
} from "@/llm/model-config";
import { judgeOutputSchema, type JudgeOutput } from "./schemas";

export const JUDGE_SYSTEM_PROMPT = readFileSync(
  resolve(process.cwd(), "evals/enrichment/judge-system.md"),
  "utf8",
);

export function parseJudgeOutput(value: string | unknown): JudgeOutput {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  return judgeOutputSchema.parse(parsed);
}

export interface JudgeRequest {
  model: LlmSlotConfig;
  posting: {
    title: string;
    company: string;
    locations: string[];
    excerpt: string;
  };
  personaSummary: string;
  enrichmentOutput: EnrichmentOutput | null;
}

export interface JudgeResult {
  output: JudgeOutput | null;
  model: string;
  effort: LlmSlotConfig["effort"];
  tokensIn: number;
  tokensOut: number;
  providerCalls: 1;
  error?: string;
}

function judgeUserContent(request: JudgeRequest): string {
  return JSON.stringify(
    {
      posting: request.posting,
      personaSummary: request.personaSummary,
      enrichmentOutput: request.enrichmentOutput,
    },
    null,
    1,
  );
}

/**
 * One rubric-judge call. `claude-cli:*` models run through the local Claude
 * Code CLI (subscription, no key; JSON asked for in the prompt and validated
 * here); any other model name is the Anthropic API with schema-enforced
 * output. Never throws: a failure is returned as `error` so the case stays in
 * the denominator.
 */
export async function judgeEnrichment(request: JudgeRequest): Promise<JudgeResult> {
  const result: JudgeResult = {
    output: null,
    model: request.model.model,
    effort: request.model.effort,
    tokensIn: 0,
    tokensOut: 0,
    providerCalls: 1,
  };
  try {
    const provider = providerForModel(request.model.model);
    if (provider === "claude-cli") {
      const reply = await claudeCliJsonCall({
        system: JUDGE_SYSTEM_PROMPT,
        user: judgeUserContent(request),
        model: request.model.model,
        effort: request.model.effort,
        timeoutMs: MODEL_CALL_TIMEOUT_MS,
        // A CLI reply is prompted JSON, not schema-enforced output: tolerate an
        // extra key the judge volunteers rather than discarding the grades.
        schema: judgeOutputSchema.strip(),
      });
      result.tokensIn = reply.call.tokensIn + reply.call.cacheReadTokens + reply.call.cacheCreationTokens;
      result.tokensOut = reply.call.tokensOut;
      result.output = reply.output;
      if (!reply.output) result.error = `judge reply did not validate: ${reply.reason ?? "unknown reason"}`;
      return result;
    }
    if (provider !== "anthropic") {
      throw new Error(`the rubric judge supports claude-cli:* and Anthropic API models, not ${request.model.model}`);
    }
    const client = new Anthropic({
      apiKey: requireEnv("ANTHROPIC_API_KEY"),
      timeout: MODEL_CALL_TIMEOUT_MS,
      maxRetries: 0,
    });
    const response = await client.messages.parse({
      model: request.model.model,
      max_tokens: 2_000,
      ...thinkingConfig(request.model.model),
      system: JUDGE_SYSTEM_PROMPT,
      messages: [{ role: "user", content: judgeUserContent(request) }],
      output_config: {
        ...effortConfig(request.model),
        format: zodOutputFormat(judgeOutputSchema),
      },
    });
    result.tokensIn = response.usage.input_tokens;
    result.tokensOut = response.usage.output_tokens;
    result.output = response.parsed_output ? parseJudgeOutput(response.parsed_output) : null;
    if (!result.output) result.error = "judge returned no parsed output";
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  }
  return result;
}
