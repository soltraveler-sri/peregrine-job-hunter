import { describe, expect, it } from "vitest";
import { classifyJobFreshness, HOUR_MS } from "./freshness";
import { workdayDatePrecision } from "@/adapters/workday";
import type { FreshnessPolicy } from "./types";

/**
 * A Workday row first seen late. Every
 * date is supplied, so the verdict never moves with the wall clock.
 */

const policy = { instantMaxAgeHours: 24, maxIngestAgeHours: 48 } as FreshnessPolicy;
const now = new Date("2026-09-24T18:00:00Z");
const daysBefore = (n: number) => new Date(now.getTime() - n * 24 * HOUR_MS);

describe("an estimated Workday date on a row first seen late", () => {
  it("is scored as aging, never instant, for one ingest window from first sight (before: stale, never scored)", () => {
    const verdict = classifyJobFreshness(
      { postedAt: daysBefore(5), postedAtPrecision: "unknown", firstSeenAt: new Date(now.getTime() - HOUR_MS) },
      now,
      policy,
      { isBaselinePoll: false },
    );
    expect(verdict.verdict).toBe("aging");
    // The effective date stays the posting's own, so routing vetoes an instant alert.
    expect(verdict.effectiveAt!.getTime()).toBeLessThan(now.getTime() - 24 * HOUR_MS);
  });

  it("then ages normally: stale once the ingest window from first sight has passed", () => {
    const verdict = classifyJobFreshness(
      { postedAt: daysBefore(8), postedAtPrecision: "unknown", firstSeenAt: daysBefore(3) },
      now,
      policy,
      { isBaselinePoll: false },
    );
    expect(verdict.verdict).toBe("stale");
  });

  it("keeps grounding a baseline poll's back-catalog", () => {
    const verdict = classifyJobFreshness(
      { postedAt: daysBefore(5), postedAtPrecision: "unknown", firstSeenAt: now },
      now,
      policy,
      { isBaselinePoll: true },
    );
    expect(verdict.verdict).toBe("stale");
  });

  it("an estimate that reads fresh stays fresh", () => {
    const verdict = classifyJobFreshness(
      { postedAt: new Date("2026-09-24T00:00:00Z"), postedAtPrecision: "unknown", firstSeenAt: now },
      now,
      policy,
      { isBaselinePoll: false },
    );
    expect(verdict.verdict).toBe("fresh");
  });

  it("does not change a calendar-day or exact date", () => {
    for (const postedAtPrecision of ["day", "exact"] as const) {
      const verdict = classifyJobFreshness(
        { postedAt: daysBefore(5), postedAtPrecision, firstSeenAt: new Date(now.getTime() - HOUR_MS) },
        now,
        policy,
        { isBaselinePoll: false },
      );
      expect(verdict.verdict).toBe("stale");
    }
  });

  it("holds across the US DST change (2026-11-01)", () => {
    const after = new Date("2026-11-02T15:00:00Z");
    const verdict = classifyJobFreshness(
      { postedAt: new Date("2026-10-28T00:00:00Z"), postedAtPrecision: "unknown", firstSeenAt: new Date("2026-11-02T10:00:00Z") },
      after,
      policy,
      { isBaselinePoll: false },
    );
    expect(verdict.verdict).toBe("aging");
  });
});

describe("workdayDatePrecision", () => {
  it("marks a detail startDate as a calendar day and a relative postedOn as an estimate", () => {
    expect(workdayDatePrecision("2026-09-20", "Posted 4 Days Ago", "2026-09-24T12:00:00Z")).toBe("day");
    expect(workdayDatePrecision(null, "Posted 4 Days Ago", "2026-09-24T12:00:00Z")).toBe("unknown");
    expect(workdayDatePrecision(null, null, "2026-09-24T12:00:00Z")).toBeUndefined();
  });
});
