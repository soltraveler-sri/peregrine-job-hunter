import { describe, expect, it } from "vitest";
import { applyRules } from "./normalize";
import { companyFilterPolicy } from "./pipeline";
import { DATA_SCIENCE_POLICY } from "./testing/policies";
import type { FilterPolicy } from "./types";
import { filterPolicySchema } from "./types";

const onsiteDenver = {
  title: "Data Scientist",
  locations: ["Denver, CO"],
  descriptionHtml: "",
  workplaceType: "onsite" as const,
};

function withRelax(relax: boolean): FilterPolicy {
  return {
    ...DATA_SCIENCE_POLICY,
    location: { ...DATA_SCIENCE_POLICY.location, otherUs: "ineligible", watchlistRelaxOtherUs: relax },
  };
}

describe("companyFilterPolicy (location.watchlistRelaxOtherUs)", () => {
  it("defaults to false when a targeting file omits it", () => {
    const location: Record<string, unknown> = { ...DATA_SCIENCE_POLICY.location };
    delete location.watchlistRelaxOtherUs;
    const parsed = filterPolicySchema.parse({ ...DATA_SCIENCE_POLICY, location });
    expect(parsed.location.watchlistRelaxOtherUs).toBe(false);
  });

  it("off: a watchlist company's unlisted-state on-site role stays ineligible", () => {
    const policy = companyFilterPolicy(withRelax(false), "watchlist");
    expect(policy.location.otherUs).toBe("ineligible");
    expect(applyRules(onsiteDenver, policy).locationEligibility).toBe("ineligible");
  });

  it("on: a watchlist company's unlisted-state on-site role reads as soft", () => {
    const policy = companyFilterPolicy(withRelax(true), "watchlist");
    expect(policy.location.otherUs).toBe("soft");
    expect(applyRules(onsiteDenver, policy).locationEligibility).toBe("soft");
    // Non-US and the per-state settings are untouched.
    expect(policy.location.nonUs).toBe("ineligible");
    expect(policy.location.hybridOrOnsiteStates).toEqual(DATA_SCIENCE_POLICY.location.hybridOrOnsiteStates);
  });

  it("on: a company that is not on the watchlist keeps the configured policy", () => {
    const base = withRelax(true);
    expect(companyFilterPolicy(base, "discovered")).toBe(base);
    expect(companyFilterPolicy(base, null)).toBe(base);
  });

  it("on: leaves a non-ineligible otherUs as configured", () => {
    const base: FilterPolicy = {
      ...withRelax(true),
      location: { ...withRelax(true).location, otherUs: "exceptional_only" },
    };
    expect(companyFilterPolicy(base, "watchlist").location.otherUs).toBe("exceptional_only");
  });
});
