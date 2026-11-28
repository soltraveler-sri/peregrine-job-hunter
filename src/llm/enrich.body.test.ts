import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Judgment eval, first run (2026-10-06). The body was cut at 6,000 characters,
 * and postings keep pay, travel and remote policy at the end. What the scorer
 * is not given it cannot read.
 */

const sent: string[] = [];

vi.mock("@/llm/openai", () => ({
  openAiStructuredCall: async (request: { messages: Array<{ content: string }> }) => {
    sent.push(request.messages[0].content);
    return { output: null, tokensIn: 1, tokensOut: 1, truncated: false };
  },
}));

async function descriptionSent(descriptionHtml: string): Promise<string> {
  const { enrichJob } = await import("./enrich");
  await enrichJob({
    job: {
      title: "Senior Data Scientist",
      applyUrl: "https://boards.greenhouse.io/acme/jobs/1",
      locations: ["Remote"],
      workplaceType: "remote",
      locationEligibility: "eligible",
      descriptionHtml,
    },
    company: { name: "Acme", tier: "B", industryTags: [], stage: null, notes: null },
    flags: [],
    profile: { markdown: "profile" },
    scoringDirectives: "",
    model: "gpt-6-luna",
    providerMaxRetries: 0,
  } as never);
  return JSON.parse(sent.at(-1)!).job.description;
}

const filler = (chars: number): string => "Write and edit guides for operations teams. ".repeat(Math.ceil(chars / 44)).slice(0, chars);

describe("the posting body sent to the model", () => {
  beforeEach(() => {
    sent.length = 0;
  });

  it("includes what a long posting says at its end", async () => {
    const tail = "Travel: up to 15% for team retreats. Salary range: $90,000 to $110,000. This role is remote within the US.";
    const description = await descriptionSent(`<p>${filler(12_000)}</p><p>${tail}</p>`);
    expect(description.endsWith(tail)).toBe(true);
  });

  it("still bounds a pathological body", async () => {
    const { DESCRIPTION_BUDGET_CHARS } = await import("./enrich");
    const description = await descriptionSent(`<p>${filler(DESCRIPTION_BUDGET_CHARS + 5_000)}</p>`);
    expect(description.length).toBe(DESCRIPTION_BUDGET_CHARS);
  });
});
