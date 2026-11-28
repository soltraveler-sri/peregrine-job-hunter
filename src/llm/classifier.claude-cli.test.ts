import { beforeEach, describe, expect, it, vi } from "vitest";

/** The fallback classifier on the claude-cli provider, with the CLI call mocked. */

const mocks = vi.hoisted(() => ({ claudeCliJsonCall: vi.fn(), recordUsage: vi.fn() }));
vi.mock("@/llm/claude-cli", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/llm/claude-cli")>()),
  claudeCliJsonCall: mocks.claudeCliJsonCall,
}));
vi.mock("./caps", () => ({
  tryConsume: async () => ({ allowed: true }),
  recordUsage: mocks.recordUsage,
}));
vi.mock("@/env", () => ({
  requireEnv: () => {
    throw new Error("no API key should be needed on the claude-cli provider");
  },
}));

const verdict = { workplaceType: "remote", usEligible: true, states: [], confidence: 0.9 };
const call = { tokensIn: 5, tokensOut: 7 };
const input = {
  title: "Data Scientist",
  locations: ["Remote"],
  descriptionText: "Remote, US.",
} as never;

async function classifier() {
  vi.resetModules();
  vi.stubEnv("LLM_CLASSIFIER_MODEL", "claude-cli:haiku");
  vi.stubEnv("LLM_CLASSIFIER_EFFORT", "low");
  return (await import("./classifier")).createClassifier();
}

describe("classifier on claude-cli", () => {
  beforeEach(() => {
    mocks.claudeCliJsonCall.mockReset();
    mocks.recordUsage.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("returns the validated verdict and records usage under the slot name", async () => {
    mocks.claudeCliJsonCall.mockResolvedValue({ output: verdict, reason: null, call });
    const { classify, stats } = await classifier();
    await expect(classify(input)).resolves.toEqual(verdict);
    expect(mocks.claudeCliJsonCall.mock.calls[0][0]).toMatchObject({
      model: "claude-cli:haiku",
      effort: "low",
      timeoutMs: 120_000,
    });
    expect(mocks.recordUsage).toHaveBeenCalledWith("classifier", "claude-cli:haiku", 5, 7);
    expect(stats).toMatchObject({ calls: 1, failures: 0, tokensIn: 5, tokensOut: 7 });
  });

  it("retries a reply that misses the schema once", async () => {
    mocks.claudeCliJsonCall
      .mockResolvedValueOnce({ output: null, reason: "confidence: expected number", call })
      .mockResolvedValueOnce({ output: verdict, reason: null, call });
    const { classify } = await classifier();
    await expect(classify(input)).resolves.toEqual(verdict);
    expect(mocks.claudeCliJsonCall).toHaveBeenCalledTimes(2);
  });

  it("returns null when the CLI is unavailable, without retrying", async () => {
    const { classify, stats } = await classifier();
    // Imported after the module reset so it is the class the classifier sees.
    const { ClaudeCliError } = await import("@/llm/claude-cli");
    mocks.claudeCliJsonCall.mockRejectedValue(new ClaudeCliError("not_logged_in"));
    await expect(classify(input)).resolves.toBeNull();
    expect(mocks.claudeCliJsonCall).toHaveBeenCalledTimes(1);
    expect(stats.failures).toBe(1);
  });
});
