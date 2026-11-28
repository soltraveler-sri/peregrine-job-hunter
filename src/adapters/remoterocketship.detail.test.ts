import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  extractJobPostingDescription,
  REMOTEROCKETSHIP_DETAIL,
  remoterocketshipAdapter,
  rocketshipDetailUrl,
} from "./remoterocketship";

/**
 * The listing carries a two-line summary only, so the adapter reads each new
 * job's detail page for the full body. Both fixtures are SYNTHETIC
 * (fixtures/remoterocketship/): a listing page and one job's detail page with
 * a schema.org JobPosting, for fictional employers.
 */

const listing = readFileSync("fixtures/remoterocketship/listing-synthetic.html", "utf8");
const detail = readFileSync("fixtures/remoterocketship/detail-synthetic.html", "utf8");

const NORTHWIND_DETAIL =
  "https://remoterocketship.com/company/northwindanalytics/jobs/senior-data-scientist-united-states-remote/";

beforeEach(() => {
  REMOTEROCKETSHIP_DETAIL.delayMs = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  REMOTEROCKETSHIP_DETAIL.budget = 8;
});

function stubFetch(detailFor: (url: string) => Response) {
  const stub = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/jobs/data-science/")) return new Response(listing, { status: 200 });
    return detailFor(url);
  });
  vi.stubGlobal("fetch", stub);
  return stub;
}

async function normalized() {
  const { postings } = await remoterocketshipAdapter.fetchNew(
    { titles: [], pages: ["/jobs/data-science/"], maxAgeDays: 3650 },
    null,
  );
  return postings.map((raw) => remoterocketshipAdapter.normalize(raw).draft);
}

describe("Remote Rocketship listing and detail body", () => {
  it("extracts the JobPosting description, skipping other JSON-LD blocks", () => {
    const description = extractJobPostingDescription(detail);
    expect(description).toContain("lead forecasting and experimentation work");
    expect(description!.length).toBeGreaterThan(2000);
    expect(extractJobPostingDescription("<html><body>no structured data</body></html>")).toBeNull();
  });

  it("builds the detail URL from the company and job slugs", () => {
    expect(
      rocketshipDetailUrl({
        slug: "senior-data-scientist-united-states-remote",
        company: { slug: "northwindanalytics" },
      }),
    ).toBe(NORTHWIND_DETAIL);
    expect(rocketshipDetailUrl({ slug: null, company: { slug: "x" } })).toBeNull();
  });

  it("passes the full body to the model instead of the two-line summary", async () => {
    stubFetch((url) =>
      url === NORTHWIND_DETAIL ? new Response(detail, { status: 200 }) : new Response("", { status: 404 }),
    );
    const drafts = await normalized();
    const northwind = drafts.find((d) => d.applyUrl.includes("northwindanalytics"))!;
    expect(northwind.descriptionHtml).toContain("lead forecasting and experimentation work");
    // A job whose page failed keeps its summary rather than an empty body.
    for (const other of drafts.filter((d) => d !== northwind)) {
      expect(other.descriptionHtml.length).toBeGreaterThan(20);
    }
  });

  it("never fetches more detail pages than the budget, newest first", async () => {
    REMOTEROCKETSHIP_DETAIL.budget = 1;
    const stub = stubFetch(() => new Response(detail, { status: 200 }));
    await normalized();
    const detailCalls = stub.mock.calls.filter(([u]) => String(u).includes("/company/"));
    expect(detailCalls).toHaveLength(1);
    expect(String(detailCalls[0][0])).toBe(NORTHWIND_DETAIL);
  });
});
