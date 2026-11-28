import { describe, expect, it } from "vitest";
import {
  analyzeLocation,
  applyRules,
  residencyRestrictions,
  eligibilityFromVerdict,
  normalizeJob,
  type NormalizationInput,
} from "./normalize";
import { ILLUSTRATIVE_POLICY } from "./testing/policies";

const policy = ILLUSTRATIVE_POLICY;

function input(overrides: Partial<NormalizationInput>): NormalizationInput {
  return {
    title: "Product Manager",
    locations: [],
    descriptionHtml: "",
    workplaceType: "unknown",
    ...overrides,
  };
}

describe("analyzeLocation", () => {
  it.each([
    ["Remote - US", "remote", "us"],
    ["US Remote", "remote", "us"],
    ["Remote (US)", "remote", "us"],
    ["Anywhere", "remote", "unknown"],
    ["Remote, Italy", "remote", "non_us"],
    // North America includes Canada and Mexico, so it is not a US signal, and
    // a pattern for it would also match a bare "America", so "Latin America"
    // would read as US.
    ["Remote, North America", "remote", "unknown"],
    ["Remote, Latin America", "remote", "unknown"],
    ["London", "unknown", "non_us"],
    ["Hybrid", "hybrid", "unknown"],
    ["In-Office", "onsite", "unknown"],
  ] as const)("%s → wp=%s scope=%s", (location, wp, scope) => {
    const analysis = analyzeLocation(location);
    expect(analysis.workplaceType).toBe(wp);
    expect(analysis.scope).toBe(scope);
  });

  it.each([
    ["Austin, TX", "TX"],
    ["Salt Lake City, Utah", "UT"],
    ["Seattle", "WA"],
    ["New York, New York", "NY"],
    ["Washington, D.C.", "DC"],
    ["Charlotte, North Carolina", "NC"],
  ] as const)("%s → state %s", (location, state) => {
    expect(analyzeLocation(location).state).toBe(state);
  });

  it("does not read lowercase words as state codes", () => {
    expect(analyzeLocation("Remote in Europe").state).toBeNull();
  });
});

describe("applyRules — policy mapping (§7)", () => {
  it("remote US → eligible", () => {
    const out = applyRules(input({ locations: ["Remote - US"] }), policy);
    expect(out).toMatchObject({
      workplaceType: "remote",
      locationEligibility: "eligible",
      conclusive: true,
    });
  });

  it("hybrid CA → eligible; hybrid NY → soft; unlisted TX → ineligible", () => {
    expect(
      applyRules(input({ locations: ["San Francisco, CA"], workplaceType: "hybrid" }), policy)
        .locationEligibility,
    ).toBe("eligible");
    expect(
      applyRules(input({ locations: ["New York, NY"], workplaceType: "hybrid" }), policy)
        .locationEligibility,
    ).toBe("soft");
    expect(
      applyRules(input({ locations: ["Austin, TX"], workplaceType: "hybrid" }), policy)
        .locationEligibility,
    ).toBe("ineligible");
  });

  it("hybrid in a non-listed US state → ineligible (otherUs)", () => {
    const out = applyRules(
      input({ locations: ["Denver, CO"], workplaceType: "hybrid" }),
      policy,
    );
    expect(out.locationEligibility).toBe("ineligible");
    expect(out.conclusive).toBe(true);
  });

  it("non-US → ineligible", () => {
    const out = applyRules(input({ locations: ["Paris, France"] }), policy);
    expect(out.locationEligibility).toBe("ineligible");
    expect(out.conclusive).toBe(true);
  });

  it("multiple locations: best achievable wins", () => {
    const out = applyRules(
      input({
        locations: ["New York, NY (HQ)", "Miami, FL", "Remote (US)"],
        workplaceType: "hybrid",
      }),
      policy,
    );
    expect(out.locationEligibility).toBe("eligible");
    expect(out.workplaceType).toBe("remote");
  });

  it("bullet-separated multi-location strings (Figma style) pick the best option", () => {
    // The greenhouse adapter splits "A • B • C"; each part then resolves.
    const out = applyRules(
      input({ locations: ["San Francisco, CA", "New York, NY", "United States", "US"] }),
      policy,
    );
    expect(out.locationEligibility).toBe("eligible"); // CA is explicitly eligible
  });

  it("geo-less modifier strings qualify other locations without blocking", () => {
    const out = applyRules(input({ locations: ["Hybrid", "San Francisco, CA"] }), policy);
    expect(out).toMatchObject({
      workplaceType: "hybrid",
      locationEligibility: "eligible",
      conclusive: true,
    });
  });

  it("bare Remote is assumed US with reduced confidence", () => {
    const out = applyRules(input({ locations: ["Remote"] }), policy);
    expect(out.locationEligibility).toBe("eligible");
    expect(out.rule).toBe("bare_remote_assumed_us");
    expect(out.confidence).toBeLessThan(0.7);
  });

  it("ineligible best + unresolved location → inconclusive (classifier)", () => {
    const out = applyRules(input({ locations: ["Austin, TX", "US"] }), policy);
    expect(out.conclusive).toBe(false);
  });

  it("no locations, remote-first description → remote but inconclusive without US", () => {
    const out = applyRules(
      input({ descriptionHtml: "<p>We are a remote-first company.</p>" }),
      policy,
    );
    expect(out.workplaceType).toBe("remote");
    expect(out.conclusive).toBe(false);
  });

  it("no signal anywhere → inconclusive unknown", () => {
    const out = applyRules(input({ descriptionHtml: "<p>Great job.</p>" }), policy);
    expect(out.conclusive).toBe(false);
    expect(out.locationEligibility).toBe("unknown");
  });
});

