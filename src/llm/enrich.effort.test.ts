import { beforeEach, describe, expect, it, vi } from "vitest";
import { PASSING_GATES } from "@/core/scoring-gates";
import { enrichJob, type EnrichmentRequest } from "./enrich";

const calls = vi.hoisted(() => ({ anthropic: vi.fn(), openai: vi.fn() }));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: calls.anthropic };
  },
}));
vi.mock("@/llm/openai", () => ({ openAiStructuredCall: calls.openai }));
vi.mock("@/env", () => ({ requireEnv: () => "test-only" }));

const output = {
  track: "main", companyScale: "midsize", gates: PASSING_GATES, dealbreakersHit: [],
  score: 7, rationale: "A production ML role.", flags: [],
};
const request = (model: string): EnrichmentRequest => ({
  job: {
    title: "ML Engineer", applyUrl: "https://boards.greenhouse.io/acme/jobs/1",
    locations: ["Remote, US"], workplaceType: "remote", locationEligibility: "eligible",
    descriptionHtml: "<p>Ship ranking models on an existing ML team.</p>",
  },
  company: { name: "Acme", tier: "none", industryTags: [], stage: null, notes: null },
  profile: { markdown: "An ML engineer." }, flags: [], model, effort: "high",
  providerMaxRetries: 0,
});

describe("high reasoning reaches each scorer provider", () => {
  beforeEach(() => {
    calls.anthropic.mockReset().mockResolvedValue({
      content: [{ type: "thinking", thinking: "test" }, { type: "text", text: JSON.stringify(output) }],
      usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: "end_turn",
    });
    calls.openai.mockReset().mockResolvedValue({ output, tokensIn: 1, tokensOut: 1, cachedTokens: 0, cacheWriteTokens: 1, truncated: false });
  });

  it("sends adaptive thinking and explicit high effort to Haiku 5.5", async () => {
    const result = await enrichJob(request("claude-haiku-5-5"));
    expect(result.output?.score).toBe(7);
    expect(calls.anthropic).toHaveBeenCalledOnce();
    expect(calls.anthropic.mock.calls[0][0]).toMatchObject({
      model: "claude-haiku-5-5", thinking: { type: "adaptive" }, output_config: { effort: "high" },
    });
    expect(calls.openai).not.toHaveBeenCalled();
  });

  it("passes explicit high effort to Luna's structured-call adapter", async () => {
    const result = await enrichJob(request("gpt-6-luna"));
    expect(result.output?.score).toBe(7);
    expect(result.cachedPromptWriteTokens).toBe(1);
    expect(calls.openai).toHaveBeenCalledOnce();
    expect(calls.openai.mock.calls[0][0]).toMatchObject({ model: "gpt-6-luna", effort: "high" });
    expect(calls.anthropic).not.toHaveBeenCalled();
  });
});
