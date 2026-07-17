import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LLM_CONFIG,
  effortConfig,
  modelSupportsEffort,
  resolveLlmConfig,
  thinkingConfig,
} from "./model-config";

describe("resolveLlmConfig", () => {
  it("defaults: chat agent Sonnet 5 medium, enrichment Sonnet 5 high, classifier Sonnet 5 low", () => {
    const config = resolveLlmConfig({});
    expect(config).toEqual(DEFAULT_LLM_CONFIG);
    expect(config.agent).toEqual({ model: "claude-sonnet-5", effort: "medium" });
    expect(config.enrichment).toEqual({ model: "claude-sonnet-5", effort: "high" });
    expect(config.classifier).toEqual({ model: "claude-sonnet-5", effort: "low" });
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
