import { describe, expect, it } from "vitest";
import { greenhouseAdapter } from "./greenhouse";
import { leverAdapter } from "./lever";
import { ashbyAdapter } from "./ashby";
import { candidateSlugs } from "./resolver";

/**
 * Offline resolver tests: direct-URL detection (§5.2 stage 1) and slug
 * candidate generation. Page inspection and probing are network-dependent
 * and covered by the PR-2 resolver smoke.
 */

describe("direct ATS URL detection", () => {
  it.each([
    ["https://boards.greenhouse.io/stripe", "stripe"],
    ["https://job-boards.greenhouse.io/gitlab/jobs/123", "gitlab"],
    ["https://boards.eu.greenhouse.io/acme", "acme"],
    ["https://boards.greenhouse.io/embed/job_board?for=acme&b=x", "acme"],
  ])("greenhouse: %s → %s", async (url, slug) => {
    const result = await greenhouseAdapter.detect(url);
    expect(result).toMatchObject({ atsType: "greenhouse", atsSlug: slug, confidence: "high" });
  });

  it.each([
    ["https://jobs.lever.co/mistral", "mistral"],
    ["https://jobs.eu.lever.co/acme/posting-id", "acme"],
  ])("lever: %s → %s", async (url, slug) => {
    const result = await leverAdapter.detect(url);
    expect(result).toMatchObject({ atsType: "lever", atsSlug: slug, confidence: "high" });
  });

  it.each([
    ["https://jobs.ashbyhq.com/ramp", "ramp"],
    ["https://jobs.ashbyhq.com/Linear/some-job-uuid", "Linear"],
  ])("ashby: %s → %s", async (url, slug) => {
    const result = await ashbyAdapter.detect(url);
    expect(result).toMatchObject({ atsType: "ashby", atsSlug: slug, confidence: "high" });
  });

  it("returns null for non-ATS URLs", async () => {
    for (const adapter of [greenhouseAdapter, leverAdapter, ashbyAdapter]) {
      expect(await adapter.detect("https://example.com/careers")).toBeNull();
      expect(await adapter.detect("https://stripe.com/jobs")).toBeNull();
    }
  });
});

describe("candidateSlugs", () => {
  it("generates kebab, squashed, and suffix-stripped variants", () => {
    expect(candidateSlugs("Acme Labs")).toEqual(
      expect.arrayContaining(["acme-labs", "acmelabs", "acme"]),
    );
  });

  it("handles punctuation", () => {
    expect(candidateSlugs("O'Reilly & Co.")).toContain("o-reilly-co");
  });
});

describe("pageAtsCandidates (page inspection)", () => {
  it("extracts a Workday board (tenant/wd/site), skipping a locale segment", async () => {
    const { pageAtsCandidates } = await import("./resolver");
    expect(pageAtsCandidates('a href="https://bigcommerce.wd12.myworkdayjobs.com/Commerce"'))
      .toContainEqual({ atsType: "workday", slug: "bigcommerce/wd12/Commerce" });
    expect(pageAtsCandidates("salesforce.wd12.myworkdayjobs.com/en-US/External_Career_Site"))
      .toContainEqual({ atsType: "workday", slug: "salesforce/wd12/External_Career_Site" });
  });

  it("matches the greenhouse embed/js?for= variant", async () => {
    const { pageAtsCandidates } = await import("./resolver");
    expect(pageAtsCandidates('src="https://boards.greenhouse.io/embed/job_board/js?for=acme"'))
      .toContainEqual({ atsType: "greenhouse", slug: "acme" });
  });

  it("returns nothing for a page with no ATS reference", async () => {
    const { pageAtsCandidates } = await import("./resolver");
    expect(pageAtsCandidates("<html>just a careers page</html>")).toEqual([]);
  });
});

describe("domainSlugs (domain-derived candidates)", () => {
  it("derives the core label from the careers domain", async () => {
    const { domainSlugs } = await import("./resolver");
    expect(domainSlugs("https://varomoney.com/careers")).toContain("varomoney");
    expect(domainSlugs("https://careers.microsoft.com")).toContain("microsoft");
  });

  it("de-glues careers-site prefixes", async () => {
    const { domainSlugs } = await import("./resolver");
    expect(domainSlugs("https://lifeatcanva.com")).toEqual(expect.arrayContaining(["lifeatcanva", "canva"]));
  });

  it("returns [] for a malformed url", async () => {
    const { domainSlugs } = await import("./resolver");
    expect(domainSlugs("not a url")).toEqual([]);
  });
});

describe("domainSlugs — platform/ATS blocklist (no cross-company false positives)", () => {
  it("does not derive a slug from a hosting-platform or ATS domain", async () => {
    const { domainSlugs } = await import("./resolver");
    expect(domainSlugs("https://tldv.notion.site/careers")).toEqual([]); // was matching Notion's board
    expect(domainSlugs("https://notion.so/company/tldv")).toEqual([]);
    expect(domainSlugs("https://boards.greenhouse.io/acme")).toEqual([]);
    expect(domainSlugs("https://acme.webflow.io")).toEqual([]);
  });
});
