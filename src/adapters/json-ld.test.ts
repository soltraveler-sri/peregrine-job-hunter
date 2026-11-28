import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompanyRecord } from "@/db/schema";
import { jobPostingDescriptionFromHtml } from "./json-ld";
import { breezyAdapter } from "./breezy";
import { ashbyAdapter } from "./ashby";

/**
 * Breezy and the Ashby hosted-board fallback have no body in their lists;
 * the hosted posting pages carry it as schema.org JSON-LD.
 */

const page = (description: string) =>
  `<html><head><script type="application/ld+json">{"@type":"WebSite","name":"x"}</script>` +
  `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "JobPosting", title: "Data Scientist", description })}</script></head></html>`;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("jobPostingDescriptionFromHtml", () => {
  it("reads the JobPosting block, skipping others and malformed ones", () => {
    const html = `<script type="application/ld+json">{not json</script>${page("<p>Write the blog.</p>")}`;
    expect(jobPostingDescriptionFromHtml(html)).toBe("<p>Write the blog.</p>");
  });
  it("returns null without a JobPosting description", () => {
    expect(jobPostingDescriptionFromHtml("<html></html>")).toBeNull();
    expect(jobPostingDescriptionFromHtml(page(" "))).toBeNull();
  });
});

describe("Breezy bodies (before: descriptionHtml was always empty)", () => {
  const company = { id: "c1", name: "Cal.com", atsSlug: "cal-com" } as CompanyRecord;
  it("fetches the posting page for titles that could pass, and normalizes the body", async () => {
    const fetched: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetched.push(url);
        if (url.endsWith("/json")) {
          return new Response(
            JSON.stringify([
              { id: "1", name: "Content Writer", url: "https://cal-com.breezy.hr/p/1-content-writer" },
              { id: "2", name: "Backend Engineer", url: "https://cal-com.breezy.hr/p/2-backend-engineer" },
            ]),
            { status: 200 },
          );
        }
        return new Response(page("<p>Own the changelog.</p>"), { status: 200 });
      }),
    );
    const raws = await breezyAdapter.fetchPostings(company, undefined, {
      wantsDetail: (title) => /writer/i.test(title),
      stored: new Map(),
    });
    expect(fetched).toEqual(["https://cal-com.breezy.hr/json", "https://cal-com.breezy.hr/p/1-content-writer"]);
    expect(breezyAdapter.normalize(raws[0], company).descriptionHtml).toBe("<p>Own the changelog.</p>");
    expect(breezyAdapter.normalize(raws[1], company).descriptionHtml).toBe("");
  });
});

describe("Ashby fallback bodies (before: descriptionHtml was always empty)", () => {
  const company = { id: "c2", name: "Whatnot", atsSlug: "whatnot" } as CompanyRecord;
  it("fetches the hosted posting page for titles that could pass", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("posting-api")) return new Response("Not Found", { status: 404 });
        if (url.includes("non-user-graphql")) {
          return new Response(
            JSON.stringify({
              data: {
                jobBoard: {
                  jobPostings: [
                    { id: "a1", title: "Senior Data Scientist", locationName: "Remote", secondaryLocations: [], workplaceType: "Remote", employmentType: "FullTime" },
                    { id: "a2", title: "Account Executive", locationName: "Remote", secondaryLocations: [], workplaceType: "Remote", employmentType: "FullTime" },
                  ],
                },
              },
            }),
            { status: 200 },
          );
        }
        expect(url).toBe("https://jobs.ashbyhq.com/whatnot/a1");
        return new Response(page("<p>Own the experimentation platform.</p>"), { status: 200 });
      }),
    );
    const raws = await ashbyAdapter.fetchPostings(company, undefined, {
      wantsDetail: (title) => /data scientist/i.test(title),
      stored: new Map(),
    });
    expect(ashbyAdapter.normalize(raws[0], company).descriptionHtml).toBe("<p>Own the experimentation platform.</p>");
    expect(ashbyAdapter.normalize(raws[1], company).descriptionHtml).toBe("");
  });
});
