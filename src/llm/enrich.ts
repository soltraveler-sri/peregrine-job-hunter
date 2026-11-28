import { readFileSync } from "node:fs";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { openAiStructuredCall } from "@/llm/openai";
import { ClaudeCliError, runClaudeCli } from "@/llm/claude-cli";
import {
  effortConfig,
  MODEL_CALL_TIMEOUT_MS,
  providerForModel,
  resolveLlmConfig,
  thinkingConfig,
  type LlmEffort,
} from "@/llm/model-config";
import { z } from "zod";
import { requireEnv } from "@/env";
import {
  buildEnrichmentOutputSchema,
  type EnrichmentOutput,
  type LocationEligibility,
  type WorkplaceType,
} from "@/core/types";
import type { Dealbreaker } from "@/core/scoring-gates";
import { DEFAULT_TRACKS, renderTracksBlock, type Track } from "@/core/tracks";
import type { ReadyProfile } from "./profile";

/**
 * Enrichment: scores a rule-passing job against the candidate profile, the
 * scoring directives and the user's tracks, and records typed findings
 * (track, company scale, gates, dealbreakers) before the fit score.
 *
 * A pure function of its request, with no DB access, so replay and evals
 * reuse it directly. Caps and persistence live in the caller
 * (enrichment-hook).
 */

const SYSTEM_PROMPT = readFileSync(
  join(process.cwd(), "src/llm/prompts/enrich-system.md"),
  "utf8",
);

export interface EnrichmentJobInput {
  title: string;
  /**
   * Shown to the model as context, not as a link to follow. An ATS tenant path
   * ("ats.rippling.com/verra-opportunities/...") frequently names the real
   * employer when the aggregator reported the ATS vendor instead.
   */
  applyUrl: string;
  locations: string[];
  workplaceType: WorkplaceType;
  locationEligibility: LocationEligibility;
  compMin?: number | null;
  compMax?: number | null;
  compCurrency?: string | null;
  compPeriod?: string | null;
  descriptionHtml: string;
}

export interface EnrichmentCompanyInput {
  name: string;
  tier: string;
  industryTags: string[];
  stage: string | null;
  notes: string | null;
  /**
   * What the employer sells, in its own words: feed-supplied company facts
   * and the homepage title and description, cached per company.
   */
  about?: string | null;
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
  /**
   * Epoch ms after which no model call may start. The claude-cli provider
   * queues calls behind a concurrency limit; a call still queued at the
   * deadline is not started and the result comes back `deferred`.
   */
  deadlineMs?: number;
  /** Optional authoritative calibration layered after the candidate profile. */
  scoringDirectives?: string;
  /** The user's tracks. Defaults to the single default track. */
  tracks?: readonly Track[];
  /** Global dealbreakers from the gate policy. */
  dealbreakers?: readonly Dealbreaker[];
  /**
   * Where the candidate is and where they will work, from the targeting
   * configuration. The remote gate is read relative to it.
   */
  locationContext?: string | null;
}

