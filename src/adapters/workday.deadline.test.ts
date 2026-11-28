import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompanyRecord } from "@/db/schema";
import { workdayAdapter, workdaySearchTexts } from "./workday";

const TERMS = ["data scientist", "machine learning", "mlops"];
const HINTS = { searchTerms: TERMS };
import { PollBudgetExceededError } from "./http";

/**
 * Workday budget-yield (the heaviest adapter): when the poll's wall-clock
 * deadline passes mid-fetch, the adapter must bound itself instead of running
 * the function to its 300s kill. Two rules, both proven here:
 *  - Pagination is all-or-nothing across EVERY search term: the union of the
 *    scoped searches is the ingested set, so an incomplete union would make
 *    closed-job detection wrongly close every un-fetched role. It THROWS to
 *    yield instead, and the next tick refetches from scratch, so nothing is
 *    lost by yielding.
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
      title: `Data Scientist ${i}`,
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

  it("returns the complete union but skips descriptions when the budget runs out after the list", async () => {
    // The budget must survive the whole union before the detail loop is
    // reached. A supplied clock crosses the deadline exactly once every search
    // term has had its single page, so this is deterministic rather than a
    // race against a real deadline.
    const fetchStub = stubFetch(listPayload(3, 3));
    vi.stubGlobal("fetch", fetchStub);

    const deadline = 1_000_000;
    let postCount = 0;
    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => {
      // Every list POST is still inside the budget; anything after the last
      // one is past it.
      postCount = fetchStub.mock.calls.filter(
        ([, init]) => (init as RequestInit)?.method === "POST",
      ).length;
      return postCount >= TERMS.length ? deadline + 1 : deadline - 1;
    });

    try {
      const raw = await workdayAdapter.fetchPostings(company, deadline, HINTS);
      // Deduped on externalPath: every term returns the same three postings.
      expect(raw).toHaveLength(3);
      const gets = fetchStub.mock.calls.filter(
        ([, init]) => (init as RequestInit)?.method !== "POST",
      );
      expect(gets).toHaveLength(0); // every detail fetch skipped by the budget break
    } finally {
      Date.now = realNow;
    }
  });

  it("searches every configured term and unions the results without duplicates", async () => {
    const fetchStub = stubFetch(listPayload(2, 2));
    vi.stubGlobal("fetch", fetchStub);

    const raw = await workdayAdapter.fetchPostings(company, undefined, HINTS);
    // One page per term, and the same two postings deduped down to two.
    const posts = fetchStub.mock.calls.filter(
      ([, init]) => (init as RequestInit)?.method === "POST",
    );
    expect(posts).toHaveLength(TERMS.length);
    expect(raw).toHaveLength(2);

    const searched = posts.map(
      ([, init]) => JSON.parse((init as RequestInit).body as string).searchText,
    );
    expect(searched).toEqual(TERMS);
  });

  it("reads the unscoped list once when the policy names no terms", async () => {
    const fetchStub = stubFetch(listPayload(2, 2));
    vi.stubGlobal("fetch", fetchStub);
    await workdayAdapter.fetchPostings(company);
    const searched = fetchStub.mock.calls
      .filter(([, init]) => (init as RequestInit)?.method === "POST")
      .map(([, init]) => JSON.parse((init as RequestInit).body as string).searchText);
    expect(searched).toEqual([""]);
    expect(workdaySearchTexts({ searchTerms: [" ", "ml", "ml"] })).toEqual(["ml"]);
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
