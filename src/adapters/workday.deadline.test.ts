import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompanyRecord } from "@/db/schema";
import { workdayAdapter } from "./workday";
import { PollBudgetExceededError } from "./http";

/**
 * Workday budget-yield (the heaviest adapter): when the poll's wall-clock
 * deadline passes mid-fetch, the adapter must bound itself instead of running
 * the function to its 300s kill. Two rules, both proven here:
 *  - Pagination is all-or-nothing: an incomplete list would make closed-job
 *    detection wrongly close every un-fetched role, so it THROWS to yield.
 *  - Descriptions are best-effort after the full list, so it STOPS early and
 *    returns the complete list with whatever it fetched.
 */

const company = {
  id: "33333333-3333-3333-3333-333333333333",
  name: "Acme",
  atsType: "workday",
  atsSlug: "acme/wd1/Careers",
} as CompanyRecord;

/** A jobs-list POST payload with `count` postings and a headline `total`. */
function listPayload(count: number, total: number) {
  return {
    total,
    jobPostings: Array.from({ length: count }, (_, i) => ({
      title: `Product Manager ${i}`,
      externalPath: `/job/pm-${i}`,
      locationsText: "Remote, USA",
      remoteType: "Remote",
    })),
  };
}

/** fetch stub: POST → jobs list, GET → per-posting detail. */
function stubFetch(list: ReturnType<typeof listPayload>) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      return new Response(JSON.stringify(list), { status: 200 });
    }
    // detail GET
    return new Response(
      JSON.stringify({
        jobPostingInfo: { jobDescription: "<p>role</p>", startDate: "2026-07-01" },
      }),
      { status: 200 },
    );
  });
}

afterEach(() => vi.restoreAllMocks());

describe("workday budget yield", () => {
  it("throws PollBudgetExceededError rather than returning a partial list", async () => {
    // total (40) > page (20) → pagination wants a 2nd page; a past deadline
    // trips the pre-page budget check at offset 20.
    const fetchStub = stubFetch(listPayload(20, 40));
    vi.stubGlobal("fetch", fetchStub);

    await expect(workdayAdapter.fetchPostings(company, Date.now() - 1)).rejects.toBeInstanceOf(
      PollBudgetExceededError,
    );

    // Only the first page was fetched; no closed-detection-corrupting partial return.
    const posts = fetchStub.mock.calls.filter(
      ([, init]) => (init as RequestInit)?.method === "POST",
    );
    expect(posts).toHaveLength(1);
  });

  it("returns the complete list but skips descriptions when the budget is spent", async () => {
    // Single page (total === count) → pagination completes at offset 0; the
    // past deadline then short-circuits the best-effort detail loop.
    const fetchStub = stubFetch(listPayload(3, 3));
    vi.stubGlobal("fetch", fetchStub);

    const raw = await workdayAdapter.fetchPostings(company, Date.now() - 1);
    expect(raw).toHaveLength(3);

    const gets = fetchStub.mock.calls.filter(
      ([, init]) => (init as RequestInit)?.method !== "POST",
    );
    expect(gets).toHaveLength(0); // every detail fetch skipped by the budget break
  });

  it("with no deadline, fetches descriptions as before (backward compatible)", async () => {
    const fetchStub = stubFetch(listPayload(2, 2));
    vi.stubGlobal("fetch", fetchStub);

    const raw = await workdayAdapter.fetchPostings(company);
    expect(raw).toHaveLength(2);

    const gets = fetchStub.mock.calls.filter(
      ([, init]) => (init as RequestInit)?.method !== "POST",
    );
    expect(gets).toHaveLength(2); // both details fetched
  });
});
