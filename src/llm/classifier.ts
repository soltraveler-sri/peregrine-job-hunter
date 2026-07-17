import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { requireEnv } from "@/env";
import type { ClassifierVerdict, ClassifyFn } from "@/core/normalize";
import { recordUsage, tryConsume } from "./caps";
import OpenAI from "openai";
import { openAiStructuredCall } from "@/llm/openai";
import { effortConfig, providerForModel, resolveLlmConfig } from "@/llm/model-config";

/**
 * Haiku classifier fallback (DESIGN.md §6 stage 3). Called only when rules
 * are inconclusive; subject to the daily classifier cap. Structured outputs
 * guarantee schema-valid JSON; the result is still Zod-parsed (the parse
 * helper does this) with one retry, then `null` → caller falls back to
 * unknown/low-confidence.
 */

// Resolved via env -> default (LLM_CLASSIFIER_MODEL / LLM_CLASSIFIER_EFFORT).
const CLASSIFIER_CONFIG = resolveLlmConfig().classifier;
export const CLASSIFIER_MODEL = CLASSIFIER_CONFIG.model;

const verdictSchema = z.object({
  workplaceType: z.enum(["remote", "hybrid", "onsite", "unknown"]),
  usEligible: z
    .boolean()
    .describe("true if a candidate living in the United States can hold this job"),
  states: z
    .array(z.string())
    .describe(
      "Two-letter US state codes where the job can be performed for hybrid/onsite roles; empty for remote-anywhere-in-US or non-US",
    ),
  confidence: z.number().min(0).max(1),
});

const SYSTEM_PROMPT = `You classify job postings by workplace arrangement and US work-location eligibility. You receive the job title, the raw location strings from the job board, and an excerpt of the description.

Rules:
- workplaceType: "remote" if the role can be done fully remotely (even if offices exist); "hybrid" if it requires some days in an office; "onsite" if fully in-office; "unknown" only if genuinely undeterminable.
- usEligible: whether someone living in the US can hold the role. "Remote - EMEA" or a single non-US office means false.
- states: for hybrid/onsite roles, the two-letter codes of US states where the office(s) are. Leave empty for US-wide remote or non-US roles.
- confidence: your honest certainty from 0 to 1. Use values below 0.4 when the posting is truly ambiguous.

Judge only from the provided text. Do not guess a US state from the company's reputation.`;

export interface ClassifierStats {
  calls: number;
  capExceeded: number;
  failures: number;
  tokensIn: number;
  tokensOut: number;
}

export function createClassifier(): { classify: ClassifyFn; stats: ClassifierStats } {
  const provider = providerForModel(CLASSIFIER_MODEL);
  const client =
    provider === "anthropic"
      ? new Anthropic({
          apiKey: requireEnv("ANTHROPIC_API_KEY"),
          timeout: 30_000,
          maxRetries: 1,
        })
      : null;

  const stats: ClassifierStats = {
    calls: 0,
    capExceeded: 0,
    failures: 0,
    tokensIn: 0,
    tokensOut: 0,
  };

  async function callOnce(userContent: string): Promise<ClassifierVerdict | null> {
    if (provider === "openai") {
      const call = await openAiStructuredCall(
        {
          model: CLASSIFIER_MODEL,
          effort: CLASSIFIER_CONFIG.effort,
          system: [SYSTEM_PROMPT],
          messages: [{ role: "user", content: userContent }],
          schema: verdictSchema,
          schemaName: "classifier_verdict",
          maxOutputTokens: 16_000,
        },
        { timeoutMs: 30_000 },
      );
      if (call.truncated) {
        console.error("classifier truncated at max tokens — investigate, this should be impossible");
      }
      stats.tokensIn += call.tokensIn;
      stats.tokensOut += call.tokensOut;
      await recordUsage("classifier", CLASSIFIER_MODEL, call.tokensIn, call.tokensOut);
      return call.output ?? null;
    }

    const classifierEffort = effortConfig(CLASSIFIER_CONFIG);
    const response = await client!.messages.parse({
      model: CLASSIFIER_MODEL,
      ...(classifierEffort.effort ? { output_config: classifierEffort } : {}),
      // ~50-token output contract; ceiling set far beyond need so
      // truncation can't silently degrade classifications.
      max_tokens: 16_000,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: userContent }],
      output_config: { format: zodOutputFormat(verdictSchema) },
    });
    if (response.stop_reason === "max_tokens") {
      console.error("classifier truncated at max_tokens — investigate, this should be impossible");
    }
    stats.tokensIn += response.usage.input_tokens;
    stats.tokensOut += response.usage.output_tokens;
    await recordUsage(
      "classifier",
      CLASSIFIER_MODEL,
      response.usage.input_tokens,
      response.usage.output_tokens,
    );
    return response.parsed_output ?? null;
  }

  const classify: ClassifyFn = async (input) => {
    const consume = await tryConsume("classifier");
    if (!consume.allowed) {
      stats.capExceeded += 1;
      return null;
    }
    stats.calls += 1;

    const userContent = JSON.stringify({
      title: input.title,
      locations: input.locations,
      description: input.descriptionText.slice(0, 1500),
    });

    try {
      const first = await callOnce(userContent);
      if (first) return first;
      const second = await callOnce(userContent); // one retry on parse failure
      if (second) return second;
      stats.failures += 1;
      return null;
    } catch (error) {
      stats.failures += 1;
      if (error instanceof Anthropic.APIError || error instanceof OpenAI.APIError) {
        console.error(`classifier API error ${error.status}: ${error.message}`);
        return null;
      }
      console.error(
        `classifier error: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  };

  return { classify, stats };
}
