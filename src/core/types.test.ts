import { describe, expect, it } from "vitest";
import {
  canonicalJobPostingDraftSchema,
  canonicalJobPostingSchema,
  DEFAULT_FILTER_POLICY,
  DEFAULT_LLM_CAPS,
  DEFAULT_SENIORITY_POLICY,
  buildEnrichmentOutputSchema,
  enrichmentOutputSchema,
  filterPolicySchema,
  llmCapsSchema,
  seniorityPolicySchema,
} from "./types";
import { PASSING_GATES } from "./scoring-gates";
import { tracksSchema } from "./tracks";

const validPosting = {
  fingerprint: "a".repeat(64),
  source: "greenhouse",
  companyRef: "11111111-1111-1111-1111-111111111111",
  title: "Product Manager",
  locations: ["Remote - US", "Austin, TX"],
  workplaceType: "remote",
  employmentType: "full_time",
  compMin: 140000,
  compMax: 180000,
  compCurrency: "USD",
  descriptionHtml: "<p>Build things.</p>",
  applyUrl: "https://boards.greenhouse.io/acme/jobs/123",
  postedAt: "2026-06-01T12:00:00Z",
  raw: { id: 123 },
};

describe("canonicalJobPostingSchema (§4.1)", () => {
  it("round-trips a valid posting", () => {
    const parsed = canonicalJobPostingSchema.parse(validPosting);
    expect(parsed).toEqual(validPosting);
  });

  it("accepts omitted optional fields", () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { compMin, compMax, compCurrency, postedAt, ...minimal } = validPosting;
    expect(() => canonicalJobPostingSchema.parse(minimal)).not.toThrow();
  });

  it("rejects unknown enum values", () => {
    expect(() =>
      canonicalJobPostingSchema.parse({ ...validPosting, workplaceType: "wfh" }),
    ).toThrow();
    expect(() =>
      canonicalJobPostingSchema.parse({ ...validPosting, employmentType: "gig" }),
    ).toThrow();
  });

  it("rejects invalid applyUrl and empty title", () => {
    expect(() =>
      canonicalJobPostingSchema.parse({ ...validPosting, applyUrl: "nope" }),
    ).toThrow();
    expect(() => canonicalJobPostingSchema.parse({ ...validPosting, title: "" })).toThrow();
  });

  it("draft = canonical minus fingerprint", () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { fingerprint, ...rest } = validPosting;
    expect(() => canonicalJobPostingDraftSchema.parse(rest)).not.toThrow();
    // A draft with a fingerprint key still parses (Zod strips by default) —
    // but the schema must not require it.
    expect(canonicalJobPostingDraftSchema.safeParse(validPosting).success).toBe(true);
  });
});

describe("filterPolicySchema (§7)", () => {
  it("validates the shipping default policy", () => {
    expect(() => filterPolicySchema.parse(DEFAULT_FILTER_POLICY)).not.toThrow();
  });

  it("rejects non-two-letter state keys", () => {
    const bad = structuredClone(DEFAULT_FILTER_POLICY);
    bad.location.hybridOrOnsiteStates["Texas"] = "eligible";
    expect(() => filterPolicySchema.parse(bad)).toThrow();
  });

  it("rejects out-of-range routing thresholds", () => {
    const bad = structuredClone(DEFAULT_FILTER_POLICY);
    bad.routing.instantMin = 11;
    expect(() => filterPolicySchema.parse(bad)).toThrow();
  });

  it('does not allow "unknown" as a policy eligibility', () => {
    const bad = structuredClone(DEFAULT_FILTER_POLICY);
    // @ts-expect-error — deliberately invalid
    bad.location.remoteUs = "unknown";
    expect(() => filterPolicySchema.parse(bad)).toThrow();
  });

  it("ships a neutral default: no titles, remote US, 7/4 routing", () => {
    const title = DEFAULT_FILTER_POLICY.title;
    expect(title.include).toEqual([]);
    expect(title.corePatterns).toEqual([]);
    expect(title.softExclude).toEqual([]);
    expect(title.hardExclude).toEqual([]);
    expect(DEFAULT_FILTER_POLICY.location).toEqual({
      remoteUs: "eligible",
      hybridOrOnsiteStates: {},
      otherUs: "ineligible",
      nonUs: "ineligible",
      watchlistRelaxOtherUs: false,
      countryCodes: ["US"],
    });
    expect(DEFAULT_FILTER_POLICY.routing).toEqual({ instantMin: 7, digestMin: 4, exceptionalOnlyMin: 9 });
    expect(DEFAULT_FILTER_POLICY.sourcing).toEqual({
      excludeLeadership: false,
      excludeInternships: false,
      industryDenyIds: [],
      remoteRocketshipPages: [],
    });
  });

  it("fills the optional sections when parsing a minimal policy", () => {
    const minimal = {
      title: { include: ["data scientist"], hardExclude: [], softExclude: [] },
      location: { remoteUs: "eligible", hybridOrOnsiteStates: {}, otherUs: "ineligible", nonUs: "ineligible" },
      employmentTypes: ["full_time"],
      routing: { instantMin: 7, digestMin: 4, exceptionalOnlyMin: 9 },
    };
    const parsed = filterPolicySchema.parse(minimal);
    expect(parsed.title.corePatterns).toEqual([]);
    expect(parsed.location.countryCodes).toEqual(["US"]);
    expect(parsed.sourcing.industryDenyIds).toEqual([]);
    expect(parsed.sourcing.excludeLeadership).toBe(false);
  });

  it("rejects invalid sourcing values", () => {
    const bad = structuredClone(DEFAULT_FILTER_POLICY);
    bad.location.countryCodes = ["usa"];
    expect(() => filterPolicySchema.parse(bad)).toThrow();
    const pages = structuredClone(DEFAULT_FILTER_POLICY);
    pages.sourcing.remoteRocketshipPages = ["https://evil.example/"];
    expect(() => filterPolicySchema.parse(pages)).toThrow();
  });
});

