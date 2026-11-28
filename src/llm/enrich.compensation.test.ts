import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The posting's pay period travels to the model when the source states it.
 * An explicit `period: null` reads to the model as "rate unstated", so the
 * key is omitted unless it is known.
 */

const sent: string[] = [];

vi.mock("@/llm/openai", () => ({
  openAiStructuredCall: async (request: { messages: Array<{ content: string }> }) => {
    sent.push(request.messages[0].content);
    return { output: null, tokensIn: 1, tokensOut: 1, truncated: false };
  },
}));

async function compensationFor(compPeriod: string | null) {
  const { enrichJob } = await import("./enrich");
  await enrichJob({
    job: {
      title: "Data Analyst",
      applyUrl: "https://www.roberthalf.com/us/en/job/1",
      locations: ["Remote"],
      workplaceType: "remote",
      locationEligibility: "eligible",
      compMin: 35,
      compMax: 40,
      compCurrency: "USD",
      compPeriod,
      descriptionHtml: "<p>Contract data analyst.</p>",
    },
    company: { name: "Robert Half", tier: "B", industryTags: [], stage: null, notes: null },
    flags: [],
    profile: { markdown: "profile" },
    scoringDirectives: "",
    model: "gpt-6-luna",
    providerMaxRetries: 0,
  } as never);
  return JSON.parse(sent.at(-1)!).job.compensation;
}

describe("compensation sent to the model", () => {
  beforeEach(() => {
    sent.length = 0;
  });

  it("carries a stated period", async () => {
    expect(await compensationFor("hour")).toEqual({ min: 35, max: 40, currency: "USD", period: "hour" });
  });

  it("omits the period when the source did not state one, rather than sending null", async () => {
    const compensation = await compensationFor(null);
    expect(compensation).toEqual({ min: 35, max: 40, currency: "USD" });
    expect("period" in compensation).toBe(false);
  });
});
