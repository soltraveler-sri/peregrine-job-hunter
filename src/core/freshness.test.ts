import { describe, expect, it } from "vitest";
import { ageVerdict, classifyJobFreshness, effectivePostedAt, HOUR_MS } from "./freshness";
import { DEFAULT_FRESHNESS_POLICY } from "./types";

const policy = DEFAULT_FRESHNESS_POLICY; // maxIngest 72h, instant 24h
const now = new Date("2026-06-13T12:00:00Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * HOUR_MS);

describe("effectivePostedAt (DESIGN-V2 §5.6)", () => {
  const firstSeenAt = hoursAgo(1);

  it("prefers the source postedAt when present", () => {
    const postedAt = hoursAgo(100);
    expect(effectivePostedAt({ postedAt, firstSeenAt }, { isBaselinePoll: false })).toBe(
      postedAt,
    );
    // baseline doesn't matter when postedAt exists
    expect(effectivePostedAt({ postedAt, firstSeenAt }, { isBaselinePoll: true })).toBe(
      postedAt,
    );
  });

  it("falls back to firstSeenAt off a baseline poll (steady state)", () => {
    expect(effectivePostedAt({ postedAt: null, firstSeenAt }, { isBaselinePoll: false })).toBe(
      firstSeenAt,
    );
  });

  it("returns null on a baseline poll with no postedAt (unknown age)", () => {
    // The crux: on first poll firstSeenAt is 'now' for the whole back-catalog,
    // so a missing postedAt must NOT be trusted as fresh.
    expect(
      effectivePostedAt({ postedAt: null, firstSeenAt: now }, { isBaselinePoll: true }),
    ).toBeNull();
  });
});

describe("ageVerdict", () => {
  it("fresh within the instant window", () => {
    expect(ageVerdict(hoursAgo(0), now, policy)).toBe("fresh");
    expect(ageVerdict(hoursAgo(23), now, policy)).toBe("fresh");
  });

  it("aging between instant and ingest ceilings", () => {
    expect(ageVerdict(hoursAgo(25), now, policy)).toBe("aging");
    expect(ageVerdict(hoursAgo(71), now, policy)).toBe("aging");
  });

  it("stale past the ingest ceiling", () => {
    expect(ageVerdict(hoursAgo(73), now, policy)).toBe("stale");
    expect(ageVerdict(hoursAgo(24 * 30), now, policy)).toBe("stale");
  });

  it("unknown age (null) is stale", () => {
    expect(ageVerdict(null, now, policy)).toBe("stale");
  });

  it("boundaries are inclusive of the window (exactly at threshold is not yet over)", () => {
    expect(ageVerdict(new Date(now.getTime() - 24 * HOUR_MS), now, policy)).toBe("fresh");
    expect(ageVerdict(new Date(now.getTime() - 24 * HOUR_MS - 1), now, policy)).toBe("aging");
    expect(ageVerdict(new Date(now.getTime() - 72 * HOUR_MS), now, policy)).toBe("aging");
    expect(ageVerdict(new Date(now.getTime() - 72 * HOUR_MS - 1), now, policy)).toBe("stale");
  });

  it("future-dated postings (clock skew) read as fresh", () => {
    expect(ageVerdict(new Date(now.getTime() + 5 * HOUR_MS), now, policy)).toBe("fresh");
  });
});

describe("classifyJobFreshness — the scenarios that drove the fix", () => {
  it("steady-state new posting (no postedAt, just ingested) → fresh, instant-eligible", () => {
    const r = classifyJobFreshness({ postedAt: null, firstSeenAt: now }, now, policy, {
      isBaselinePoll: false,
    });
    expect(r.verdict).toBe("fresh");
  });

  it("cold-start backlog with old postedAt → stale, never alerts/spends", () => {
    const r = classifyJobFreshness({ postedAt: hoursAgo(96), firstSeenAt: now }, now, policy, {
      isBaselinePoll: true,
    });
    expect(r.verdict).toBe("stale");
  });

  it("cold-start backlog with NO postedAt → stale (unknown age, suppressed)", () => {
    const r = classifyJobFreshness({ postedAt: null, firstSeenAt: now }, now, policy, {
      isBaselinePoll: true,
    });
    expect(r.verdict).toBe("stale");
  });

  it("cold-start genuinely fresh posting (recent postedAt) → fresh, can still alert", () => {
    const r = classifyJobFreshness({ postedAt: hoursAgo(1), firstSeenAt: now }, now, policy, {
      isBaselinePoll: true,
    });
    expect(r.verdict).toBe("fresh");
    expect(r.effectiveAt).toEqual(hoursAgo(1));
  });

  it("republished old posting on the live path (old postedAt) → stale", () => {
    // A board unpublishes then republishes a months-old role: new fingerprint,
    // but its postedAt is old, so the gate suppresses it.
    const r = classifyJobFreshness(
      { postedAt: hoursAgo(24 * 14), firstSeenAt: now },
      now,
      policy,
      {
        isBaselinePoll: false,
      },
    );
    expect(r.verdict).toBe("stale");
  });
});

describe("day-granular posted dates", () => {
  const policy = { maxIngestAgeHours: 48, instantMaxAgeHours: 24 };
  const live = { isBaselinePoll: false };
  const day = (iso: string) => new Date(iso);

  it("does not charge a posting for the hours before it could have been posted", () => {
    // TheirStack gives a bare date, which parses to midnight UTC. Captured on
    // the FOLLOWING UTC day at 13:01, measuring from midnight made this read as
    // 37 hours old and demoted a score-9 posting to digest. Measuring from the
    // latest time the date permits reads it as 13 hours old.
    const verdict = classifyJobFreshness(
      {
        postedAt: day("2026-08-31T00:00:00Z"),
        firstSeenAt: day("2026-09-01T13:01:00Z"),
        postedAtPrecision: "day",
      },
      day("2026-09-01T13:05:00Z"),
      policy,
      live,
    );
    expect(verdict.verdict).toBe("fresh");
  });

  it("keeps the old behaviour for an exact timestamp", () => {
    const verdict = classifyJobFreshness(
      {
        postedAt: day("2026-08-31T00:00:00Z"),
        firstSeenAt: day("2026-09-01T13:01:00Z"),
        postedAtPrecision: "exact",
      },
      day("2026-09-01T13:05:00Z"),
      policy,
      live,
    );
    expect(verdict.verdict).toBe("aging");
  });

  it("never claims a posting is newer than the moment it was first seen", () => {
    const verdict = classifyJobFreshness(
      {
        postedAt: day("2026-09-01T00:00:00Z"),
        firstSeenAt: day("2026-09-01T09:00:00Z"),
        postedAtPrecision: "day",
      },
      day("2026-09-02T12:00:00Z"),
      policy,
      live,
    );
    expect(verdict.effectiveAt?.toISOString()).toBe("2026-09-01T09:00:00.000Z");
    expect(verdict.verdict).toBe("aging");
  });

  it("still grounds a genuinely old day-dated posting", () => {
    const verdict = classifyJobFreshness(
      {
        postedAt: day("2026-08-20T00:00:00Z"),
        firstSeenAt: day("2026-09-01T13:01:00Z"),
        postedAtPrecision: "day",
      },
      day("2026-09-01T13:05:00Z"),
      policy,
      live,
    );
    expect(verdict.verdict).toBe("stale");
  });
});
