import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CompanyRecord } from "@/db/schema";
import { canonicalJobPostingDraftSchema } from "@/core/types";
import { greenhouseAdapter } from "./greenhouse";
import { leverAdapter } from "./lever";
import { ashbyAdapter } from "./ashby";
import { breezyAdapter } from "./breezy";
import { smartrecruitersAdapter } from "./smartrecruiters";
import { workdayAdapter } from "./workday";
import type { BoardAdapter } from "./types";

/**
 * Fixture tests (docs/history/DESIGN.md §15): every posting in every committed capture
 * must normalize into a Zod-valid CanonicalJobPosting draft with no
 * exceptions. Offline — no network.
 */

const company = {
  id: "11111111-1111-1111-1111-111111111111",
  name: "Fixture Co",
  atsSlug: "fixture",
} as CompanyRecord;

// Workday encodes tenant/wd/site in atsSlug; the adapter parses it to build URLs.
const WORKDAY_SLUGS: Record<string, string> = {
  etsy: "etsy/wd5/Etsy_Careers",
  turo: "turo/wd12/Turo_careers",
};
function companyFor(ats: string, slug: string): CompanyRecord {
  return ats === "workday" ? ({ ...company, atsSlug: WORKDAY_SLUGS[slug] } as CompanyRecord) : company;
}

const BOARDS: Array<{ adapter: BoardAdapter; ats: string; slugs: string[] }> = [
  { adapter: greenhouseAdapter, ats: "greenhouse", slugs: ["stripe", "gitlab", "cloudflare"] },
  { adapter: leverAdapter, ats: "lever", slugs: ["palantir", "mistral", "highspot"] },
  { adapter: ashbyAdapter, ats: "ashby", slugs: ["ramp", "linear", "notion"] },
  { adapter: breezyAdapter, ats: "breezy", slugs: ["cal-com", "census"] },
  { adapter: smartrecruitersAdapter, ats: "smartrecruiters", slugs: ["visa", "westerndigital"] },
  { adapter: workdayAdapter, ats: "workday", slugs: ["etsy", "turo"] },
];

function loadPostings(ats: string, slug: string): unknown[] {
  const data = JSON.parse(readFileSync(`fixtures/${ats}/${slug}.json`, "utf8"));
  if (ats === "lever" || ats === "breezy") return data; // bare arrays
  if (ats === "smartrecruiters") return data.content;
  if (ats === "workday") return data.jobPostings;
  return data.jobs; // greenhouse, ashby
}

