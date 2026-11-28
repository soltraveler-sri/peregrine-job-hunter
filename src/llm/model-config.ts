import { z } from "zod";

/**
 * LLM model + reasoning-effort configuration, resolved from environment
 * variables with built-in defaults, so a deployment can change models
 * without a code change or migration: env -> default is the entire
 * resolution order.
 *
 * Slots:
 * - `agent`      — the multi-step steering agent (the /api/steer tool loop).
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
 * Model names select the provider (see providerForModel):
 *   claude-cli:<model>  the local Claude Code CLI on the user's subscription
 *                       (<model> = sonnet | opus | haiku | a full model id)
 *   gpt-* / o<digit>*   OpenAI (OPENAI_API_KEY)
 *   anything else       the Anthropic API (ANTHROPIC_API_KEY)
 *
 * Efforts: low | medium | high | xhigh | max. Legacy Haiku models do not accept
 * the effort parameter; Haiku 5.5 supports effort and adaptive thinking.
 */

/**
 * One timeout for every structured model call. Reasoning models at high
 * effort occasionally take longer than a 60-second client default; 120
 * seconds leaves room for that and still sits well inside a 300-second poll.
 */
export const MODEL_CALL_TIMEOUT_MS = 120_000;

export const LLM_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const effortSchema = z.enum(LLM_EFFORTS);
export type LlmEffort = z.infer<typeof effortSchema>;

export interface LlmSlotConfig {
  model: string;
  /** null = do not send an effort (provider default applies). */
  effort: LlmEffort | null;
}

export interface LlmConfig {
  agent: LlmSlotConfig;
  enrichment: LlmSlotConfig;
  classifier: LlmSlotConfig;
}

export const DEFAULT_LLM_CONFIG: LlmConfig = {
  // Local-first defaults: the pipeline and the single-shot steering calls run
  // on the user's Claude Code subscription through the `claude` CLI, so no
  // API key is needed to score jobs. Scoring is a judgment task and runs at
  // medium effort; the classifier tier answers short, well-specified
  // questions and runs at low effort.
  //
  // The multi-step steering agent is a tool-use loop on the Anthropic API
  // wire format (loop.server.ts), which the CLI provider cannot serve, so its
  // slot names an API model and it needs ANTHROPIC_API_KEY. Without the key,
  // multi-step requests return a clear message and everything else works.
  agent: { model: "claude-sonnet-5-5", effort: "medium" },
  enrichment: { model: "claude-cli:sonnet", effort: "medium" },
  classifier: { model: "claude-cli:haiku", effort: "low" },
};

export const CLAUDE_CLI_PREFIX = "claude-cli:";

/** A CLI alias or model id: letters, digits, dot, dash, underscore, and a `[1m]`-style suffix. */
const CLI_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9]+\])?$/;

export function isClaudeCliModel(model: string): boolean {
  return model.trim().toLowerCase().startsWith(CLAUDE_CLI_PREFIX);
}

/** The model the CLI is asked for: the slot name without the `claude-cli:` prefix. */
export function claudeCliModelName(model: string): string {
  const trimmed = model.trim();
  return isClaudeCliModel(trimmed) ? trimmed.slice(CLAUDE_CLI_PREFIX.length).trim() : trimmed;
}

/** Whether a `claude-cli:<model>` name carries a usable model after the prefix. */
export function isValidClaudeCliModel(model: string): boolean {
  return isClaudeCliModel(model) && CLI_MODEL_PATTERN.test(claudeCliModelName(model));
}

function resolveSlot(
  slot: keyof LlmConfig,
  env: Record<string, string | undefined>,
): LlmSlotConfig {
  const prefix = `LLM_${slot.toUpperCase()}`;
  const fallback = DEFAULT_LLM_CONFIG[slot];
  let model = env[`${prefix}_MODEL`]?.trim() || fallback.model;
  if (isClaudeCliModel(model) && !isValidClaudeCliModel(model)) {
    // Loud, never silent: "claude-cli:" with no usable model after it would
    // otherwise reach the CLI as an empty --model.
    console.error(
      `${prefix}_MODEL="${model}" is not claude-cli:<model> (e.g. claude-cli:sonnet) — using default "${fallback.model}"`,
    );
    model = fallback.model;
  }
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

export type LlmProvider = "anthropic" | "openai" | "claude-cli";

/**
 * Provider is derived from the model name so a single LLM_*_MODEL env var
 * selects both. `claude-cli:*` runs through the local Claude Code CLI (no
 * key); `gpt-*` and `o<digit>*` route to OpenAI (OPENAI_API_KEY); everything
 * else is the Anthropic API (ANTHROPIC_API_KEY), the only provider the
 * multi-step steering loop supports (see loop.server.ts).
 */
export function providerForModel(model: string): LlmProvider {
  if (isClaudeCliModel(model)) return "claude-cli";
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

/** Legacy Haiku rejects effort; Haiku 5.5 supports it, dated ids included. */
export function modelSupportsEffort(model: string): boolean {
  return !model.startsWith("claude-haiku") || /^claude-haiku-5-5(?:-|$)/.test(model);
}

/**
 * The `thinking` request fragment: adaptive thinking where the model supports
 * it, omitted on legacy Haiku (which 400s on `{type: "adaptive"}`). Spread at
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