describe("classifier fallback wiring", () => {
  it("uses the classifier only when rules are inconclusive", async () => {
    let calls = 0;
    const classify = async () => {
      calls += 1;
      return {
        workplaceType: "hybrid" as const,
        usEligible: true,
        states: ["CA"],
        confidence: 0.9,
      };
    };

    const conclusive = await normalizeJob(
      input({ locations: ["Remote - US"] }),
      policy,
      classify,
    );
    expect(conclusive.method).toBe("rules");
    expect(calls).toBe(0);

    const ambiguous = await normalizeJob(
      input({ locations: ["Austin, TX", "US"] }),
      policy,
      classify,
    );
    expect(calls).toBe(1);
    expect(ambiguous.method).toBe("classifier");
    expect(ambiguous.locationEligibility).toBe("eligible"); // CA from verdict
  });

  it("falls back to low-confidence rules result when the classifier returns null", async () => {
    const out = await normalizeJob(
      input({ locations: ["Austin, TX", "US"] }),
      policy,
      async () => null,
    );
    expect(out.method).toBe("rules");
    expect(out.confidence).toBeLessThanOrEqual(0.4);
  });

  it("maps verdicts through the policy", () => {
    expect(
      eligibilityFromVerdict(
        { workplaceType: "remote", usEligible: true, states: [], confidence: 1 },
        policy,
      ),
    ).toBe("eligible");
    expect(
      eligibilityFromVerdict(
        { workplaceType: "hybrid", usEligible: true, states: ["NY"], confidence: 1 },
        policy,
      ),
    ).toBe("soft");
    expect(
      eligibilityFromVerdict(
        { workplaceType: "onsite", usEligible: false, states: [], confidence: 1 },
        policy,
      ),
    ).toBe("ineligible");
  });
});

describe("non-US title guard (precision-first)", () => {
  const nonUs = policy.location.nonUs; // "ineligible" in the default policy

  // FIRES — explicit non-US title tag + weak US basis (aggregator mislabel).
  it.each([
    ["Senior Agent Product Manager - Germany", ["US"], "remote"], // the real Decagon case
    ["Product Manager (Berlin)", ["Remote"], "remote"],
    ["Product Manager - Remote (Europe)", ["US"], "remote"],
    ["Group PM, EMEA", ["United States"], "remote"],
  ] as const)("downgrades %s", async (title, locations, wp) => {
    const out = await normalizeJob(
      input({ title, locations: [...locations], workplaceType: wp }),
      policy,
    );
    expect(out.locationEligibility).toBe(nonUs);
    expect(out.rule).toContain("title_non_us");
  });

  // ABSTAINS — must NOT over-block genuine US roles.
  it.each([
    // Competing US signal in the tag.
    ["Product Manager - US & Germany", ["US"], "remote"],
    // Resolved US state/city → strong US basis wins, guard stays out.
    ["Product Manager - Germany", ["Austin, TX"], "onsite"],
    // Trailing tag is a role scope, not a bare place.
    ["Product Manager, Latin America Expansion", ["US"], "remote"],
    // A US city that collides in name is not in the non-US list.
    ["Product Manager - Austin", ["Remote"], "remote"],
    // No location tag at all.
    ["Product Manager", ["US"], "remote"],
    // Genuine US-remote role, ordinary title.
    ["Senior Product Manager", ["Remote - US"], "remote"],
  ] as const)("leaves %s alone", async (title, locations, wp) => {
    const out = await normalizeJob(
      input({ title, locations: [...locations], workplaceType: wp }),
      policy,
    );
    expect(out.rule).not.toContain("title_non_us");
  });
});

