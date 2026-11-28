import { z } from "zod";
import type { CompanyRecord } from "@/db/schema";
import type { CanonicalJobPostingDraft, EmploymentType, WorkplaceType } from "@/core/types";
import type { BoardAdapter, DetectResult, FetchHints, RawPosting } from "./types";
import { fetchJson } from "./http";
import { planDetailFetches } from "./detail-plan";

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
 * That follow-up is done: the pipeline does not send an empty body to the
 * model, so postings whose title could pass get a capped detail call
 * (`detail-plan.ts`), carried over across polls.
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
    /** Attached by fetchPostings from a capped detail call. */
    _descriptionHtml: z.string().nullish(),
  })
  .loose();

const srSectionSchema = z.object({ title: z.string().nullish(), text: z.string().nullish() }).loose();
const srDetailSchema = z
  .object({
    jobAd: z
      .object({ sections: z.record(z.string(), srSectionSchema.nullish()).nullish() })
      .loose()
      .nullish(),
  })
  .loose();

/** The detail's `jobAd.sections`, in reading order, as one HTML body. */
export function smartRecruitersDescription(detail: unknown): string {
  const parsed = srDetailSchema.safeParse(detail);
  const sections = parsed.success ? (parsed.data.jobAd?.sections ?? {}) : {};
  const order = ["companyDescription", "jobDescription", "qualifications", "additionalInformation"];
  const keys = [...order.filter((k) => k in sections), ...Object.keys(sections).filter((k) => !order.includes(k))];
  return keys
    .map((key) => sections[key])
    .filter((section) => section?.text?.trim())
    .map((section) => `${section!.title ? `<h3>${section!.title}</h3>` : ""}${section!.text}`)
    .join("\n");
}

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

  async fetchPostings(company: CompanyRecord, deadlineMs?: number, hints?: FetchHints): Promise<RawPosting[]> {
    if (!company.atsSlug) throw new Error(`company ${company.name} has no atsSlug`);
    const base = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(company.atsSlug)}/postings`;
    const body = srListSchema.parse(await fetchJson(`${base}?limit=100`));
    const postings = body.content.flatMap((raw) => {
      const parsed = srPostingSchema.safeParse(raw);
      return parsed.success ? [{ raw: raw as Record<string, unknown>, posting: parsed.data }] : [];
    });
    const identifier = (p: (typeof postings)[number]["posting"]) => p.company?.identifier ?? company.atsSlug;
    const queue = planDetailFetches(
      postings.map(({ posting }) => ({
        title: posting.name,
        applyUrl: `https://jobs.smartrecruiters.com/${identifier(posting)}/${posting.id}`,
      })),
      hints,
    );
    for (const index of queue) {
      if (deadlineMs != null && Date.now() >= deadlineMs) break;
      try {
        const detail = await fetchJson(`${base}/${encodeURIComponent(postings[index].posting.id)}`);
        postings[index].raw._descriptionHtml = smartRecruitersDescription(detail);
      } catch {
        // No body this poll; the row is held and retried next poll.
      }
    }
    // Malformed rows are returned as they came, for normalize to reject.
    const byRaw = new Set(postings.map((p) => p.raw));
    return [...postings.map((p) => p.raw), ...body.content.filter((raw) => !byRaw.has(raw as Record<string, unknown>))];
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
      descriptionHtml: posting._descriptionHtml ?? "",
      // Stable, slug-free posting URL → consistent fingerprint for dedup.
      applyUrl: `https://jobs.smartrecruiters.com/${identifier}/${posting.id}`,
      postedAt: toIsoOffset(posting.releasedDate),
      raw,
    };
  },
};

/** One posting's description from its stored apply URL. */
export async function fetchSmartRecruitersDescription(applyUrl: string): Promise<string | null> {
  const match = /^https:\/\/jobs\.smartrecruiters\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9-]+)/.exec(applyUrl);
  if (!match) return null;
  try {
    const detail = await fetchJson(
      `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(match[1])}/postings/${encodeURIComponent(match[2])}`,
    );
    const body = smartRecruitersDescription(detail);
    return body.trim() ? body : null;
  } catch {
    return null;
  }
}