describe("seniorityPolicySchema", () => {
  it("pins defaults to the TheirStack small-company feed behavior", () => {
    expect(seniorityPolicySchema.parse(DEFAULT_SENIORITY_POLICY)).toEqual({
      smallCompanyCarveOut: true,
      smallCompanyMaxEmployees: 20,
    });
  });
});

describe("llmCapsSchema (§2.5 — weekly pool)", () => {
  it("validates the weekly defaults (classifier 400 / enrichment 350 / agent 300)", () => {
    expect(llmCapsSchema.parse(DEFAULT_LLM_CAPS)).toEqual({
      classifierWeekly: 400,
      enrichmentWeekly: 350,
      agentWeekly: 300,
    });
  });

  it("rejects zero/negative caps", () => {
    expect(() => llmCapsSchema.parse({ classifierWeekly: 0, enrichmentWeekly: 40 })).toThrow();
  });
});

describe("enrichmentOutputSchema", () => {
  const valid = {
    track: "main",
    companyScale: "midsize",
    gates: PASSING_GATES,
    dealbreakersHit: [],
    score: 8,
    rationale: "Strong fit: production ML role, remote in the US.",
    flags: ["senior_title"],
  };

  it("rejects an unknown companyScale value", () => {
    expect(() => enrichmentOutputSchema.parse({ ...valid, companyScale: "huge" })).toThrow();
  });

  it("round-trips valid output", () => {
    expect(enrichmentOutputSchema.parse(valid)).toEqual(valid);
  });

  it("rejects scores outside 1–10 and non-integers", () => {
    expect(() => enrichmentOutputSchema.parse({ ...valid, score: 0 })).toThrow();
    expect(() => enrichmentOutputSchema.parse({ ...valid, score: 11 })).toThrow();
    expect(() => enrichmentOutputSchema.parse({ ...valid, score: 7.5 })).toThrow();
  });
});

describe("the enrichment schema compiles on both wire formats", () => {
  /**
   * A schema using `.optional()` without `.nullable()` is rejected by OpenAI
   * structured outputs while the schema is COMPILED, before any request is
   * sent. The dynamic schema built from the user's tracks is what reaches the
   * provider, so that is what is compiled here, with no provider call.
   */
  const dynamic = buildEnrichmentOutputSchema(
    tracksSchema.parse([
      { id: "applied-ml", name: "Applied ML", description: "d", priority: 1 },
      { id: "contract", name: "Contract", description: "d", priority: 2, dealbreakers: [{ id: "bench", description: "d", effect: "fail" }] },
    ]),
    [{ id: "clearance", description: "d", effect: "fail" }],
  );

  it("compiles for the Anthropic output format", async () => {
    const { zodOutputFormat } = await import("@anthropic-ai/sdk/helpers/zod");
    expect(() => zodOutputFormat(enrichmentOutputSchema)).not.toThrow();
    expect(() => zodOutputFormat(dynamic)).not.toThrow();
  });

  it("compiles for the OpenAI response format, with every property required", async () => {
    const { zodResponseFormat } = await import("openai/helpers/zod");
    let compiled: unknown;
    expect(() => {
      compiled = zodResponseFormat(dynamic, "enrichment_output");
    }).not.toThrow();
    expect(JSON.stringify(compiled)).toContain('"required"');
  });

  it("generates the gates before the score, which is the whole mechanism", () => {
    // Structured outputs are generated in declaration order, so this ordering
    // is load-bearing: it is what makes the model commit to its gate findings
    // before it is allowed to pick a number.
    const keys = Object.keys(dynamic.shape);
    expect(keys.indexOf("dealbreakersHit")).toBeLessThan(keys.indexOf("score"));
    expect(keys.indexOf("gates")).toBeLessThan(keys.indexOf("score"));
    expect(keys.indexOf("track")).toBeLessThan(keys.indexOf("gates"));
    expect(keys.indexOf("companyScale")).toBeLessThan(keys.indexOf("score"));
  });
});
