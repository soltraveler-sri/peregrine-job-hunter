import { z } from "zod";
import type { CompanyRecord } from "@/db/schema";
import type { CanonicalJobPostingDraft, EmploymentType, WorkplaceType } from "@/core/types";
import type { BoardAdapter, DetectResult, RawPosting } from "./types";
import { fetchJson } from "./http";

/**
 * Lever Postings API adapter (docs/history/DESIGN.md §5.1).
 * Endpoint: GET https://api.lever.co/v0/postings/{slug}?mode=json
 *
 * Structured fields (verified against live fixtures 2026-06-11):
 * `workplaceType` (lowercase: remote|hybrid|onsite|unspecified),
 * `categories.allLocations`/`categories.location`, `categories.commitment`
 * ("Full-time"/"Full time" variants), and an ISO-3166 `country` code — the
 * country is surfaced as an extra location string so the provider-blind
 * rules engine (§6) can use it.
 */

const leverPostingSchema = z
  .object({
    id: z.string().min(1),
    text: z.string().min(1), // title
    hostedUrl: z.string().min(1),
    country: z.string().nullish(),
    workplaceType: z.string().nullish(),
    createdAt: z.number().nullish(), // ms epoch
    description: z.string().nullish(),
    descriptionBody: z.string().nullish(),
    categories: z
      .object({
        commitment: z.string().nullish(),
        location: z.string().nullish(),
        allLocations: z.array(z.string()).nullish(),
      })
      .loose()
      .nullish(),
    salaryRange: z
      .object({
        min: z.number().nullish(),
        max: z.number().nullish(),
        currency: z.string().nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();

const DIRECT_URL_PATTERN = /jobs(?:\.eu)?\.lever\.co\/([A-Za-z0-9_-]+)/i;

const WORKPLACE_MAP: Record<string, WorkplaceType> = {
  remote: "remote",
  hybrid: "hybrid",
  onsite: "onsite",
  "on-site": "onsite",
  unspecified: "unknown",
};

function mapCommitment(commitment: string | null | undefined): EmploymentType {
  const normalized = (commitment ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (normalized.startsWith("fulltime")) return "full_time";
  if (normalized.startsWith("parttime")) return "part_time";
  if (normalized.startsWith("intern")) return "intern";
  if (normalized.startsWith("contract") || normalized.startsWith("temporary")) {
    return "contract";
  }
  return "unknown";
}

let regionNames: Intl.DisplayNames | null = null;
function countryName(isoCode: string): string | null {
  try {
    regionNames ??= new Intl.DisplayNames(["en"], { type: "region" });
    const name = regionNames.of(isoCode.toUpperCase());
    return name && name !== isoCode.toUpperCase() ? name : null;
  } catch {
    return null;
  }
}

export const leverAdapter: BoardAdapter = {
  id: "lever",

  async detect(careersUrl: string): Promise<DetectResult | null> {
    const match = careersUrl.match(DIRECT_URL_PATTERN);
    if (!match) return null;
    return {
      atsType: "lever",
      atsSlug: match[1].toLowerCase(),
      confidence: "high",
      method: "direct_url",
    };
  },

  async fetchPostings(company: CompanyRecord): Promise<RawPosting[]> {
    if (!company.atsSlug) throw new Error(`company ${company.name} has no atsSlug`);
    const url = `https://api.lever.co/v0/postings/${company.atsSlug}?mode=json`;
    const body = await fetchJson(url);
    if (!Array.isArray(body)) {
      throw new Error(`lever returned non-array payload for ${company.atsSlug}`);
    }
    return body;
  },

  normalize(raw: RawPosting, company: CompanyRecord): CanonicalJobPostingDraft {
    const posting = leverPostingSchema.parse(raw);

    let locations: string[] = [];
    const allLocations = posting.categories?.allLocations ?? [];
    const primary = posting.categories?.location;
    for (const loc of [primary, ...allLocations]) {
      const trimmed = (loc ?? "").trim();
      if (trimmed && !locations.includes(trimmed)) locations.push(trimmed);
    }
    // The structured country applies to the whole posting — qualify each
    // location string with it so the provider-blind rules engine isn't left
    // guessing ("Paris" is ambiguous; "Paris, France" is not).
    if (posting.country) {
      const name = countryName(posting.country);
      if (name) {
        const nameLower = name.toLowerCase();
        locations = locations.map((loc) =>
          loc.toLowerCase().includes(nameLower) ? loc : `${loc}, ${name}`,
        );
        if (locations.length === 0) locations.push(name);
      }
    }

    const draft: CanonicalJobPostingDraft = {
      source: "lever",
      companyRef: company.id,
      title: posting.text.trim(),
      locations,
      workplaceType:
        WORKPLACE_MAP[(posting.workplaceType ?? "").toLowerCase()] ?? "unknown",
      employmentType: mapCommitment(posting.categories?.commitment),
      descriptionHtml: posting.description ?? posting.descriptionBody ?? "",
      applyUrl: posting.hostedUrl,
      postedAt:
        posting.createdAt != null ? new Date(posting.createdAt).toISOString() : undefined,
      raw,
    };

    const { salaryRange } = posting;
    if (salaryRange?.min != null && salaryRange.min > 0) draft.compMin = salaryRange.min;
    if (salaryRange?.max != null && salaryRange.max > 0) draft.compMax = salaryRange.max;
    if (salaryRange?.currency) draft.compCurrency = salaryRange.currency.toUpperCase();

    return draft;
  },
};
