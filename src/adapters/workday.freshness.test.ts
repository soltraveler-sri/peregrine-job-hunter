import { describe, expect, it } from "vitest";
import { parsePostedOnDaysAgo, workdayPostedDay } from "./workday";
import { classifyJobFreshness } from "@/core/freshness";

/**
 * Workday rows without a detail fetch this cycle carry no posted date; without
 * the list's relative `postedOn`, they would fall back to first-seen and read
 * as maximally fresh, so a months-old listing newly matched by a search term
 * could fire an instant alert.
 */

const policy = { maxIngestAgeHours: 48, instantMaxAgeHours: 24 };
const fetchedAt = "2026-09-23T15:00:00.000Z";
const now = new Date("2026-09-23T15:05:00.000Z");

const verdictFor = (postedOn: string | null, startDate: string | null = null) => {
  const postedAt = workdayPostedDay(startDate, postedOn, fetchedAt);
  return classifyJobFreshness(
    {
      postedAt: postedAt ? new Date(postedAt) : null,
      firstSeenAt: now,
      postedAtPrecision: postedAt ? "day" : null,
    },
    now,
    policy,
    { isBaselinePoll: false },
  ).verdict;
};

describe("Workday posted dates", () => {
  it("reads the relative postedOn strings", () => {
    expect(parsePostedOnDaysAgo("Posted Today")).toBe(0);
    expect(parsePostedOnDaysAgo("Posted Yesterday")).toBe(1);
    expect(parsePostedOnDaysAgo("Posted 9 Days Ago")).toBe(9);
    expect(parsePostedOnDaysAgo("Posted 30+ Days Ago")).toBe(30);
    expect(parsePostedOnDaysAgo("something else")).toBeNull();
  });

  it("no longer lets a month-old listing with no detail read as fresh (the defect)", () => {
    expect(verdictFor("Posted 30+ Days Ago")).toBe("stale");
    expect(verdictFor("Posted 9 Days Ago")).toBe("stale");
  });

  it("keeps a listing posted today fresh", () => {
    expect(verdictFor("Posted Today")).toBe("fresh");
  });

  it("reads the detail's bare startDate as a calendar day, not an exact midnight", () => {
    expect(workdayPostedDay("2026-09-23", "Posted 30+ Days Ago", fetchedAt)).toBe("2026-09-23T00:00:00.000Z");
    expect(verdictFor(null, "2026-09-23")).toBe("fresh");
  });

  it("returns no date only when neither source can be read", () => {
    expect(workdayPostedDay(null, null, fetchedAt)).toBeUndefined();
  });
});
