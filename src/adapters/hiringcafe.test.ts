import { describe, expect, it } from "vitest";
import { z } from "zod";
import { hiringcafeAdapter } from "./hiringcafe";

/**
 * hiring.cafe adapter — offline normalize tests.
 *
 * ⚠️ The payloads are a hiring.cafe historically-observed shape, NOT a live
 * capture: the search endpoint is gated (401) and we do not evade it. These
 * validate the tolerant mapping logic. When access is ever obtained, capture
 * real fixtures and reconcile field names — the live response wins.
 */

const feedPostingSchema = z.object({
  draft: z.object({
    source: z.literal("hiringcafe"),
    title: z.string().min(1),
    locations: z.array(z.string()),
    workplaceType: z.enum(["remote", "hybrid", "onsite", "unknown"]),
    employmentType: z.string(),
    descriptionHtml: z.string(),
    applyUrl: z.string().url(),
    raw: z.unknown(),
  }),
  company: z.object({ name: z.string().min(1) }),
});

describe("hiringcafe adapter (documented-shape, offline)", () => {
  it("normalizes a posting and prefers the source ATS URL for the fingerprint", () => {
    const posting = hiringcafeAdapter.normalize({
      id: "abc",
      job_title: "Product Manager",
      company_name: "Acme",
      source_url: "https://boards.greenhouse.io/acme/jobs/55",
      apply_url: "https://hiring.cafe/job/abc",
      remote: true,
      locations: ["Remote - US"],
      posted_at: "2026-06-12T00:00:00Z",
      description: "<p>Own the roadmap.</p>",
    });
    feedPostingSchema.parse(posting);
    expect(posting.draft.applyUrl).toBe("https://boards.greenhouse.io/acme/jobs/55"); // source over aggregator
    expect(posting.draft.workplaceType).toBe("remote");
    expect(posting.company.name).toBe("Acme");
  });

  it("handles the nested-company + title alternates tolerantly", () => {
    const posting = hiringcafeAdapter.normalize({
      title: "Senior Product Manager",
      company: { name: "Globex" },
      url: "https://jobs.lever.co/globex/xyz",
      location: "New York, NY",
    });
    expect(posting.company.name).toBe("Globex");
    expect(posting.draft.locations).toContain("New York, NY");
  });

  it("skips a posting with no usable URL (never emits an invalid draft)", () => {
    expect(() => hiringcafeAdapter.normalize({ title: "PM", company: "X" })).toThrow();
  });
});
