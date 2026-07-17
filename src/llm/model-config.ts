import { z } from "zod";

/**
 * LLM model + reasoning-effort configuration, resolved from environment
 * variables with hard defaults — configurable per deployment from Vercel env
 * settings without a code change or DB migration. The old settings-KV
 * `llmModels` value is no longer consulted:
 * env → default is the entire resolution order.
 *
 * Slots:
 * - `agent`      — the steering chat agent (the /api/steer workflow loop).
 * - `enrichment` — the pipeline job scorer.
 * - `classifier` — the fast tier: steering intent router, answer synthesis,
 *                  workplace/eligibility fallback classifier, CSV header
 *                  mapper.
 *
 * Env vars (all optional):
 *   LLM_AGENT_MODEL / LLM_AGENT_EFFORT
 *   LLM_ENRICHMENT_MODEL / LLM_ENRICHMENT_EFFORT
 *   LLM_CLASSIFIER_MODEL / LLM_CLASSIFIER_EFFORT
 *
 * Efforts: low | medium | high | xhigh | max. Haiku-tier models do not accept
 * the effort parameter — `effortConfig()` guards this so a Haiku default (or
 * override) never produces a 400.
 */

export const LLM_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const effortSchema = z.enum(LLM_EFFORTS);
export type LlmEffort = z.infer<typeof effortSchema>;

export interface LlmSlotConfig {
  model: string;
  /** null = do not send output_config.effort (provider default applies). */
  effort: LlmEffort | null;
}

export interface LlmConfig {
  agent: LlmSlotConfig;
  enrichment: LlmSlotConfig;
  classifier: LlmSlotConfig;
}

export const DEFAULT_LLM_CONFIG: LlmConfig = {
  agent: { model: "claude-sonnet-5", effort: "medium" },
  enrichment: { model: "claude-sonnet-5", effort: "high" },
  classifier: { model: "claude-sonnet-5", effort: "low" },
};

function resolveSlot(
  slot: keyof LlmConfig,
  env: Record<string, string | undefined>,
): LlmSlotConfig {
  const prefix = `LLM_${slot.toUpperCase()}`;
  const fallback = DEFAULT_LLM_CONFIG[slot];
  const model = env[`${prefix}_MODEL`]?.trim() || fallback.model;
  const rawEffort = env[`${prefix}_EFFORT`]?.trim();
  let effort = fallback.effort;
  if (rawEffort) {
    const parsed = effortSchema.safeParse(rawEffort.toLowerCase());
    if (parsed.success) {
      effort = parsed.data;
    } else {
      // Loud, never silent (repo LLM policy): a typo'd env var must not
      // quietly change model behavior.
      console.error(
        `${prefix}_EFFORT="${rawEffort}" is not one of ${LLM_EFFORTS.join("|")} — using default "${fallback.effort ?? "unset"}"`,
      );
    }
  }
  return { model, effort };
}

/** Resolve the full config: env override → default, per slot. */
export function resolveLlmConfig(
  env: Record<string, string | undefined> = process.env,
): LlmConfig {
  return {
    agent: resolveSlot("agent", env),
    enrichment: resolveSlot("enrichment", env),
    classifier: resolveSlot("classifier", env),
  };
}

export type LlmProvider = "anthropic" | "openai";

/**
 * Provider is derived from the model name so a single LLM_*_MODEL env var
 * selects both. `gpt-*` and `o<digit>*` route to OpenAI (OPENAI_API_KEY);
 * everything else is Anthropic — the default and the only provider the
 * steering agent loop currently supports (see loop.server.ts).
 */
export function providerForModel(model: string): LlmProvider {
  return /^(gpt-|o\d)/i.test(model.trim()) ? "openai" : "anthropic";
}

/**
 * This app's effort vocabulary is a subset of OpenAI's `reasoning_effort`
 * values (low|medium|high|xhigh|max all valid as of openai@6.48), so efforts
 * pass through verbatim. A model tier that rejects a value fails loudly at
 * the call site — never silently.
 */
export function openAiReasoningEffort(effort: LlmEffort | null): LlmEffort | null {
  return effort;
}

/** Haiku-tier models reject the effort parameter with a 400. */
export function modelSupportsEffort(model: string): boolean {
  return !model.startsWith("claude-haiku");
}

/**
 * The `thinking` request fragment: adaptive thinking where the model supports
 * it, omitted on haiku-tier (which 400s on `{type: "adaptive"}`). Spread at
 * call sites so a haiku override of any LLM_*_MODEL env var never breaks a
 * request.
 */
export function thinkingConfig(model: string): { thinking?: { type: "adaptive" } } {
  return modelSupportsEffort(model) ? { thinking: { type: "adaptive" } } : {};
}

/**
 * The `output_config` fragment for a slot: `{ effort }` when configured and
 * supported by the model, otherwise `{}` so spreads are safe at call sites.
 */
export function effortConfig(slot: LlmSlotConfig): { effort?: LlmEffort } {
  if (slot.effort && modelSupportsEffort(slot.model)) {
    return { effort: slot.effort };
  }
  return {};
}
