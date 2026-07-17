import { z } from "zod";
import type { CompanyRecord } from "@/db/schema";
import type { CanonicalJobPostingDraft, EmploymentType, WorkplaceType } from "@/core/types";
import type { BoardAdapter, DetectResult, RawPosting } from "./types";
import { fetchJson } from "./http";

/**
 * SmartRecruiters adapter (DESIGN-V2 §8).
 * Endpoint: GET https://api.smartrecruiters.com/v1/companies/{id}/postings
 *           → { totalFound, content: [...] }
 *
 * Verified against live fixtures (Visa, WesternDigital; 2026-06-13): the LIST
 * payload already carries everything the filter/freshness/routing path needs —
 * title (`name`), `location.fullLocation` + `remote`/`hybrid` flags,
 * `typeOfEmployment`, and `releasedDate` (the reliable posting clock). The job
 * DESCRIPTION is not in the list; it lives in a per-posting detail call
 * (`/postings/{id}`, `jobAd.sections`) — §8 flagged this. We ship list-only
 * here (one request per company, §2.7) with `descriptionHtml=""`; fetching
 * descriptions via capped detail calls is a deliberate follow-up (it pairs with
 * the Workable adapter), since the list suffices for a functional adapter and
 * the title prescreen rejects most postings before a description would matter.
 *
 * NOTE: the SmartRecruiters company identifier is CASE-SENSITIVE in the API
 * path ("Visa", "WesternDigital"), so the slug is never lowercased.
 */

const srLocationSchema = z
  .object({
    fullLocation: z.string().nullish(),
    city: z.string().nullish(),
    region: z.string().nullish(),
    country: z.string().nullish(),
    remote: z.boolean().nullish(),
    hybrid: z.boolean().nullish(),
  })
  .loose();

const srPostingSchema = z
  .object({
    id: z.union([z.string(), z.number()]).transform(String),
    name: z.string().min(1), // title
    releasedDate: z.string().nullish(),
    company: z.object({ identifier: z.string().nullish(), name: z.string().nullish() }).loose().nullish(),
    location: srLocationSchema.nullish(),
    typeOfEmployment: z.object({ id: z.string().nullish(), label: z.string().nullish() }).loose().nullish(),
  })
  .loose();

const srListSchema = z.object({ content: z.array(z.unknown()) }).loose();

const DIRECT_URL_PATTERN =
  /(?:jobs|careers)\.smartrecruiters\.com\/([A-Za-z0-9._-]+)|api\.smartrecruiters\.com\/v1\/companies\/([A-Za-z0-9._-]+)/;

function mapEmployment(label: string | null | undefined): EmploymentType {
  const key = (label ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (key.startsWith("fulltime")) return "full_time";
  if (key.startsWith("parttime")) return "part_time";
  if (key.startsWith("intern")) return "intern";
  if (key.startsWith("contract") || key.startsWith("temporary")) return "contract";
  return "unknown";
}

function toIsoOffset(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

export const smartrecruitersAdapter: BoardAdapter = {
  id: "smartrecruiters",

  async detect(careersUrl: string): Promise<DetectResult | null> {
    const match = careersUrl.match(DIRECT_URL_PATTERN);
    if (!match) return null;
    const slug = match[1] ?? match[2];
    if (!slug) return null;
    return {
      atsType: "smartrecruiters",
      atsSlug: slug, // case-sensitive — do NOT lowercase
      confidence: "high",
      method: "direct_url",
    };
  },

  async fetchPostings(company: CompanyRecord): Promise<RawPosting[]> {
    if (!company.atsSlug) throw new Error(`company ${company.name} has no atsSlug`);
    const url = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(company.atsSlug)}/postings?limit=100`;
    const body = srListSchema.parse(await fetchJson(url));
    return body.content;
  },

  normalize(raw: RawPosting, company: CompanyRecord): CanonicalJobPostingDraft {
    const posting = srPostingSchema.parse(raw);

    const loc = posting.location;
    const locations: string[] = [];
    if (loc?.fullLocation?.trim()) locations.push(loc.fullLocation.trim());

    let workplaceType: WorkplaceType = "unknown";
    if (loc?.remote) workplaceType = "remote";
    else if (loc?.hybrid) workplaceType = "hybrid";

    const identifier = posting.company?.identifier ?? company.atsSlug;

    return {
      source: "smartrecruiters",
      companyRef: company.id,
      title: posting.name.trim(),
      locations,
      workplaceType,
      employmentType: mapEmployment(posting.typeOfEmployment?.label),
      descriptionHtml: "", // list-only; descriptions via capped detail are a follow-up (§8)
      // Stable, slug-free posting URL → consistent fingerprint for dedup.
      applyUrl: `https://jobs.smartrecruiters.com/${identifier}/${posting.id}`,
      postedAt: toIsoOffset(posting.releasedDate),
      raw,
    };
  },
};