export interface EnrichmentResult {
  output: EnrichmentOutput | null; // null → parse failed twice (enrichment_failed)
  model: string;
  /** Billable UNCACHED input tokens (Anthropic) / full prompt tokens (OpenAI). */
  tokensIn: number;
  tokensOut: number;
  /**
   * Anthropic prompt-cache input tokens, surfaced so a cost comparison can
   * count the full input volume the model actually processed (the cached
   * system blocks are excluded from `tokensIn`). Zero for OpenAI, whose
   * `prompt_tokens` already includes any cached input.
   */
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /**
   * OpenAI prompt tokens served from cache. A SUBSET of `tokensIn` (OpenAI
   * reports cached input inside `prompt_tokens`), kept apart from
   * `cacheReadTokens` so the Anthropic sum above is never double counted.
   * Zero for Anthropic. Needed to price a call: cached input is billed at a
   * fraction of the list rate.
   */
  cachedPromptTokens: number;
  /** OpenAI cache writes, inside tokensIn; absent on older or unreported calls. */
  cachedPromptWriteTokens?: number;
  providerCalls: number;
  /**
   * True when the provider was unavailable (claude-cli not installed, not
   * logged in, rate-limited, timed out, or past the deadline). The output is
   * null but says nothing about the job: the caller must not record it as an
   * enrichment failure, and should leave the job for a later retry.
   */
  deferred?: boolean;
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The output contract for providers that take JSON in the prompt rather than
 * an enforced schema: the same zod schema, rendered as JSON Schema. Stable for
 * a given set of tracks, so it caches with the rest of the system prompt.
 */
export function buildJsonOutputContract(schema: z.ZodType): string {
  return [
    "# Output",
    "",
    "Reply with one JSON object and nothing else: no prose before or after it, and no code fence.",
    "It must validate against the JSON Schema below. Include every property the schema defines, in the order the schema lists them: the order is deliberate, and the findings come before the score. Use null where the schema allows it and the instructions above call for it.",
    "",
    JSON.stringify(z.toJSONSchema(schema)),
  ].join("\n");
}

/** Pulls the JSON object out of a model reply and validates it. Tolerates a code fence or a stray sentence around it. */
export function parseJsonReply<T>(text: string, schema: z.ZodType<T>): { ok: true; value: T } | { ok: false; reason: string } {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return { ok: false, reason: "no JSON object in the reply" };
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch (error) {
    return { ok: false, reason: `not valid JSON (${error instanceof Error ? error.message : String(error)})` };
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    return { ok: false, reason: `${issue?.path.join(".") || "(root)"}: ${issue?.message ?? "schema mismatch"}` };
  }
  return { ok: true, value: result.data };
}

/**
 * How much of the posting body the scorer is given. Pay ranges, travel and
 * remote policy are usually written at the end of a posting, so a tight cut
 * silently removes the facts the gates depend on. This is a guard against a
 * pathological body, not a budget to economise on.
 */
export const DESCRIPTION_BUDGET_CHARS = 20_000;

export interface EnrichmentSystemBlock {
  type: "text";
  text: string;
  cache_control?: { type: "ephemeral" };
}

export interface EnrichmentPromptContext {
  profileMarkdown: string;
  scoringDirectives?: string;
  tracks?: readonly Track[];
  dealbreakers?: readonly Dealbreaker[];
  locationContext?: string | null;
}

/**
 * The system prompt, in blocks that are stable across every job in a run:
 * the instructions, the candidate profile, the optional directives, the
 * tracks and dealbreakers, and the location context. The last block carries
 * the cache breakpoint.
 */
export function buildEnrichmentSystemBlocks(context: EnrichmentPromptContext): EnrichmentSystemBlock[] {
  const blocks: EnrichmentSystemBlock[] = [
    { type: "text", text: SYSTEM_PROMPT },
    { type: "text", text: `# Candidate profile\n\n${context.profileMarkdown}` },
  ];
  const directives = context.scoringDirectives?.trim();
  if (directives) {
    blocks.push({
      type: "text",
      text: `# Scoring directives (authoritative for calibration)\n\n${directives}\n\n# End of scoring directives`,
    });
  }
  blocks.push({
    type: "text",
    text: renderTracksBlock(context.tracks ?? DEFAULT_TRACKS, context.dealbreakers ?? []),
  });
  const location = context.locationContext?.trim();
  blocks.push({
    type: "text",
    text: `# Location context\n\n${location || "No location targeting is configured. Read the remote gate against the location stated in the candidate profile."}`,
  });
  blocks[blocks.length - 1].cache_control = { type: "ephemeral" };
  return blocks;
}

export async function enrichJob(request: EnrichmentRequest): Promise<EnrichmentResult> {
  // Built from the enabled tracks and configured dealbreakers. Field order is
  // load-bearing: findings are generated before the score (core/types.ts).
  const tracks = request.tracks ?? DEFAULT_TRACKS;
  const outputSchema = buildEnrichmentOutputSchema(tracks, request.dealbreakers ?? []);
  const promptContext: EnrichmentPromptContext = {
    profileMarkdown: request.profile.markdown,
    scoringDirectives: request.scoringDirectives,
    tracks,
    dealbreakers: request.dealbreakers,
    locationContext: request.locationContext,
  };

  const provider = providerForModel(request.model);
  // Lazy per-provider client: only the configured provider's key is required.
  const anthropicClient =
    provider === "anthropic"
      ? new Anthropic({
          apiKey: requireEnv("ANTHROPIC_API_KEY"),
          timeout: MODEL_CALL_TIMEOUT_MS,
          maxRetries: request.providerMaxRetries ?? 1,
        })
      : null;

  const userContent = JSON.stringify(
    {
      job: {
        title: request.job.title,
        applyUrl: request.job.applyUrl,
        locations: request.job.locations,
        workplaceType: request.job.workplaceType,
        locationEligibility: request.job.locationEligibility,
        compensation:
          request.job.compMin || request.job.compMax
            ? {
                min: request.job.compMin ?? null,
                max: request.job.compMax ?? null,
                currency: request.job.compCurrency ?? null,
                // Only when the source stated it: an explicit null reads as
                // "the rate is unknown" to the model.
                ...(request.job.compPeriod ? { period: request.job.compPeriod } : {}),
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
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    cachedPromptTokens: 0,
    providerCalls: 0,
  };

  const callOnce = async (): Promise<EnrichmentOutput | null> => {
    result.providerCalls += 1;
    const resolvedEnrichment = resolveLlmConfig().enrichment;
    const effort = request.effort === undefined ? resolvedEnrichment.effort : request.effort;

    if (provider === "claude-cli") {
      // Same contract as the Anthropic path: JSON asked for in the prompt and
      // validated here. `result.model` stays the slot name (claude-cli:...),
      // which is what the cost ledger prices at $0.
      const system = [
        ...buildEnrichmentSystemBlocks(promptContext).map((block) => block.text),
        buildJsonOutputContract(outputSchema),
      ].join("\n\n");
      const call = await runClaudeCli({
        system,
        user: userContent,
        model: request.model,
        effort,
        timeoutMs: MODEL_CALL_TIMEOUT_MS,
        deadlineMs: request.deadlineMs,
      });
      result.tokensIn += call.tokensIn;
      result.tokensOut += call.tokensOut;
      result.cacheReadTokens += call.cacheReadTokens;
      result.cacheCreationTokens += call.cacheCreationTokens;
      const parsed = parseJsonReply(call.text, outputSchema);
      if (!parsed.ok) console.error(`enrichment output failed validation for "${request.job.title}": ${parsed.reason}`);
      return parsed.ok ? parsed.value : null;
    }

    if (provider === "openai") {
      const systemBlocks = buildEnrichmentSystemBlocks(promptContext).map((block) => block.text);
      const call = await openAiStructuredCall(
        {
          model: request.model,
          effort,
          system: systemBlocks,
          messages: [{ role: "user", content: userContent }],
          schema: outputSchema,
          schemaName: "enrichment_output",
          maxOutputTokens: 16_000,
          // The joined system blocks are a large static prefix identical across
          // every job in a run, the shape prompt caching rewards. Pin routing so
          // the prefix is reliably served from cache; the posting stays last as
          // the variable suffix.
          promptCacheKey: "peregrine-enrichment",
        },
        // See MODEL_CALL_TIMEOUT_MS: Luna at high effort can pass 60 seconds.
        { maxRetries: request.providerMaxRetries ?? 1, timeoutMs: MODEL_CALL_TIMEOUT_MS },
      );
      result.tokensIn += call.tokensIn;
      result.tokensOut += call.tokensOut;
      result.cachedPromptTokens += call.cachedTokens;
      if (call.cacheWriteTokens !== undefined) {
        result.cachedPromptWriteTokens = (result.cachedPromptWriteTokens ?? 0) + call.cacheWriteTokens;
      }
      if (call.truncated) {
        console.error(
          `enrichment truncated at max tokens for "${request.job.title}" — output contract violated`,
        );
      }
      return (call.output as EnrichmentOutput | null) ?? null;
    }

    // The Anthropic path asks for JSON in the prompt and validates it here,
    // instead of using schema-enforced output, whose compiler limits how many
    // nullable or union-typed parameters a schema may have. Validation is the
    // same zod schema either way, and a reply that fails it takes the same one
    // retry.
    const system = buildEnrichmentSystemBlocks(promptContext).map(
      (block) => ({ type: block.type, text: block.text }) as EnrichmentSystemBlock,
    );
    // The contract is as stable as the rest, so the cache breakpoint moves to it.
    system.push({ type: "text", text: buildJsonOutputContract(outputSchema), cache_control: { type: "ephemeral" } });
    const response = await anthropicClient!.messages.create({
      model: request.model,
      // Far beyond any realistic need (~500-token contract + adaptive
      // thinking): hitting a token ceiling is a silent, ugly failure mode
      // and the cost ledger + daily caps are the real spend controls.
      max_tokens: 16_000,
      ...thinkingConfig(request.model),
      system,
      messages: [{ role: "user", content: userContent }],
      // Decision-making agent: reasoning effort never below medium.
      output_config: { ...effortConfig({ model: request.model, effort }) },
    });
    result.tokensIn += response.usage.input_tokens;
    result.tokensOut += response.usage.output_tokens;
    result.cacheReadTokens += response.usage.cache_read_input_tokens ?? 0;
    result.cacheCreationTokens += response.usage.cache_creation_input_tokens ?? 0;
    if (response.stop_reason === "max_tokens") {
      // Loud, never silent: a truncated structured output parses to null
      // and retries, but the cause must be visible in logs.
      console.error(
        `enrichment truncated at max_tokens for "${request.job.title}" — output contract violated`,
      );
      return null;
    }
    if (response.stop_reason === "refusal") {
      console.error(`enrichment refused for "${request.job.title}" (${response.stop_details?.category ?? "no category"})`);
      return null;
    }
    const text = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === "text")
      .map((block) => block.text)
      .join("");
    const parsed = parseJsonReply(text, outputSchema);
    if (!parsed.ok) console.error(`enrichment output failed validation for "${request.job.title}": ${parsed.reason}`);
    return parsed.ok ? parsed.value : null;
  };

  try {
    result.output = await callOnce();
    if (!result.output && request.retryOnParseFailure !== false) {
      result.output = await callOnce(); // one retry on parse failure
    }
  } catch (error) {
    if (error instanceof ClaudeCliError) {
      console.error(`enrichment claude-cli ${error.kind}${error.deferrable ? " (deferred)" : ""}: ${error.message}`);
      if (error.deferrable) result.deferred = true;
    } else if (error instanceof Anthropic.APIError || error instanceof OpenAI.APIError) {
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
