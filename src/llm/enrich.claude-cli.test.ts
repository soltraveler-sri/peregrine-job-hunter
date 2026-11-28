import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * enrichJob on the claude-cli provider, with the CLI runner mocked. Covers
 * the provider branch and the `deferred` flag only; output-schema behaviour
 * is covered by the enrichment tests for the other providers.
 */

const mocks = vi.hoisted(() => ({ runClaudeCli: vi.fn(), anthropic: vi.fn() }));
vi.mock("@/llm/claude-cli", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/llm/claude-cli")>()),
  runClaudeCli: mocks.runClaudeCli,
}));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: mocks.anthropic };
  },
}));
vi.mock("@/env", () => ({
  requireEnv: () => {
    throw new Error("no API key should be needed on the claude-cli provider");
  },
}));

import { ClaudeCliError } from "@/llm/claude-cli";
import { enrichJob, type EnrichmentRequest } from "./enrich";

const request = (overrides: Partial<EnrichmentRequest> = {}): EnrichmentRequest =>
  ({
    job: {
      title: "Machine Learning Engineer",
      applyUrl: "https://boards.greenhouse.io/acme/jobs/1",
      locations: ["Remote, US"],
      workplaceType: "remote",
      locationEligibility: "eligible",
      descriptionHtml: "<p>Train and ship ranking models.</p>",
    },
    company: { name: "Acme", tier: "none", industryTags: [], stage: null, notes: null },
    profile: { markdown: "PROFILE-MARKER" },
    flags: [],
    model: "claude-cli:sonnet",
    effort: "medium",
    ...overrides,
  }) as EnrichmentRequest;

const cliResult = (text: string) => ({
  text,
  model: "claude-sonnet-5-5",
  tokensIn: 10,
  tokensOut: 20,
  cacheReadTokens: 300,
  cacheCreationTokens: 40,
  notionalCostUsd: 0.01,
  stopReason: "end_turn",
  durationMs: 1000,
});

describe("enrichJob on claude-cli", () => {
  beforeEach(() => {
    mocks.runClaudeCli.mockReset();
    mocks.anthropic.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("calls the CLI with the profile, the JSON contract, the effort and the deadline", async () => {
    mocks.runClaudeCli.mockResolvedValue(cliResult("not json"));
    const deadlineMs = Date.now() + 60_000;
    await enrichJob(request({ deadlineMs }));
    const call = mocks.runClaudeCli.mock.calls[0][0];
    expect(call).toMatchObject({
      model: "claude-cli:sonnet",
      effort: "medium",
      timeoutMs: 120_000,
      deadlineMs,
    });
    expect(call.system).toContain("PROFILE-MARKER");
    expect(call.system).toContain("Reply with one JSON object");
    expect(JSON.parse(call.user).job.title).toBe("Machine Learning Engineer");
    expect(mocks.anthropic).not.toHaveBeenCalled();
  });

  it("retries an unparseable reply once, sums tokens, keeps the slot name as the model", async () => {
    mocks.runClaudeCli.mockResolvedValue(cliResult("not json"));
    const result = await enrichJob(request());
    expect(mocks.runClaudeCli).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      output: null,
      model: "claude-cli:sonnet",
      tokensIn: 20,
      tokensOut: 40,
      cacheReadTokens: 600,
      cacheCreationTokens: 80,
      providerCalls: 2,
    });
    expect(result.deferred).toBeUndefined();
  });

  it.each(["not_logged_in", "rate_limited", "not_installed", "timeout", "deadline"] as const)(
    "marks the result deferred on %s and does not retry",
    async (kind) => {
      mocks.runClaudeCli.mockRejectedValue(new ClaudeCliError(kind));
      const result = await enrichJob(request());
      expect(result.output).toBeNull();
      expect(result.deferred).toBe(true);
      expect(mocks.runClaudeCli).toHaveBeenCalledTimes(1);
    },
  );

  it("defers when the retry hits an unavailable provider", async () => {
    mocks.runClaudeCli
      .mockResolvedValueOnce(cliResult("not json"))
      .mockRejectedValueOnce(new ClaudeCliError("rate_limited"));
    const result = await enrichJob(request());
    expect(result.deferred).toBe(true);
    expect(result.providerCalls).toBe(2);
  });

  it("does not defer a non-deferrable CLI failure", async () => {
    mocks.runClaudeCli.mockRejectedValue(new ClaudeCliError("bad_output", "garbled"));
    const result = await enrichJob(request());
    expect(result.output).toBeNull();
    expect(result.deferred).toBeUndefined();
  });
});
