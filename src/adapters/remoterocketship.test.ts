import { readFileSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { REMOTEROCKETSHIP_DETAIL, REMOTEROCKETSHIP_ORIGIN, remoterocketshipAdapter } from "./remoterocketship";

// Detail-page fetches are spaced in production; the stubbed fetch needs no spacing.
beforeAll(() => {
  REMOTEROCKETSHIP_DETAIL.delayMs = 0;
});

/**
 * Remote Rocketship adapter, offline. The listing fixture is SYNTHETIC
 * (fixtures/remoterocketship/listing-synthetic.html): fictional employers in
 * the page shape the adapter reads, an `"initialJobOpenings":[...]` property
 * inside the embedded page data. `fetch` is stubbed; no network.
 */

const feedPostingSchema = z.object({
  draft: z.object({
    source: z.literal("remoterocketship"),
    title: z.string().min(1),
    locations: z.array(z.string()),
    workplaceType: z.enum(["remote", "hybrid", "onsite", "unknown"]),
    employmentType: z.string(),
    descriptionHtml: z.string(),
    applyUrl: z.string().url(),
    postedAt: z.string().optional(),
    postedAtPrecision: z.enum(["day", "exact"]).optional(),
    raw: z.unknown(),
  }),
  company: z.object({
    name: z.string().min(1),
    website: z.string().optional(),
    atsHint: z.object({ atsType: z.string(), atsSlug: z.string() }).optional(),
  }),
});

const listing = readFileSync("fixtures/remoterocketship/listing-synthetic.html", "utf8");
const PAGE = "/jobs/data-science/";
const NEVER_STALE_MAX_AGE_DAYS = 3650;

function htmlShell(arrayJson: string): string {
  return `<html><body><script>window.__DATA__ = {"props":{"pageProps":{"initialJobOpenings": ${arrayJson}, "total": 0}}};</script></body></html>`;
}

/** Listing pages answer with `html`; every detail page 404s (summary bodies). */
function stubFeedFetch(html: string) {
  const stub = vi.fn(async (input: string | URL | Request) =>
    String(input).includes("/company/") ? new Response("", { status: 404 }) : new Response(html, { status: 200 }),
  );
  vi.stubGlobal("fetch", stub);
  return stub;
}

async function fetchAll(pages: string[] = [PAGE], titles: string[] = []) {
  const { postings, nextCursor } = await remoterocketshipAdapter.fetchNew(
    { titles, pages, maxAgeDays: NEVER_STALE_MAX_AGE_DAYS },
    null,
  );
  return { postings, nextCursor, normalized: postings.map((r) => remoterocketshipAdapter.normalize(r)) };
}

afterEach(() => vi.restoreAllMocks());

describe("remoterocketship adapter (synthetic fixture, offline)", () => {
  it("reads the configured page and normalizes every job", async () => {
    const stub = stubFeedFetch(listing);
    const { postings, nextCursor, normalized } = await fetchAll();
    expect(stub).toHaveBeenCalledWith(`${REMOTEROCKETSHIP_ORIGIN}${PAGE}`, expect.anything());
    expect(postings).toHaveLength(4);
    expect(nextCursor.highWater).toBe("2026-11-20T15:04:05.123Z");
    for (const posting of normalized) {
      feedPostingSchema.parse(posting);
      expect(posting.draft.postedAtPrecision).toBe("exact");
    }
  });

  it("fetches nothing when no pages are configured", async () => {
    const stub = stubFeedFetch(listing);
    const { postings, nextCursor } = await remoterocketshipAdapter.fetchNew({ titles: [] }, { highWater: "x" });
    expect(postings).toEqual([]);
    expect(nextCursor).toEqual({ highWater: "x" });
    expect(stub).not.toHaveBeenCalled();
  });

  it("refuses, before any fetch, a stored page that names another host", async () => {
    for (const page of ["https://evil.example/jobs/", "//evil.example/jobs/", "/\\evil.example/"]) {
      const stub = stubFeedFetch(listing);
      await expect(fetchAll([page])).rejects.toThrow("refusing page outside remoterocketship.com");
      expect(stub).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }
  });

  it("accepts full URLs and unions several pages by job id", async () => {
    const stub = stubFeedFetch(listing);
    const { postings } = await fetchAll([PAGE, `${REMOTEROCKETSHIP_ORIGIN}/jobs/machine-learning/`]);
    expect(postings).toHaveLength(4); // same four jobs on both pages
    expect(stub.mock.calls.filter(([u]) => !String(u).includes("/company/"))).toHaveLength(2);
  });

  it("reports the real employer, never the aggregator", async () => {
    stubFeedFetch(listing);
    const names = (await fetchAll()).normalized.map((p) => p.company.name);
    expect(names).toEqual(["Northwind Analytics", "Fabrikam Health", "Contoso Search", "Tailspin Robotics"]);
  });

  it("maps employment and workplace type and derives an atsHint from the direct ATS URL", async () => {
    stubFeedFetch(listing);
    const { normalized } = await fetchAll();
    const byTitle = (title: string) => normalized.find((p) => p.draft.title === title)!;

    const ds = byTitle("Senior Data Scientist");
    expect(ds.draft.employmentType).toBe("full_time");
    expect(ds.draft.workplaceType).toBe("remote");
    expect(ds.company.atsHint).toEqual({ atsType: "greenhouse", atsSlug: "northwindanalytics" });
    expect(ds.draft.compMin).toBe(165000);
    expect(ds.draft.compPeriod).toBe("year");

    const mle = byTitle("Machine Learning Engineer, Contract");
    expect(mle.draft.employmentType).toBe("contract");
    expect(mle.company.atsHint).toEqual({ atsType: "workday", atsSlug: "fabrikam" });
    expect(mle.draft.compPeriod).toBe("hour");
    expect(mle.draft.locations).toEqual(["United States", "California", "Texas"]);

    const applied = byTitle("Applied Scientist (Part-time)");
    expect(applied.draft.employmentType).toBe("part_time");
    expect(applied.company.atsHint).toBeUndefined(); // bamboohr.com is not a board-adapter AtsType

    expect(byTitle("MLOps Engineer").draft.workplaceType).toBe("hybrid");
  });

  it("applies query.titles client-side", async () => {
    stubFeedFetch(listing);
    const { normalized } = await fetchAll([PAGE], ["data scientist", "mlops"]);
    expect(normalized.map((p) => p.draft.title)).toEqual(["Senior Data Scientist", "MLOps Engineer"]);
  });
});

describe("remoterocketship adapter (edge cases)", () => {
  it("does not throw on a well-formed page with zero job openings", async () => {
    stubFeedFetch(htmlShell("[]"));
    expect((await fetchAll()).postings).toEqual([]);
  });

  it("throws (surfaces as a poll failure) when the initialJobOpenings marker is missing", async () => {
    stubFeedFetch("<html><body>page changed, no data here</body></html>");
    await expect(fetchAll()).rejects.toThrow();
  });

  it("normalize throws (skips the posting, never sinks the poll) on missing title/URL/company", () => {
    expect(() =>
      remoterocketshipAdapter.normalize({ url: "https://example.com/j/1", company: { name: "X" } }),
    ).toThrow();
    expect(() =>
      remoterocketshipAdapter.normalize({ roleTitle: "Data Scientist", company: { name: "X" } }),
    ).toThrow();
    expect(() =>
      remoterocketshipAdapter.normalize({ roleTitle: "Data Scientist", url: "https://example.com/j/1" }),
    ).toThrow();
    expect(() => remoterocketshipAdapter.normalize(null)).toThrow();
    expect(() => remoterocketshipAdapter.normalize("garbage")).toThrow();
  });
});
