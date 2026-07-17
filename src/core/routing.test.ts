import { describe, expect, it } from "vitest";
import { computeRoute, computeEscalation, INSTANT_FRESHNESS_MS } from "./routing";
import {
  DEFAULT_FILTER_POLICY,
  DEFAULT_SENIORITY_POLICY,
  type CompanyScale,
  type SeniorityPolicy,
} from "./types";

const policy = DEFAULT_FILTER_POLICY; // instantMin 6, digestMin 4, exceptionalOnlyMin 9

describe("computeRoute (§7-8)", () => {
  it("eligible: instant at ≥6, digest 4-5, none <4", () => {
    expect(computeRoute(7, "eligible", policy)).toBe("instant");
    expect(computeRoute(6, "eligible", policy)).toBe("instant");
    expect(computeRoute(5, "eligible", policy)).toBe("digest");
    expect(computeRoute(4, "eligible", policy)).toBe("digest");
    expect(computeRoute(3, "eligible", policy)).toBe("none");
  });

  it("soft: instant threshold raised by one", () => {
    expect(computeRoute(7, "soft", policy)).toBe("instant");
    expect(computeRoute(6, "soft", policy)).toBe("digest");
  });

  it("exceptional_only: instant only at ≥9", () => {
    expect(computeRoute(9, "exceptional_only", policy)).toBe("instant");
    expect(computeRoute(8, "exceptional_only", policy)).toBe("digest");
    expect(computeRoute(3, "exceptional_only", policy)).toBe("none");
  });

  it("unknown eligibility uses the base threshold", () => {
    expect(computeRoute(6, "unknown", policy)).toBe("instant");
    expect(computeRoute(5, "unknown", policy)).toBe("digest");
  });

  it("no score (cap exceeded / enrichment failed) → digest", () => {
    expect(computeRoute(null, "eligible", policy)).toBe("digest");
    expect(computeRoute(null, "exceptional_only", policy)).toBe("digest");
  });
});

describe("freshness gate (DESIGN-V2 §5.5–5.6 — live + backfill)", () => {
  const now = new Date("2026-06-13T12:00:00Z");
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 60 * 60 * 1000);

  it("no freshness arg → no gate (instant stays instant)", () => {
    expect(computeRoute(9, "eligible", policy)).toBe("instant");
  });

  it("fresh (<24h) high score still routes instant", () => {
    expect(computeRoute(9, "eligible", policy, { effectiveAt: hoursAgo(1), now })).toBe(
      "instant",
    );
    expect(computeRoute(9, "eligible", policy, { effectiveAt: hoursAgo(23), now })).toBe(
      "instant",
    );
  });

  it("stale (>24h) high score is downgraded to digest", () => {
    expect(computeRoute(9, "eligible", policy, { effectiveAt: hoursAgo(25), now })).toBe(
      "digest",
    );
    expect(computeRoute(10, "soft", policy, { effectiveAt: hoursAgo(48), now })).toBe("digest");
  });

  it("the 24h boundary is exclusive (exactly 24h still instant)", () => {
    const at24h = new Date(now.getTime() - INSTANT_FRESHNESS_MS);
    expect(computeRoute(9, "eligible", policy, { effectiveAt: at24h, now })).toBe("instant");
    const justOver = new Date(now.getTime() - INSTANT_FRESHNESS_MS - 1);
    expect(computeRoute(9, "eligible", policy, { effectiveAt: justOver, now })).toBe("digest");
  });

  it("maxInstantAgeMs override tightens the window", () => {
    const twoHoursMs = 2 * 60 * 60 * 1000;
    expect(
      computeRoute(9, "eligible", policy, {
        effectiveAt: hoursAgo(1),
        now,
        maxInstantAgeMs: twoHoursMs,
      }),
    ).toBe("instant");
    expect(
      computeRoute(9, "eligible", policy, {
        effectiveAt: hoursAgo(3),
        now,
        maxInstantAgeMs: twoHoursMs,
      }),
    ).toBe("digest");
  });

  it("freshness only downgrades instant — digest/none are untouched", () => {
    // A mid score routes digest regardless of age; freshness never upgrades.
    expect(computeRoute(5, "eligible", policy, { effectiveAt: hoursAgo(1), now })).toBe(
      "digest",
    );
    expect(computeRoute(5, "eligible", policy, { effectiveAt: hoursAgo(99), now })).toBe(
      "digest",
    );
    expect(computeRoute(2, "eligible", policy, { effectiveAt: hoursAgo(99), now })).toBe(
      "none",
    );
    // A null score is already digest; staleness is moot.
    expect(computeRoute(null, "eligible", policy, { effectiveAt: hoursAgo(99), now })).toBe(
      "digest",
    );
  });
});

