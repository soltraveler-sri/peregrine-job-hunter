import { describe, expect, it } from "vitest";
import { applyFilter, titlePrescreen, type FilterInput } from "./filter";
import { DEFAULT_FILTER_POLICY } from "./types";

const policy = DEFAULT_FILTER_POLICY;

function input(overrides: Partial<FilterInput>): FilterInput {
  return {
    title: "Product Manager",
    employmentType: "full_time",
    locationEligibility: "eligible",
    ...overrides,
  };
}

describe("titlePrescreen (skip classifier on title-rejected jobs)", () => {
  it("returns null for an acceptable PM title (full filter continues)", () => {
    expect(titlePrescreen("Product Manager", policy)).toBeNull();
    expect(titlePrescreen("Senior Product Manager", policy)).toBeNull(); // softExclude still passes the title gate
  });

  it("passes product-leadership titles (recall-first; scored by stage downstream)", () => {
    // No longer hard-excluded — these reach enrichment, which ranks them by
    // company stage per the configured profile.
    expect(titlePrescreen("Director of Product", policy)).toBeNull();
    expect(titlePrescreen("Head of Product", policy)).toBeNull();
    expect(titlePrescreen("VP, Product", policy)).toBeNull();
    expect(titlePrescreen("Chief Product Officer", policy)).toBeNull();
  });

  it("title_mismatches roles with no product signal (the classifier-waste case)", () => {
    expect(titlePrescreen("Founding GTM", policy)).toBe("title_mismatch");
    expect(titlePrescreen("GTM Operations Lead", policy)).toBe("title_mismatch");
    expect(titlePrescreen("Software Engineer", policy)).toBe("title_mismatch");
  });

  it("agrees with applyFilter's title-only outcomes", () => {
    // Whatever titlePrescreen rejects, applyFilter rejects identically (in an
    // otherwise-passing input) — the two title gates never diverge.
    for (const title of ["Founding GTM", "Sales Lead", "Software Engineer"]) {
      const pre = titlePrescreen(title, policy);
      const full = applyFilter(input({ title }), policy).outcome;
      expect(pre).toBe(full);
    }
  });
});

describe("applyFilter (§7)", () => {
  it("passes a matching PM title in an eligible location", () => {
    expect(applyFilter(input({}), policy)).toEqual({ outcome: "passed", flags: [] });
  });

  it.each([
    ["Director of Product", "senior_title"],
    ["VP, Product", "senior_title"],
    ["Vice President of Product", "senior_title"],
    ["Head of Product", "senior_title"],
    ["Principal Product Manager", "senior_title"],
    ["Group Product Manager", "senior_title"],
    ["Staff Product Manager", "senior_title"],
    ["Chief Product Officer", "senior_title"],
    ["Senior Product Manager", "senior_title"],
    ["Sr. Product Manager", "senior_title"],
    ["Lead Product Manager", "senior_title"],
  ])(
    "soft-excludes %s with a flag, still passing (scored by stage downstream)",
    (title, flag) => {
      const result = applyFilter(input({ title }), policy);
      expect(result.outcome).toBe("passed");
      expect(result.flags).toContain(flag);
    },
  );

  it("rejects titles with no product signal", () => {
    expect(applyFilter(input({ title: "Software Engineer" }), policy).outcome).toBe(
      "title_mismatch",
    );
    expect(applyFilter(input({ title: "Account Executive" }), policy).outcome).toBe(
      "title_mismatch",
    );
  });

  it("passes any product-adjacent title (recall-first; enrichment ranks them)", () => {
    // Deliberately broad: product-adjacent noise reaches the scorer, which is
    // calibrated to rank designer/marketing/counsel roles down.
    for (const title of [
      "Product Marketing Lead",
      "Senior Product Designer",
      "Product Counsel",
    ]) {
      expect(applyFilter(input({ title }), policy).outcome).toBe("passed");
    }
  });

  it("matches include terms on word boundaries (apm ≠ mapmaker, product ≠ production)", () => {
    expect(applyFilter(input({ title: "APM Program 2026" }), policy).outcome).toBe("passed");
    expect(applyFilter(input({ title: "Mapmaker in Residence" }), policy).outcome).toBe(
      "title_mismatch",
    );
    // "production" must not trip the "product" word-boundary match.
    expect(applyFilter(input({ title: "Production Supervisor" }), policy).outcome).toBe(
      "title_mismatch",
    );
  });

  it("rejects known non-full-time, passes unknown employment type", () => {
    expect(applyFilter(input({ employmentType: "intern" }), policy).outcome).toBe("wrong_type");
    expect(applyFilter(input({ employmentType: "contract" }), policy).outcome).toBe(
      "wrong_type",
    );
    expect(applyFilter(input({ employmentType: "unknown" }), policy).outcome).toBe("passed");
  });

  it("rejects ineligible locations", () => {
    expect(applyFilter(input({ locationEligibility: "ineligible" }), policy).outcome).toBe(
      "ineligible_location",
    );
  });

  it("flags soft / exceptional / unknown eligibility while passing", () => {
    expect(applyFilter(input({ locationEligibility: "soft" }), policy).flags).toContain(
      "soft_location",
    );
    expect(
      applyFilter(input({ locationEligibility: "exceptional_only" }), policy).flags,
    ).toContain("ny_exception");
    expect(applyFilter(input({ locationEligibility: "unknown" }), policy).flags).toContain(
      "location_unknown",
    );
  });

  it("hardExclude still works when a policy defines terms (default list is empty)", () => {
    const strict = {
      ...policy,
      title: { ...policy.title, hardExclude: ["contract", "intern"] },
    };
    expect(applyFilter(input({ title: "Product Manager, Contract" }), strict).outcome).toBe(
      "hard_excluded",
    );
    // Default policy has no hard exclusions, so the same title passes there.
    expect(applyFilter(input({ title: "Product Manager, Contract" }), policy).outcome).toBe(
      "passed",
    );
  });

  it("location rejection still applies to a passing leadership title", () => {
    // With no hard title exclusions, a leadership product role passes the title
    // gate (flagged senior_title) but an ineligible location still rejects it.
    const result = applyFilter(
      input({ title: "Director, Product Management", locationEligibility: "ineligible" }),
      policy,
    );
    expect(result.outcome).toBe("ineligible_location");
  });
});

