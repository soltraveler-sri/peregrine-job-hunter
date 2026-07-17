import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompanyRecord } from "@/db/schema";
import { canonicalJobPostingDraftSchema } from "@/core/types";
import { ashbyAdapter } from "./ashby";
import { AdapterHttpError } from "./http";

/**
 * Ashby GraphQL fallback (2026-06-17). The posting API is an opt-in org
 * feature; a live board that returns 404 there (Whatnot) is still fully served
 * by the hosted-board GraphQL endpoint. A single board query is reshaped into
 * the posting-API raw shape so it keeps normalizing through one code path.
 * Descriptions/dates are intentionally absent (see the adapter header).
 */

const company = {
  id: "22222222-2222-2222-2222-222222222222",
  name: "Whatnot",
  atsSlug: "whatnot",
} as CompanyRecord;

const POSTING_API_URL = "api.ashbyhq.com/posting-api/job-board";
const GRAPHQL_URL = "jobs.ashbyhq.com/api/non-user-graphql";

/** fetch stub: posting API 404s, the GraphQL board query serves `board`. */
function stubFetch(opts: {
  postingApiStatus?: number;
  board: { jobPostings: unknown[] } | null;
}) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes(POSTING_API_URL)) {
      return new Response("Not Found", { status: opts.postingApiStatus ?? 404 });
    }
    if (url.includes(GRAPHQL_URL)) {
      const body = JSON.parse(String(init?.body));
      expect(body.operationName).toBe("ApiJobBoardWithTeams");
      return new Response(JSON.stringify({ data: { jobBoard: opts.board } }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ashby GraphQL fallback", () => {
  it("falls back on posting-API 404 with a single board query and normalizes", async () => {
    const fetchStub = stubFetch({
      board: {
        jobPostings: [
          {
            id: "job-1",
            title: "Senior Backend Engineer",
            locationName: "San Francisco, CA",
            secondaryLocations: [{ locationName: "New York, NY" }],
            workplaceType: "Hybrid",
            employmentType: "FullTime",
            compensationTierSummary: "$180K – $220K • Offers Equity",
          },
          {
            id: "job-2",
            title: "Product Designer",
            locationName: "Remote",
            secondaryLocations: [],
            workplaceType: "Remote",
            employmentType: "FullTime",
            compensationTierSummary: null,
          },
        ],
      },
    });
    vi.stubGlobal("fetch", fetchStub);

    const raw = await ashbyAdapter.fetchPostings(company);
    expect(raw).toHaveLength(2);
    // Exactly one POST to GraphQL — no per-posting detail fan-out.
    const graphqlCalls = fetchStub.mock.calls.filter(([u]) => String(u).includes(GRAPHQL_URL));
    expect(graphqlCalls).toHaveLength(1);

    const drafts = raw.map((r) =>
      canonicalJobPostingDraftSchema.parse(ashbyAdapter.normalize(r, company)),
    );

    const backend = drafts.find((d) => d.title === "Senior Backend Engineer")!;
    expect(backend.source).toBe("ashby");
    expect(backend.applyUrl).toBe("https://jobs.ashbyhq.com/whatnot/job-1");
    expect(backend.workplaceType).toBe("hybrid");
    expect(backend.employmentType).toBe("full_time");
    expect(backend.locations).toContain("San Francisco, CA");
    expect(backend.locations).toContain("New York, NY");
    // No description/date from the board list.
    expect(backend.descriptionHtml).toBe("");
    expect(backend.postedAt).toBeUndefined();
    // "$180K – $220K" parsed into a structured USD band.
    expect(backend.compMin).toBe(180_000);
    expect(backend.compMax).toBe(220_000);
    expect(backend.compCurrency).toBe("USD");

    const design = drafts.find((d) => d.title === "Product Designer")!;
    expect(design.workplaceType).toBe("remote");
    expect(design.compMin).toBeUndefined(); // no summary → no comp guess
  });

  it("surfaces a 404 when the GraphQL board no longer exists", async () => {
    vi.stubGlobal("fetch", stubFetch({ board: null }));
    await expect(ashbyAdapter.fetchPostings(company)).rejects.toMatchObject({ status: 404 });
    await expect(ashbyAdapter.fetchPostings(company)).rejects.toBeInstanceOf(AdapterHttpError);
  });

  it("does not fall back on non-404 errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(POSTING_API_URL)) return new Response("boom", { status: 500 });
        throw new Error("GraphQL should not be called on a 500");
      }),
    );
    await expect(ashbyAdapter.fetchPostings(company)).rejects.toMatchObject({ status: 500 });
  });
});
