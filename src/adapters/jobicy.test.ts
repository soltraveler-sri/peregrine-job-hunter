import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { jobicyAdapter } from "./jobicy";

/**
 * Jobicy adapter — offline normalize tests against a REAL captured fixture
 * (fixtures/jobicy/product-manager.json, captured 2026-06-13). Unlike the
 * theirstack/hiringcafe tests (documented-shape, no live access), this is live
 * data: the live response wins, so re-capture and reconcile if Jobicy's shape
 * drifts.
 */

const feedPostingSchema = z.object({
  draft: z.object({
    source: z.literal("jobicy"),
    title: z.string().min(1),
    locations: z.array(z.string()),
    workplaceType: z.enum(["remote", "hybrid", "onsite", "unknown"]),
    employmentType: z.string(),
    descriptionHtml: z.string(),
    applyUrl: z.string().url(),
    postedAt: z.string().optional(),
    raw: z.unknown(),
  }),
  company: z.object({ name: z.string().min(1) }),
});

const fixture = JSON.parse(
  readFileSync("fixtures/jobicy/product-manager.json", "utf8"),
) as { jobs: unknown[] };

describe("jobicy adapter (real fixture, offline)", () => {
  it("normalizes every fixture posting to a valid FeedPosting", () => {
    expect(fixture.jobs.length).toBeGreaterThan(0);
    for (const raw of fixture.jobs) {
      const posting = jobicyAdapter.normalize(raw);
      feedPostingSchema.parse(posting); // throws on any invalid mapping
      expect(posting.draft.workplaceType).toBe("remote"); // Jobicy is remote-only
      expect(posting.draft.applyUrl).toMatch(/^https?:\/\//);
    }
  });

  it("carries a real postedAt (freshness input) on postings that have pubDate", () => {
    const withDate = fixture.jobs
      .map((raw) => jobicyAdapter.normalize(raw))
      .filter((p) => p.draft.postedAt);
    expect(withDate.length).toBeGreaterThan(0);
    // Every emitted postedAt is a valid ISO instant.
    for (const p of withDate) expect(Number.isNaN(Date.parse(p.draft.postedAt!))).toBe(false);
  });

  it("surfaces the product-manager inventory the tag filter returns", () => {
    const pm = fixture.jobs
      .map((raw) => jobicyAdapter.normalize(raw))
      .filter((p) => /product (manager|owner)/i.test(p.draft.title));
    expect(pm.length).toBeGreaterThan(0); // the whole reason we chose Jobicy
  });
});

describe("jobicy adapter (mapping edge cases)", () => {
  it("splits a comma-joined jobGeo into discrete location tokens", () => {
    const posting = jobicyAdapter.normalize({
      jobTitle: "Product Manager",
      companyName: "Acme",
      url: "https://jobicy.com/jobs/1-product-manager",
      jobGeo: "Canada,  USA",
      jobType: ["Full-Time"],
      pubDate: "2026-06-10T00:00:00+00:00",
    });
    expect(posting.draft.locations).toEqual(["Canada", "USA"]); // double-space trimmed
    expect(posting.draft.employmentType).toBe("full_time");
  });

  it("maps jobType variants (array or string) and unknown gracefully", () => {
    expect(
      jobicyAdapter.normalize({ jobTitle: "PM", companyName: "X", url: "https://jobicy.com/jobs/2", jobType: "Contract" })
        .draft.employmentType,
    ).toBe("contract");
    expect(
      jobicyAdapter.normalize({ jobTitle: "PM", companyName: "X", url: "https://jobicy.com/jobs/3", jobType: [] })
        .draft.employmentType,
    ).toBe("unknown");
  });

  it("throws (skips the posting) when there is no usable URL or title", () => {
    expect(() => jobicyAdapter.normalize({ jobTitle: "PM", companyName: "X" })).toThrow();
    expect(() =>
      jobicyAdapter.normalize({ companyName: "X", url: "https://jobicy.com/jobs/4" }),
    ).toThrow();
  });
});
