import { describe, expect, it } from "vitest";
import { computeRoute, INSTANT_FRESHNESS_MS } from "./routing";
import { ILLUSTRATIVE_POLICY } from "./testing/policies";

const policy = ILLUSTRATIVE_POLICY; // instantMin 6, digestMin 4, exceptionalOnlyMin 9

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

  it("routes purely on score + freshness, with no title-based promotion", () => {
    // A sub-instant score is a digest item regardless of title/seniority.
    expect(computeRoute(4, "eligible", policy)).toBe("digest");
    expect(computeRoute(3, "eligible", policy)).toBe("none");
    // An instant-band score still routes instant, subject to the freshness gate.
    const stale = {
      effectiveAt: new Date(0),
      now: new Date(INSTANT_FRESHNESS_MS + 60_000),
      maxInstantAgeMs: INSTANT_FRESHNESS_MS,
    };
    expect(computeRoute(8, "eligible", policy)).toBe("instant");
    expect(computeRoute(8, "eligible", policy, stale)).toBe("digest");
  });
});

describe("instant veto (2026-09)", () => {
  const policy = {
    ...ILLUSTRATIVE_POLICY,
    routing: { instantMin: 7, digestMin: 4, exceptionalOnlyMin: 9 },
  };

  it("routes an unverifiable or gate-failed posting to digest, never instant", () => {
    expect(computeRoute(9, "eligible", policy, undefined, { forbidInstant: true })).toBe(
      "digest",
    );
  });

  it("leaves the digest and silence tiers untouched", () => {
    expect(computeRoute(5, "eligible", policy, undefined, { forbidInstant: true })).toBe(
      "digest",
    );
    expect(computeRoute(3, "eligible", policy, undefined, { forbidInstant: true })).toBe("none");
  });

  it("is off by default, so nothing changes without the veto", () => {
    expect(computeRoute(9, "eligible", policy)).toBe("instant");
    expect(computeRoute(9, "eligible", policy, undefined, {})).toBe("instant");
  });
});