describe("isGenuinePmTitle (product-first)", () => {
  it("matches genuine product-manager titles regardless of level or suffix", async () => {
    const { isGenuinePmTitle } = await import("./filter");
    for (const t of [
      "Product Manager",
      "Product Manager, Onboarding",
      "Growth Product Manager",
      "Senior Product Manager",
      "Associate Product Manager",
      "Product Manager II - Growth",
      "AI Product Manager, Platform",
    ])
      expect(isGenuinePmTitle(t, policy)).toBe(true);
  });

  it("rejects marketing-first and non-PM 'product' titles", async () => {
    const { isGenuinePmTitle } = await import("./filter");
    for (const t of [
      "Product Marketing Manager",
      "Principal Product Marketing Manager",
      "Product Operations Manager",
      "Product Designer",
      "Product Owner",
      "Program Manager, Product",
    ])
      expect(isGenuinePmTitle(t, policy)).toBe(false);
  });
});

describe("isSeniorTitle (policy-driven seniority routing gate)", () => {
  it("detects senior/lead/leadership markers", async () => {
    const { isSeniorTitle } = await import("./filter");
    for (const t of [
      "Senior Product Manager",
      "Sr. Product Manager",
      "Sr Product Manager",
      "Lead Product Manager",
      "Product Lead",
      "Principal Product Manager",
      "Staff Product Manager",
      "Group Product Manager",
      "Head of Product",
      "Director of Product",
      "VP of Product",
      "Vice President, Product",
      "Chief Product Officer",
    ])
      expect(isSeniorTitle(t, policy)).toBe(true);
  });

  it("passes titles without configured senior markers", async () => {
    const { isSeniorTitle } = await import("./filter");
    for (const t of [
      "Product Manager",
      "Product Manager II",
      "Product Manager I - Growth",
      "Associate Product Manager",
      "Apprentice Product Manager",
      "Founding Product Manager",
      "Growth Product Manager",
      "Product Manager, Leadership Tools", // "leadership" must not trip "lead"
      "Product Manager, Payments",
    ])
      expect(isSeniorTitle(t, policy)).toBe(false);
  });

  it("follows a customized soft-exclude vocabulary", async () => {
    const { isSeniorTitle } = await import("./filter");
    const customized = {
      ...policy,
      title: { ...policy.title, softExclude: ["executive"] },
    };
    expect(isSeniorTitle("Executive Product Manager", customized)).toBe(true);
    expect(isSeniorTitle("Senior Product Manager", customized)).toBe(false);
  });
});