describe.each(BOARDS)("$ats adapter", ({ adapter, ats, slugs }) => {
  it.each(slugs)("normalizes every %s posting into a valid draft", (slug) => {
    const postings = loadPostings(ats, slug);
    expect(postings.length).toBeGreaterThan(0);
    for (const raw of postings) {
      const draft = adapter.normalize(raw, companyFor(ats, slug));
      const parsed = canonicalJobPostingDraftSchema.parse(draft); // throws on failure
      expect(parsed.source).toBe(ats);
      expect(parsed.companyRef).toBe(company.id);
      expect(parsed.title.length).toBeGreaterThan(0);
      expect(parsed.applyUrl).toMatch(/^https:\/\//);
    }
  });
});

describe("adapter-specific structured mapping", () => {
  it("greenhouse decodes HTML-escaped content", () => {
    const [raw] = loadPostings("greenhouse", "gitlab");
    const draft = greenhouseAdapter.normalize(raw, company);
    expect(draft.descriptionHtml).toContain("<");
    expect(draft.descriptionHtml).not.toContain("&lt;");
  });

  it("greenhouse splits multi-location strings and includes offices", () => {
    const postings = loadPostings("greenhouse", "gitlab");
    const multi = postings
      .map((raw) => greenhouseAdapter.normalize(raw, company))
      .find((d) => d.locations.length > 2);
    expect(multi).toBeDefined();
  });

  it("lever qualifies locations with the structured country", () => {
    const postings = loadPostings("lever", "mistral");
    const drafts = postings.map((raw) => leverAdapter.normalize(raw, company));
    const paris = drafts.find((d) => d.locations.some((l) => l.startsWith("Paris")));
    expect(paris).toBeDefined();
    expect(paris!.locations.join("|")).toMatch(/France/);
  });

  it("lever maps workplaceType and commitment", () => {
    const postings = loadPostings("lever", "palantir");
    const drafts = postings.map((raw) => leverAdapter.normalize(raw, company));
    expect(drafts.some((d) => d.workplaceType === "hybrid")).toBe(true);
    expect(drafts.every((d) => d.employmentType === "full_time")).toBe(true);
  });

  it("ashby maps compensation when published", () => {
    const postings = loadPostings("ashby", "ramp");
    const withComp = postings
      .map((raw) => ashbyAdapter.normalize(raw, company))
      .filter((d) => d.compMin != null && d.compMax != null);
    expect(withComp.length).toBeGreaterThan(0);
    for (const draft of withComp) {
      expect(draft.compMax!).toBeGreaterThanOrEqual(draft.compMin!);
      expect(draft.compCurrency).toMatch(/^[A-Z]{3}$/);
    }
    // Ramp publishes USD bands — the adapter must prefer them over CAD.
    expect(withComp.some((d) => d.compCurrency === "USD")).toBe(true);
  });

  it("ashby maps workplaceType / isRemote", () => {
    const postings = loadPostings("ashby", "linear");
    const drafts = postings.map((raw) => ashbyAdapter.normalize(raw, company));
    expect(drafts.some((d) => d.workplaceType === "remote")).toBe(true);
  });

  it("breezy maps published_date → postedAt, is_remote → remote, type → employmentType", () => {
    const drafts = loadPostings("breezy", "cal-com").map((raw) => breezyAdapter.normalize(raw, company));
    // cal-com's posting is a fully-remote US full-time role.
    expect(drafts.some((d) => d.postedAt && d.workplaceType === "remote")).toBe(true);
    expect(drafts.every((d) => d.employmentType !== undefined)).toBe(true);
    expect(drafts.some((d) => d.employmentType === "full_time")).toBe(true);
    // no JSON detail → descriptions are empty by design (§8)
    expect(drafts.every((d) => d.descriptionHtml === "")).toBe(true);
  });

  it("smartrecruiters maps fullLocation, releasedDate → postedAt, typeOfEmployment, stable applyUrl", () => {
    const drafts = loadPostings("smartrecruiters", "visa").map((raw) =>
      smartrecruitersAdapter.normalize(raw, company),
    );
    expect(drafts.every((d) => d.applyUrl.startsWith("https://jobs.smartrecruiters.com/"))).toBe(true);
    expect(drafts.every((d) => d.locations.length > 0 && d.postedAt)).toBe(true);
    expect(drafts.some((d) => d.employmentType === "full_time")).toBe(true);
    // Visa fixture includes hybrid roles (Austin/DC).
    expect(drafts.some((d) => d.workplaceType === "hybrid")).toBe(true);
  });

  it("workday builds a stable CXS posting URL and maps remoteType", () => {
    const drafts = loadPostings("workday", "etsy").map((raw) =>
      workdayAdapter.normalize(raw, companyFor("workday", "etsy")),
    );
    expect(
      drafts.every((d) => d.applyUrl.startsWith("https://etsy.wd5.myworkdayjobs.com/Etsy_Careers/job/")),
    ).toBe(true);
    expect(drafts.every((d) => d.locations.length > 0)).toBe(true);
    // Etsy roles are "Partially Remote" → hybrid.
    expect(drafts.some((d) => d.workplaceType === "hybrid")).toBe(true);
    // List-only (no _detail in the fixture) → empty descriptions, no postedAt.
    expect(drafts.every((d) => d.descriptionHtml === "" && d.postedAt === undefined)).toBe(true);
  });
});