describe("computeRoute — deterministic escalation (accessible PM roles)", () => {
  const escalate = { escalate: true };
  const fresh = {
    effectiveAt: new Date(1000),
    now: new Date(1000 + 60_000),
    maxInstantAgeMs: INSTANT_FRESHNESS_MS,
  };
  const stale = {
    effectiveAt: new Date(0),
    now: new Date(INSTANT_FRESHNESS_MS + 60_000),
    maxInstantAgeMs: INSTANT_FRESHNESS_MS,
  };

  it("escalates a sub-instant score to instant", () => {
    expect(computeRoute(4, "eligible", policy)).toBe("digest"); // baseline
    expect(computeRoute(4, "eligible", policy, undefined, escalate)).toBe("instant");
    expect(computeRoute(5, "soft", policy, undefined, escalate)).toBe("instant");
  });

  it("still respects the freshness gate — a stale escalated role downgrades to digest", () => {
    expect(computeRoute(5, "eligible", policy, fresh, escalate)).toBe("instant");
    expect(computeRoute(5, "eligible", policy, stale, escalate)).toBe("digest");
  });

  it("escalate=false leaves normal routing untouched", () => {
    expect(computeRoute(4, "eligible", policy, undefined, { escalate: false })).toBe("digest");
    expect(computeRoute(3, "eligible", policy, undefined, { escalate: false })).toBe("none");
  });
});

describe("computeEscalation (policy-driven, seniority model-first)", () => {
  const gate = (
    title: string,
    minPmYearsRequired: number | null,
    companyScale: CompanyScale,
    score = 6,
    seniorityPolicy: SeniorityPolicy = DEFAULT_SENIORITY_POLICY,
  ) =>
    computeEscalation({
      title,
      minPmYearsRequired,
      companyScale,
      score,
      digestMin: 4,
      filterPolicy: policy,
      seniorityPolicy,
    });

  it("non-senior accessible PM roles escalate exactly as before, at any company scale", () => {
    for (const scale of ["startup", "midsize", "large", "unknown"] as const) {
      expect(gate("Product Manager", null, scale)).toEqual({ escalate: true });
      expect(gate("Product Manager II", 3, scale)).toEqual({ escalate: true });
    }
  });

  it("the carve-out: senior at a genuinely small startup with a sub-5y (or unstated) bar gets the boost", () => {
    expect(gate("Senior Product Manager", 4, "startup")).toEqual({ escalate: true });
    // Seed-stage postings often state no bar for a first-PM seat.
    expect(gate("Senior Product Manager", null, "startup")).toEqual({ escalate: true });
  });

  it("senior outside the carve-out is simply not boosted — never blocked", () => {
    for (const [title, years, scale] of [
      ["Senior Product Manager", 3, "large"],
      ["Senior Product Manager", null, "midsize"],
      ["Lead Product Manager", 2, "unknown"],
      ["Senior Product Manager", 5, "startup"], // ≥5y bar even at a startup
    ] as const) {
      expect(gate(title, years, scale)).toEqual({ escalate: false });
    }
  });

  it("model-first: an unboosted senior role still routes instant when the model scores it there", () => {
    // No deterministic cap exists — the score alone decides (a few senior
    // false positives are acceptable; a starved Slack is not).
    const noBoost = gate("Senior Product Manager", 8, "large", 8);
    expect(noBoost.escalate).toBe(false);
    expect(computeRoute(8, "eligible", policy, undefined, noBoost)).toBe("instant");
    // And a digest-band senior score stays a digest item, never dropped.
    expect(computeRoute(5, "eligible", policy, undefined, noBoost)).toBe("digest");
  });

  it("escalation still requires a plausible fit (score ≥ digestMin)", () => {
    expect(gate("Product Manager", null, "large", 3).escalate).toBe(false);
    expect(gate("Senior Product Manager", 2, "startup", 3).escalate).toBe(false);
  });

  it("uses configurable experience and carve-out thresholds", () => {
    expect(
      gate("Product Manager", 3, "large", 5, {
        ...DEFAULT_SENIORITY_POLICY,
        accessiblePmMaxYears: 3,
      }).escalate,
    ).toBe(false);
    expect(
      gate("Senior Product Manager", 2, "startup", 5, {
        ...DEFAULT_SENIORITY_POLICY,
        smallCompanyCarveOut: false,
      }).escalate,
    ).toBe(false);
    expect(
      gate("Product Manager", 2, "large", 5, {
        ...DEFAULT_SENIORITY_POLICY,
        escalateAccessibleRoles: false,
      }).escalate,
    ).toBe(false);
  });
});
