import { describe, expect, it } from "vitest";
import {
  aboutIsFresh,
  ABOUT_REFRESH_MS,
  composeCompanyAbout,
  fetchHomepageMeta,
  homepageDomain,
  parseHomepageMeta,
  theirStackCompanyFacts,
} from "./company-about";

/** Company-level evidence for the judge. */
describe("company about", () => {
  const raw = {
    company_object: {
      industry: "Software Development",
      seo_description: "Identity security for the enterprise.",
      employee_count: 2372,
      publicly_traded_symbol: "PING",
      investors: [{ name: "Vista" }, "Accel"],
      funding_stage: "series_f",
      domain: "pingidentity.com",
    },
  };

  it("reads TheirStack's company facts from a stored raw payload", () => {
    expect(theirStackCompanyFacts(raw)).toMatchObject({
      industry: "Software Development",
      employees: 2372,
      ticker: "PING",
      investors: ["Vista", "Accel"],
      domain: "pingidentity.com",
    });
    expect(theirStackCompanyFacts({})).toBeNull();
  });

  it("labels the facts as third-party and a ticker as possibly stale (before: 'Publicly traded (PING)' flipped a take-private to public)", () => {
    const about = composeCompanyAbout({ theirStack: theirStackCompanyFacts(raw), homepage: { title: "Ping Identity", description: "Secure every identity." } })!;
    expect(about).toContain("Third-party company data, possibly out of date");
    expect(about).toContain("a ticker (PING) that may predate a take-private");
    expect(about).not.toContain("Publicly traded");
    expect(about).toContain("Secure every identity.");
    expect(composeCompanyAbout({ theirStack: null, homepage: null })).toBeNull();
  });

  it("parses a homepage title and meta description, og: as fallback", () => {
    expect(parseHomepageMeta('<title>Acme &amp; Co</title><meta name="description" content="We sell widgets.">')).toEqual({
      title: "Acme & Co",
      description: "We sell widgets.",
    });
    expect(parseHomepageMeta('<meta property="og:description" content="Fallback.">').description).toBe("Fallback.");
  });

  it("fetches only a registrable employer domain, never an ATS host or an address", () => {
    expect(homepageDomain(["https://jobs.lever.co/acme", "https://www.acme.com/careers"])).toBe("acme.com");
    expect(homepageDomain(["https://10.0.0.1"])).toBeNull();
    expect(homepageDomain([null, undefined])).toBeNull();
  });

  it("is refreshed at most every 90 days, a failed attempt included", () => {
    const now = new Date("2026-09-25T00:00:00Z");
    expect(aboutIsFresh(new Date(now.getTime() - ABOUT_REFRESH_MS + 1000), now)).toBe(true);
    expect(aboutIsFresh(new Date(now.getTime() - ABOUT_REFRESH_MS - 1000), now)).toBe(false);
    expect(aboutIsFresh(null, now)).toBe(false);
  });

  it("returns null on a failed fetch instead of throwing", async () => {
    const failing = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await fetchHomepageMeta("acme.com", failing)).toBeNull();
  });
});
