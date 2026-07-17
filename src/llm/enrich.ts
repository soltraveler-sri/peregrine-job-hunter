import { readFileSync } from "node:fs";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { openAiStructuredCall } from "@/llm/openai";
import {
  effortConfig,
  providerForModel,
  resolveLlmConfig,
  thinkingConfig,
  type LlmEffort,
} from "@/llm/model-config";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { requireEnv } from "@/env";
import type { EnrichmentOutput, LocationEligibility, WorkplaceType } from "@/core/types";
import type { ReadyProfile } from "./profile";

/**
 * Enrichment (DESIGN.md §8, PR-4): scores a rule-passing job against the
 * operator profile and extracts the factual signals the deterministic router
 * uses (score, rationale, flags, minPmYearsRequired, companyScale).
 *
 * Pure function of (job, company, profile, policy-flags) — no DB access, so
 * replay/eval reuse it directly (PR-4 guardrail). Caps and persistence live
 * in the caller (enrichment-hook).
 */

const SYSTEM_PROMPT = readFileSync(
  join(process.cwd(), "src/llm/prompts/enrich-system.md"),
  "utf8",
);

export interface EnrichmentJobInput {
  title: string;
  locations: string[];
  workplaceType: WorkplaceType;
  locationEligibility: LocationEligibility;
  compMin?: number | null;
  compMax?: number | null;
  compCurrency?: string | null;
  descriptionHtml: string;
}

export interface EnrichmentCompanyInput {
  name: string;
  tier: string;
  industryTags: string[];
  stage: string | null;
  notes: string | null;
}

export interface EnrichmentRequest {
  job: EnrichmentJobInput;
  company: EnrichmentCompanyInput;
  flags: string[];
  profile: ReadyProfile;
  model: string;
  /**
   * Optional per-call reasoning effort. Omitted preserves the deployment's
   * resolved enrichment-slot effort; null deliberately uses provider default.
   */
  effort?: LlmEffort | null;
  /** Production retries one structured-output parse failure; evals can expose it. */
  retryOnParseFailure?: boolean;
  /** Production permits one SDK transport retry; evals set zero for exact call math. */
  providerMaxRetries?: number;
  /** Optional authoritative calibration layered after the candidate profile. */
  scoringDirectives?: string;
}