describe("location leaks that must not read as remote-US", () => {
  /**
   * Each case below is a real-world location string that must not read as
   * remote-US eligible. The mechanism is the same every time: an unresolved
   * foreign place yields scope "unknown", and "unknown plus remote" must not
   * be assumed to be the US.
   */

  it("a foreign salary settles the country question that Remote leaves open", () => {
    // Strava: "based in the UK or NYC", salary in GBP, escalated as eligible.
    const out = applyRules(
      input({ locations: ["Remote"], workplaceType: "remote", compCurrency: "GBP" }),
      policy,
    );
    expect(out.locationEligibility).toBe("ineligible");
    expect(out.rule).toBe("non_usd_currency_gbp");
    expect(out.locationFlags).toContain("non_us_currency");
  });

  it("does not override an explicit US location just because a currency is foreign", () => {
    // A US role whose posted band happens to be quoted in CAD for a Canadian
    // sibling listing must not be thrown away.
    const out = applyRules(
      input({ locations: ["Remote - US", "Toronto, Canada"], compCurrency: "CAD" }),
      policy,
    );
    expect(out.locationEligibility).toBe("eligible");
  });

  it("USD and an absent currency both change nothing", () => {
    for (const compCurrency of ["USD", "usd", null, undefined]) {
      expect(
        applyRules(input({ locations: ["Remote"], compCurrency }), policy).locationEligibility,
      ).toBe("eligible");
    }
  });

  it("records that a non-US option was listed instead of discarding it", () => {
    // Mercury: locations ["Canada","USA"], escalated instant. Still eligible,
    // since a US option genuinely exists, but the fact is no longer thrown away.
    const out = applyRules(
      input({ locations: ["Canada", "USA"], workplaceType: "remote" }),
      policy,
    );
    expect(out.locationEligibility).toBe("eligible");
    expect(out.locationFlags).toContain("multi_region");
  });

  it("does not flag multi_region when every option is US", () => {
    const out = applyRules(input({ locations: ["Remote - US", "Austin, TX"] }), policy);
    expect(out.locationFlags ?? []).not.toContain("multi_region");
  });

  it("stops reading a distributed team as a remote one", () => {
    expect(analyzeLocation("Distributed").workplaceType).toBe("unknown");
    expect(analyzeLocation("Remote - Distributed").workplaceType).toBe("remote");
  });
});

describe("residencyRestrictions", () => {
  it("catches a stated residency requirement in the body", () => {
    expect(residencyRestrictions("<p>You must reside in Canada to be considered.</p>")).toEqual([
      "canada",
    ]);
    expect(residencyRestrictions("<p>Hiring Remotely in Canada</p>")).toEqual(["canada"]);
  });

  it("ignores a restriction TO the US, which confirms eligibility", () => {
    expect(residencyRestrictions("<p>You must reside in the United States.</p>")).toEqual([]);
    expect(residencyRestrictions("<p>Candidates must be located in the US.</p>")).toEqual([]);
  });

  it("is not fooled by a negated clause", () => {
    // Real phrasing from the corpus. Without the negation guard this reads as
    // a requirement to live in France.
    expect(
      residencyRestrictions(
        "<p>We are unable to consider applications from candidates who must reside in France.</p>",
      ),
    ).toEqual([]);
  });

  it("does not fire on the softer form that describes a team rather than a candidate", () => {
    // A measured pass over the corpus found "based in X" is roughly 60% false
    // alarms, including a currently-escalated posting whose engineering team is
    // "partly based in China". The model reads the body and records the remote
    // gate itself, so precision wins here.
    expect(
      residencyRestrictions("<p>Our engineering team is partly based in China.</p>"),
    ).toEqual([]);
  });

  it("flows into the rules output as evidence", () => {
    const out = applyRules(
      input({
        locations: ["Remote"],
        descriptionHtml: "<p>Applicants must reside in Canada.</p>",
      }),
      policy,
    );
    expect(out.locationFlags?.some((f) => f.startsWith("residency_restricted:"))).toBe(true);
  });
});
