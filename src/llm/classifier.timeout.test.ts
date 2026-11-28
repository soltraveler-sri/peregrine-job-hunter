import { describe, expect, it, vi } from "vitest";

/**
 * The classifier gets the same per-call timeout as enrichment: a shorter one
 * made slow reasoning calls fail closed to "unknown". This drives the real
 * classifier with the provider call mocked and asserts the timeout it is
 * handed.
 */

const calls: Array<{ timeoutMs?: number }> = [];

vi.mock("@/llm/openai", () => ({
  openAiStructuredCall: async (_request: unknown, options: { timeoutMs?: number }) => {
    calls.push(options);
    return {
      output: { workplaceType: "remote", usEligible: true, states: [], confidence: 0.9 },
      tokensIn: 1,
      tokensOut: 1,
      truncated: false,
    };
  },
}));
vi.mock("./caps", () => ({
  tryConsume: async () => ({ allowed: true }),
  recordUsage: async () => undefined,
}));

describe("classifier timeout", () => {
  it("gives the classifier the same 120 seconds as enrichment", async () => {
    vi.stubEnv("LLM_CLASSIFIER_MODEL", "gpt-6-luna");
    const { MODEL_CALL_TIMEOUT_MS } = await import("./model-config");
    const { createClassifier } = await import("./classifier");
    const { classify } = createClassifier();
    const verdict = await classify({ title: "Data Scientist", locations: ["Remote"], descriptionText: "" } as never);
    expect(verdict?.usEligible).toBe(true);
    expect(MODEL_CALL_TIMEOUT_MS).toBe(120_000);
    expect(calls[0].timeoutMs).toBe(MODEL_CALL_TIMEOUT_MS);
  });
});
