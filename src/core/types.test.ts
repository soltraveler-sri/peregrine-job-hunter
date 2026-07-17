import { describe, expect, it } from "vitest";
import {
  canonicalJobPostingDraftSchema,
  canonicalJobPostingSchema,
  DEFAULT_FILTER_POLICY,
  DEFAULT_LLM_CAPS,
  DEFAULT_SENIORITY_POLICY,
  enrichmentOutputSchema,
  filterPolicySchema,
  llmCapsSchema,
  seniorityPolicySchema,
} from "./types";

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

  it("pins the shipped title vocabularies", () => {
    expect(DEFAULT_FILTER_POLICY.title.corePatterns).toEqual(["product\\s+manager"]);
    expect(DEFAULT_FILTER_POLICY.title.softExclude).toEqual([
      "senior",
      "sr.",
      "lead",
      "principal",
      "staff",
      "group product",
      "head of",
      "director",
      "vp",
      "vice president",
      "chief",
    ]);
  });

  it("pins the illustrative state eligibility vocabulary", () => {
    expect(DEFAULT_FILTER_POLICY.location.hybridOrOnsiteStates).toEqual({
      CA: "eligible",
      NY: "soft",
      MA: "exceptional_only",
    });
  });

  it("fills corePatterns when parsing an older stored policy row", () => {
    const withoutCorePatterns = structuredClone(DEFAULT_FILTER_POLICY) as Partial<
      typeof DEFAULT_FILTER_POLICY
    > & { title: Omit<typeof DEFAULT_FILTER_POLICY.title, "corePatterns"> };
    delete (withoutCorePatterns.title as Partial<typeof DEFAULT_FILTER_POLICY.title>)
      .corePatterns;

    expect(filterPolicySchema.parse(withoutCorePatterns).title.corePatterns).toEqual([
      "product\\s+manager",
    ]);
  });
});

describe("seniorityPolicySchema", () => {
  it("pins defaults to the original routing and feed behavior", () => {
    expect(seniorityPolicySchema.parse(DEFAULT_SENIORITY_POLICY)).toEqual({
      escalateAccessibleRoles: true,
      accessiblePmMaxYears: 5,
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

describe("enrichmentOutputSchema (§8)", () => {
  const valid = {
    score: 8,
    rationale: "Strong fit: growth-stage fintech PM role, remote-US.",
    flags: ["senior_title"],
    minPmYearsRequired: 3,
    companyScale: "midsize",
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
