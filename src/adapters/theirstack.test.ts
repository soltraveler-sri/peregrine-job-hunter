import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { theirstackAdapter } from "./theirstack";

/**
 * TheirStack adapter — offline normalize tests.
 *
 * ✅ Field names verified against a live capture (2026-07-06,
 * fixtures/theirstack/search.json). The hand-written cases below exercise the
 * mapping edges (URL preference, remote/hybrid, missing URL); the fixture suite
 * at the bottom asserts the adapter normalizes every real captured posting.
 */

// Minimal stand-in for the FeedPosting draft contract (companyRef is stamped
// by the orchestrator, not the adapter).
const feedPostingSchema = z.object({
  draft: z.object({
    source: z.literal("theirstack"),
    title: z.string().min(1),
    locations: z.array(z.string()),
    workplaceType: z.enum(["remote", "hybrid", "onsite", "unknown"]),
    employmentType: z.string(),
    descriptionHtml: z.string(),
    applyUrl: z.string().url(),
    postedAt: z.string().optional(),
    raw: z.unknown(),
  }),
  company: z.object({
    name: z.string().min(1),
    website: z.string().optional(),
  }),
});

describe("theirstack adapter (documented-shape, offline)", () => {
  it("normalizes a posting into a valid FeedPosting and prefers the direct ATS URL", () => {
    const raw = {
      id: 12345,
      job_title: "Product Manager",
      url: "https://boards.greenhouse.io/acme/jobs/4567",
      source_url: "https://theirstack.com/job/12345",
      description: "<p>Own the roadmap.</p>",
      location: "San Francisco, CA",
      country_code: "US",
      remote: false,
      date_posted: "2026-06-12",
      company: "Acme",
      company_object: { name: "Acme Inc", domain: "acme.com", url: "https://acme.com/careers" },
    };
    const posting = theirstackAdapter.normalize(raw);
    feedPostingSchema.parse(posting); // throws on contract violation

    // Direct ATS URL preferred over the aggregator URL → fingerprint collides
    // with the watchlist board row.
    expect(posting.draft.applyUrl).toBe("https://boards.greenhouse.io/acme/jobs/4567");
    expect(posting.draft.source).toBe("theirstack");
    expect(posting.company.name).toBe("Acme Inc");
    expect(posting.company.website).toBe("https://acme.com/careers");
    expect(posting.draft.locations).toContain("San Francisco, CA");
    // The full aggregator payload is retained verbatim.
    expect((posting.draft.raw as { source_url?: string }).source_url).toBe(
      "https://theirstack.com/job/12345",
    );
  });

  it("maps a remote posting's workplaceType and synthesizes a Remote location", () => {
    const posting = theirstackAdapter.normalize({
      job_title: "Senior Product Manager",
      url: "https://jobs.lever.co/acme/abc-123",
      remote: true,
      date_posted: "2026-06-11T08:00:00Z",
      company_object: { name: "Acme" },
    });
    expect(posting.draft.workplaceType).toBe("remote");
    expect(posting.draft.locations).toContain("Remote");
    expect(posting.draft.postedAt).toBe("2026-06-11T08:00:00.000Z");
  });

  it("maps a hybrid (non-remote) posting's workplaceType to hybrid", () => {
    const posting = theirstackAdapter.normalize({
      job_title: "Product Manager",
      url: "https://boards.greenhouse.io/acme/jobs/9",
      remote: false,
      hybrid: true,
      location: "Austin, TX",
      date_posted: "2026-07-01",
      company_object: { name: "Acme" },
    });
    expect(posting.draft.workplaceType).toBe("hybrid");
  });

  it("rejects a posting with no usable URL (never emits an invalid draft)", () => {
    expect(() =>
      theirstackAdapter.normalize({ job_title: "PM", company_object: { name: "X" } }),
    ).toThrow();
  });
});

/**
 * Live-fixture suite — the real /v1/jobs/search response captured 2026-07-06.
 * Guards against silent API-shape drift: if a field the adapter depends on is
 * renamed upstream, these normalizations start failing.
 */
describe("theirstack adapter (live fixture)", () => {
  const fixture = JSON.parse(
    readFileSync("fixtures/theirstack/search.json", "utf8"),
  ) as { data?: unknown[]; results?: unknown[]; jobs?: unknown[] };
  const postings = fixture.data ?? fixture.results ?? fixture.jobs ?? [];

  it("captured at least one posting", () => {
    expect(postings.length).toBeGreaterThan(0);
  });

  it("normalizes every captured posting into a valid FeedPosting", () => {
    for (const raw of postings) {
      const posting = theirstackAdapter.normalize(raw as never);
      feedPostingSchema.parse(posting); // throws on any contract violation
      expect(posting.draft.source).toBe("theirstack");
      expect(posting.draft.applyUrl).toMatch(/^https?:\/\//);
      expect(posting.company.name.length).toBeGreaterThan(0);
    }
  });
});
