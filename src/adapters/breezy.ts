import { z } from "zod";
import type { CompanyRecord } from "@/db/schema";
import type { CanonicalJobPostingDraft, EmploymentType } from "@/core/types";
import type { BoardAdapter, DetectResult, FetchHints, RawPosting } from "./types";
import { fetchJson, fetchText } from "./http";
import { planDetailFetches } from "./detail-plan";
import { jobPostingDescriptionFromHtml } from "./json-ld";

/**
 * Breezy HR adapter (DESIGN-V2 §8).
 * Endpoint: GET https://{slug}.breezy.hr/json → array of postings.
 *
 * Verified against live fixtures (cal-com, census; 2026-06-13): the list
 * payload carries structured location (country + is_remote), employment type,
 * a `published_date`, and a `url`, but NO job description — and the per-job
 * `/json/{id}` endpoint 302-redirects to HTML, so there is no cheap JSON
 * detail. Breezy boards are tiny (1–16 postings), so we ingest the list as one
 * request per company (§2.7) with `descriptionHtml=""`; the rich structured
 * location is what core normalization (§6) needs anyway.
 *
 * The posting page itself carries the body as
 * schema.org JSON-LD, so postings whose title could pass the filter get one,
 * planned like Workday's (stored bodiless rows first, capped per poll). A row
 * still without a body is held for at most a day, then scored on its title.
 */

const breezyLocationSchema = z
  .object({
    name: z.string().nullish(),
    is_remote: z.boolean().nullish(),
    country: z.object({ name: z.string().nullish(), id: z.string().nullish() }).loose().nullish(),
  })
  .loose();

const breezyPostingSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1), // title
    url: z.string().min(1),
    published_date: z.string().nullish(),
    type: z.object({ id: z.string().nullish(), name: z.string().nullish() }).loose().nullish(),
    location: breezyLocationSchema.nullish(),
    locations: z.array(breezyLocationSchema).nullish(),
  })
  .loose();

const DIRECT_URL_PATTERN = /([a-z0-9][a-z0-9-]*)\.breezy\.hr/i;

const TYPE_MAP: Record<string, EmploymentType> = {
  fulltime: "full_time",
  parttime: "part_time",
  contract: "contract",
  temporary: "contract",
  internship: "intern",
  intern: "intern",
};

function mapType(typeId: string | null | undefined): EmploymentType {
  const key = (typeId ?? "").toLowerCase().replace(/[^a-z]/g, "");
  return TYPE_MAP[key] ?? "unknown";
}

function toIsoOffset(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

export const breezyAdapter: BoardAdapter = {
  id: "breezy",

  async detect(careersUrl: string): Promise<DetectResult | null> {
    const match = careersUrl.match(DIRECT_URL_PATTERN);
    if (!match) return null;
    return {
      atsType: "breezy",
      atsSlug: match[1].toLowerCase(),
      confidence: "high",
      method: "direct_url",
    };
  },

  async fetchPostings(company: CompanyRecord, deadlineMs?: number, hints?: FetchHints): Promise<RawPosting[]> {
    if (!company.atsSlug) throw new Error(`company ${company.name} has no atsSlug`);
    const body = await fetchJson(`https://${company.atsSlug}.breezy.hr/json`);
    if (!Array.isArray(body)) {
      throw new Error(`breezy returned non-array payload for ${company.atsSlug}`);
    }
    const postings = body.map((raw) => ({ raw: raw as Record<string, unknown>, parsed: breezyPostingSchema.safeParse(raw) }));
    const eligible = postings.filter((p) => p.parsed.success);
    const queue = planDetailFetches(
      eligible.map((p) => ({ title: p.parsed.data!.name, applyUrl: p.parsed.data!.url })),
      hints,
    );
    let failed = 0;
    for (const index of queue) {
      if (deadlineMs != null && Date.now() >= deadlineMs) break;
      const entry = eligible[index];
      try {
        const description = jobPostingDescriptionFromHtml(await fetchText(entry.parsed.data!.url));
        if (description) entry.raw._descriptionHtml = description;
      } catch {
        failed += 1; // no body this poll; the row is held and retried
      }
    }
    if (failed > 0) console.warn(JSON.stringify({ at: "breezyDetail", company: company.name, failed }));
    return postings.map((p) => p.raw);
  },

  normalize(raw: RawPosting, company: CompanyRecord): CanonicalJobPostingDraft {
    const posting = breezyPostingSchema.parse(raw);

    const entries = posting.locations?.length ? posting.locations : posting.location ? [posting.location] : [];
    const locations: string[] = [];
    let anyRemote = false;
    for (const loc of entries) {
      if (loc.is_remote) anyRemote = true;
      // `name` is the display string ("United States", "Austin, Texas"); qualify
      // with the country name when it isn't already present so the rules engine
      // (§6) can place it.
      const base = (loc.name ?? "").trim();
      const countryName = (loc.country?.name ?? "").trim();
      let str = base;
      if (countryName && base && !base.toLowerCase().includes(countryName.toLowerCase())) {
        str = `${base}, ${countryName}`;
      } else if (!base && countryName) {
        str = countryName;
      }
      if (str && !locations.includes(str)) locations.push(str);
    }

    return {
      source: "breezy",
      companyRef: company.id,
      title: posting.name.trim(),
      locations,
      // Breezy's structured is_remote is reliable; otherwise leave it to core
      // normalization to infer from the location strings.
      workplaceType: anyRemote ? "remote" : "unknown",
      employmentType: mapType(posting.type?.id),
      // The list payload has no body; the posting page's JSON-LD supplies it
      // for postings that could pass the filter.
      descriptionHtml: typeof (raw as { _descriptionHtml?: unknown })._descriptionHtml === "string"
        ? ((raw as { _descriptionHtml: string })._descriptionHtml)
        : "",
      applyUrl: posting.url,
      postedAt: toIsoOffset(posting.published_date),
      // `salary` is a free-text string ("$60k") — too ambiguous to map to a
      // min/max band, so comp is left unset (unknown beats guessed).
      raw,
    };
  },
};