export interface EnrichmentResult {
  output: EnrichmentOutput | null; // null → parse failed twice (enrichment_failed)
  model: string;
  tokensIn: number;
  tokensOut: number;
  providerCalls: number;
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const DESCRIPTION_BUDGET_CHARS = 6000;

export interface EnrichmentSystemBlock {
  type: "text";
  text: string;
  cache_control?: { type: "ephemeral" };
}

export function buildEnrichmentSystemBlocks(
  profileMarkdown: string,
  scoringDirectives?: string,
): EnrichmentSystemBlock[] {
  const blocks: EnrichmentSystemBlock[] = [
    { type: "text", text: SYSTEM_PROMPT },
    { type: "text", text: `# Operator profile\n\n${profileMarkdown}` },
  ];
  const directives = scoringDirectives?.trim();
  if (directives) {
    blocks.push({
      type: "text",
      text:
        `## Operator scoring directives (authoritative for calibration)\n\n${directives}` +
        "\n\n## End operator scoring directives",
    });
  }
  // Stable across every job in a run — cache through the last system block.
  blocks[blocks.length - 1].cache_control = { type: "ephemeral" };
  return blocks;
}

export async function enrichJob(request: EnrichmentRequest): Promise<EnrichmentResult> {
  const outputSchema = z.object({
    score: z.number().int().min(1).max(10),
    rationale: z.string().min(1),
    flags: z.array(z.string()),
    // Factual: lower bound (years) of any formal PM-experience requirement, else
    // null. Drives the deterministic escalation of accessible PM roles.
    minPmYearsRequired: z.number().int().min(0).nullable(),
    // Company scale ("startup" = small/early-stage) — with minPmYearsRequired,
    // drives the deterministic seniority routing gate (routing.ts).
    companyScale: z.enum(["startup", "midsize", "large", "unknown"]),
  });

  const provider = providerForModel(request.model);
  // Lazy per-provider client: only the configured provider's key is required.
  const anthropicClient =
    provider === "anthropic"
      ? new Anthropic({
          apiKey: requireEnv("ANTHROPIC_API_KEY"),
          timeout: 60_000,
          maxRetries: request.providerMaxRetries ?? 1,
        })
      : null;

  const userContent = JSON.stringify(
    {
      job: {
        title: request.job.title,
        locations: request.job.locations,
        workplaceType: request.job.workplaceType,
        locationEligibility: request.job.locationEligibility,
        compensation:
          request.job.compMin || request.job.compMax
            ? {
                min: request.job.compMin ?? null,
                max: request.job.compMax ?? null,
                currency: request.job.compCurrency ?? null,
              }
            : null,
        description: stripTags(request.job.descriptionHtml).slice(0, DESCRIPTION_BUDGET_CHARS),
      },
      company: request.company,
      pipelineFlags: request.flags,
    },
    null,
    1,
  );

  const result: EnrichmentResult = {
    output: null,
    model: request.model,
    tokensIn: 0,
    tokensOut: 0,
    providerCalls: 0,
  };

  const callOnce = async (): Promise<EnrichmentOutput | null> => {
    result.providerCalls += 1;
    const resolvedEnrichment = resolveLlmConfig().enrichment;
    const effort = request.effort === undefined ? resolvedEnrichment.effort : request.effort;

    if (provider === "openai") {
      const systemBlocks = buildEnrichmentSystemBlocks(
        request.profile.markdown,
        request.scoringDirectives,
      ).map((block) => block.text);
      const call = await openAiStructuredCall(
        {
          model: request.model,
          effort,
          system: systemBlocks,
          messages: [{ role: "user", content: userContent }],
          schema: outputSchema,
          schemaName: "enrichment_output",
          maxOutputTokens: 16_000,
        },
        { maxRetries: request.providerMaxRetries ?? 1 },
      );
      result.tokensIn += call.tokensIn;
      result.tokensOut += call.tokensOut;
      if (call.truncated) {
        console.error(
          `enrichment truncated at max tokens for "${request.job.title}" — output contract violated`,
        );
      }
      return (call.output as EnrichmentOutput | null) ?? null;
    }

    const response = await anthropicClient!.messages.parse({
      model: request.model,
      // Far beyond any realistic need (~500-token contract + adaptive
      // thinking): hitting a token ceiling is a silent, ugly failure mode
      // and the cost ledger + daily caps are the real spend controls.
      max_tokens: 16_000,
      ...thinkingConfig(request.model),
      system: buildEnrichmentSystemBlocks(request.profile.markdown, request.scoringDirectives),
      messages: [{ role: "user", content: userContent }],
      // Decision-making agent: reasoning effort never below medium.
      output_config: {
        ...effortConfig({ model: request.model, effort }),
        format: zodOutputFormat(outputSchema),
      },
    });
    result.tokensIn += response.usage.input_tokens;
    result.tokensOut += response.usage.output_tokens;
    if (response.stop_reason === "max_tokens") {
      // Loud, never silent: a truncated structured output parses to null
      // and retries, but the cause must be visible in logs.
      console.error(
        `enrichment truncated at max_tokens for "${request.job.title}" — output contract violated`,
      );
    }
    return (response.parsed_output as EnrichmentOutput | null) ?? null;
  };

  try {
    result.output = await callOnce();
    if (!result.output && request.retryOnParseFailure !== false) {
      result.output = await callOnce(); // one retry on parse failure (§8)
    }
  } catch (error) {
    if (error instanceof Anthropic.APIError || error instanceof OpenAI.APIError) {
      console.error(`enrichment API error ${error.status}: ${error.message}`);
    } else {
      console.error(
        `enrichment error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    result.output = null;
  }

  return result;
}
