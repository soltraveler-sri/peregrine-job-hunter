import { describe, expect, it, vi } from "vitest";
import {
  claudeCliModelName,
  DEFAULT_LLM_CONFIG,
  effortConfig,
  isValidClaudeCliModel,
  modelSupportsEffort,
  providerForModel,
  resolveLlmConfig,
  thinkingConfig,
} from "./model-config";

describe("resolveLlmConfig", () => {
  it("defaults: pipeline on the Claude Code CLI, multi-step agent on the Anthropic API", () => {
    const config = resolveLlmConfig({});
    expect(config).toEqual(DEFAULT_LLM_CONFIG);
    expect(config.agent).toEqual({ model: "claude-sonnet-5-5", effort: "medium" });
    expect(config.enrichment).toEqual({ model: "claude-cli:sonnet", effort: "medium" });
    expect(config.classifier).toEqual({ model: "claude-cli:haiku", effort: "low" });
    expect(providerForModel(config.agent.model)).toBe("anthropic");
    expect(providerForModel(config.enrichment.model)).toBe("claude-cli");
  });

  it("accepts claude-cli:<model> overrides and rejects an empty one loudly", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const config = resolveLlmConfig({
      LLM_ENRICHMENT_MODEL: "claude-cli:claude-opus-5-5",
      LLM_CLASSIFIER_MODEL: "claude-cli:",
    });
    expect(config.enrichment.model).toBe("claude-cli:claude-opus-5-5");
    expect(config.classifier.model).toBe(DEFAULT_LLM_CONFIG.classifier.model);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("LLM_CLASSIFIER_MODEL"));
    error.mockRestore();
  });

  it("env vars override model and effort per slot", () => {
    const config = resolveLlmConfig({
      LLM_AGENT_MODEL: "claude-opus-4-8",
      LLM_AGENT_EFFORT: "xhigh",
      LLM_CLASSIFIER_MODEL: "claude-sonnet-5",
      LLM_CLASSIFIER_EFFORT: "low",
    });
    expect(config.agent).toEqual({ model: "claude-opus-4-8", effort: "xhigh" });
    expect(config.classifier).toEqual({ model: "claude-sonnet-5", effort: "low" });
    expect(config.enrichment).toEqual(DEFAULT_LLM_CONFIG.enrichment);
  });

  it("rejects an invalid effort loudly and keeps the default", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const config = resolveLlmConfig({ LLM_AGENT_EFFORT: "turbo" });
    expect(config.agent.effort).toBe("medium");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("LLM_AGENT_EFFORT"));
    error.mockRestore();
  });

  it("ignores empty-string env values", () => {
    const config = resolveLlmConfig({ LLM_AGENT_MODEL: "  ", LLM_AGENT_EFFORT: "" });
    expect(config.agent).toEqual(DEFAULT_LLM_CONFIG.agent);
  });
});

describe("effortConfig", () => {
  it("sends high effort and adaptive thinking for Haiku 5.5, including dated IDs", () => {
    for (const model of ["claude-haiku-5-5", "claude-haiku-5-5-20261007"]) {
      expect(modelSupportsEffort(model)).toBe(true);
      expect(effortConfig({ model, effort: "high" })).toEqual({ effort: "high" });
      expect(thinkingConfig(model)).toEqual({ thinking: { type: "adaptive" } });
    }
    expect(modelSupportsEffort("claude-haiku-5-50")).toBe(false);
  });
  it("emits effort only for supporting models", () => {
    expect(effortConfig({ model: "claude-sonnet-5", effort: "medium" })).toEqual({
      effort: "medium",
    });
    // Haiku rejects the effort parameter with a 400 — must be suppressed.
    expect(effortConfig({ model: "claude-haiku-4-5", effort: "low" })).toEqual({});
    expect(effortConfig({ model: "claude-sonnet-5", effort: null })).toEqual({});
  });

  it("modelSupportsEffort guards the haiku tier", () => {
    expect(modelSupportsEffort("claude-haiku-4-5")).toBe(false);
    expect(modelSupportsEffort("claude-sonnet-5")).toBe(true);
    expect(modelSupportsEffort("claude-opus-4-8")).toBe(true);
  });

  it("thinkingConfig omits adaptive thinking on the haiku tier", () => {
    expect(thinkingConfig("claude-haiku-4-5")).toEqual({});
    expect(thinkingConfig("claude-sonnet-5")).toEqual({ thinking: { type: "adaptive" } });
  });
});

describe("claude-cli model names", () => {
  it("routes the claude-cli: prefix to the CLI provider, case-insensitively", () => {
    expect(providerForModel("claude-cli:sonnet")).toBe("claude-cli");
    expect(providerForModel(" Claude-CLI:haiku ")).toBe("claude-cli");
    expect(providerForModel("claude-sonnet-5-5")).toBe("anthropic");
    expect(providerForModel("gpt-6-luna")).toBe("openai");
  });

  it("strips the prefix and validates what follows", () => {
    expect(claudeCliModelName("claude-cli:sonnet")).toBe("sonnet");
    expect(claudeCliModelName("claude-cli: opus ")).toBe("opus");
    expect(claudeCliModelName("haiku")).toBe("haiku");
    expect(isValidClaudeCliModel("claude-cli:sonnet")).toBe(true);
    expect(isValidClaudeCliModel("claude-cli:claude-sonnet-5-5[1m]")).toBe(true);
    expect(isValidClaudeCliModel("claude-cli:")).toBe(false);
    expect(isValidClaudeCliModel("claude-cli:--bare")).toBe(false);
    expect(isValidClaudeCliModel("claude-cli:sonnet; rm")).toBe(false);
    expect(isValidClaudeCliModel("sonnet")).toBe(false);
  });
});
