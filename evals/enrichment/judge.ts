import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { EnrichmentOutput } from "@/core/types";
import { requireEnv } from "@/env";
import { effortConfig, type LlmSlotConfig } from "@/llm/model-config";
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
    const client = new Anthropic({
      apiKey: requireEnv("ANTHROPIC_API_KEY"),
      timeout: 60_000,
      maxRetries: 0,
    });
    const response = await client.messages.parse({
      model: request.model.model,
      max_tokens: 2_000,
      thinking: { type: "adaptive" },
      system: JUDGE_SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: JSON.stringify(
            {
              posting: request.posting,
              personaSummary: request.personaSummary,
              enrichmentOutput: request.enrichmentOutput,
            },
            null,
            1,
          ),
        },
      ],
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
