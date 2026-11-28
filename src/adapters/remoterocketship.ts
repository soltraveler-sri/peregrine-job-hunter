import { z } from "zod";
import { fetchText } from "./http";
import { REMOTEROCKETSHIP_ORIGIN, remoteRocketshipPageUrl } from "./remoterocketship-pages";
import { atsTenantFromUrl } from "@/core/apply-url";
import type { EmploymentType, WorkplaceType } from "@/core/types";
import type { AtsType, FeedAdapter, FeedCursor, FeedPosting, FeedQuery, RawPosting } from "./types";

/**
 * Remote Rocketship FeedAdapter: a general remote-jobs board read from its
 * server-rendered category pages, which embed the listing as a JSON array
 * for hydration.
 *
 *   GET https://remoterocketship.com/jobs/<category>/[?filters]
 *     -> HTML with an `"initialJobOpenings":[...]` JSON array embedded.
 *
 * Which pages to read is configuration, not code: the feed row's
 * `query.pages` (managed rows take them from the filter policy's
 * `sourcing.remoteRocketshipPages`). With no pages the adapter fetches
 * nothing, so the source is idle until the user names some.
 *
 * Remote Rocketship is a meta-aggregator, not a staffing firm: its jobs point
 * straight at the employer's own ATS (Workday, SmartRecruiters, Breezy,
 * Greenhouse, BambooHR, Lever, Workable, ...) and `company.name` is the real
 * employer. Because the apply URL is the direct ATS link, `atsTenantFromUrl`
 * (the same helper src/core/feeds.ts uses to repair aggregator-reported
 * ATS-vendor names) can often recover a real atsHint, which lets a posting
 * for an already-board-polled watchlist company dedup as a board-covered
 * skip instead of a duplicate discovered company.
 *
 * The listing carries only a two-line summary, so fetchNew also reads the
 * full body off each new job's detail page (a schema.org JobPosting), within
 * a small budget.
 *
 * postedAtPrecision is always "exact": `created_at` carries a millisecond
 * timestamp with an explicit UTC offset.
 */

export { REMOTEROCKETSHIP_ORIGIN } from "./remoterocketship-pages";
const DEFAULT_FIRST_RUN_MAX_AGE_DAYS = 3;

/** AtsType values the board-adapter registry actually understands (a superset of vendors exist in apply-url.ts). */
const BOARD_ATS_TYPES = new Set<AtsType>([
  "greenhouse",
  "lever",
  "ashby",
  "breezy",
  "smartrecruiters",
  "workday",
]);

interface RemoteRocketshipCursor extends FeedCursor {
  /** Newest created_at seen (ISO), inclusive lower bound next cycle. */
  highWater?: string;
}

// ── Tolerant payload schema - every field nullish/loose so an unexpected
//    shape degrades to a skipped posting, never a thrown batch. ──────────────
const rrCompanySchema = z
  .object({
    name: z.string().nullish(),
    slug: z.string().nullish(),
    homePageURL: z.string().nullish(),
  })
  .loose();

const rrJobSchema = z
  .object({
    id: z.union([z.string(), z.number()]).nullish(),
    created_at: z.string().nullish(),
    roleTitle: z.string().nullish(),
    employmentType: z.string().nullish(),
    location: z.string().nullish(),
    locationUSStates: z.array(z.string()).nullish(),
    locationCity: z.string().nullish(),
    locationType: z.string().nullish(),
    url: z.string().nullish(),
    jobDescriptionSummary: z.string().nullish(),
    twoLineJobDescriptionSummary: z.string().nullish(),
    slug: z.string().nullish(),
    salaryRange: z
      .object({
        min: z.number().nullish(),
        max: z.number().nullish(),
        salaryType: z.string().nullish(),
        currencyCode: z.string().nullish(),
      })
      .loose()
      .nullish(),
    company: rrCompanySchema.nullish(),
    /** Set by fetchNew: the full body read off the job's detail page. */
    _detailHtml: z.string().nullish(),
  })
  .loose();

/**
 * Detail-page fetches per cycle. The listing's embedded JSON carries only a
 * two-line summary (`roleDescription` is null there), so without the detail
 * page the body scans and the model would see almost nothing. Each job's own
 * page embeds a schema.org JobPosting with the full employer description.
 * Bounded and spaced, newest first; a job past the budget, or whose page
 * fails, falls back to the summary.
 */
export const REMOTEROCKETSHIP_DETAIL = { budget: 8, delayMs: 500 };

export function rocketshipDetailUrl(job: { slug?: string | null; company?: { slug?: string | null } | null }): string | null {
  const companySlug = job.company?.slug;
  if (!job.slug || !companySlug) return null;
  return `${REMOTEROCKETSHIP_ORIGIN}/company/${encodeURIComponent(companySlug)}/jobs/${encodeURIComponent(job.slug)}/`;
}

/** The description of the first schema.org JobPosting in a page's JSON-LD, or null. */
export function extractJobPostingDescription(html: string): string | null {
  const scripts = html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const match of scripts) {
    let data: unknown;
    try {
      data = JSON.parse(match[1]);
    } catch {
      continue;
    }
    for (const node of Array.isArray(data) ? data : [data]) {
      const posting = node as { "@type"?: unknown; description?: unknown };
      if (posting?.["@type"] === "JobPosting" && typeof posting.description === "string" && posting.description.trim()) {
        return posting.description;
      }
    }
  }
  return null;
}

function salaryPeriod(value: string | null | undefined): "hour" | "day" | "week" | "month" | "year" | undefined {
  const v = (value ?? "").toLowerCase();
  if (/hour/.test(v)) return "hour";
  if (/day|daily/.test(v)) return "day";
  if (/week/.test(v)) return "week";
  if (/month/.test(v)) return "month";
  if (/year|annual/.test(v)) return "year";
  return undefined;
}

/**
 * Best-effort extraction of a JSON array embedded in HTML for page hydration,
 * starting at the first `[` after `marker` and scanning forward with bracket
 * depth (string-aware, so a `]`/`}` inside a job description never trips it
 * early). Tolerates both an object property and an assignment form.
 */
function extractEmbeddedJsonArray(html: string, marker: RegExp): unknown {
  const markerMatch = html.match(marker);
  if (!markerMatch || markerMatch.index === undefined) {
    throw new Error("remoterocketship: initialJobOpenings marker not found in page");
  }
  let i = markerMatch.index + markerMatch[0].length;
  while (i < html.length && html[i] !== "[") i++;
  if (i >= html.length) {
    throw new Error("remoterocketship: no array literal found after initialJobOpenings marker");
  }
  const start = i;
  let depth = 0;
  let inString = false;
  let stringChar = "";
  for (; i < html.length; i++) {
    const c = html[i];
    if (inString) {
      if (c === "\\") {
        i += 1; // skip the escaped character
        continue;
      }
      if (c === stringChar) inString = false;
      continue;
    }
    if (c === '"' || c === "'") {
      inString = true;
      stringChar = c;
      continue;
    }
    if (c === "[" || c === "{") depth += 1;
    else if (c === "]" || c === "}") {
      depth -= 1;
      if (depth === 0) {
        i += 1;
        break;
      }
    }
  }
  if (depth !== 0) {
    throw new Error("remoterocketship: initialJobOpenings array was not well-formed (unbalanced brackets)");
  }
  return JSON.parse(html.slice(start, i));
}

function toIsoOffset(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

function classifyWorkplace(locationType: string | null | undefined): WorkplaceType {
  const t = (locationType ?? "").toLowerCase();
  if (t.includes("hybrid")) return "hybrid";
  if (t.includes("on-site") || t.includes("onsite") || t.includes("on site")) return "onsite";
  if (t.includes("remote")) return "remote";
  return "unknown";
}

function classifyEmployment(employmentType: string | null | undefined): EmploymentType {
  const t = (employmentType ?? "").toLowerCase();
  if (t === "full-time" || t.includes("full time")) return "full_time";
  if (t === "part-time" || t.includes("part time")) return "part_time";
  if (t.includes("contract")) return "contract";
  if (t.includes("intern")) return "intern";
  return "unknown";
}

/** Posted pay with its period, when the listing states one. */
function rocketshipComp(
  range: { min?: number | null; max?: number | null; salaryType?: string | null; currencyCode?: string | null } | null | undefined,
): { compMin?: number; compMax?: number; compCurrency?: string; compPeriod?: "hour" | "day" | "week" | "month" | "year" } {
  if (!range || (!range.min && !range.max)) return {};
  return {
    compMin: range.min ?? undefined,
    compMax: range.max ?? undefined,
    compCurrency: range.currencyCode ?? undefined,
    compPeriod: salaryPeriod(range.salaryType),
  };
}

/** Recover a board atsHint from the direct ATS apply URL, only for vendors the board-adapter registry knows. */
function deriveAtsHint(url: string): { atsType: AtsType; atsSlug: string } | undefined {
  const tenant = atsTenantFromUrl(url);
  if (!tenant || !BOARD_ATS_TYPES.has(tenant.vendor as AtsType)) return undefined;
  return { atsType: tenant.vendor as AtsType, atsSlug: tenant.tenant };
}

export const remoterocketshipAdapter: FeedAdapter = {
  id: "remoterocketship",

  async fetchNew(
    query: FeedQuery,
    cursor: FeedCursor | null,
  ): Promise<{ postings: RawPosting[]; nextCursor: FeedCursor }> {
    // The configured category pages, one request each; postings are unioned
    // by id. No pages configured: nothing to read.
    const pages = query.pages ?? [];
    if (pages.length === 0) return { postings: [], nextCursor: cursor ?? {} };
    const rawArray: unknown[] = [];
    const seenIds = new Set<string>();
    for (const page of pages) {
      // Checked again here, right before the fetch: a stored row may predate
      // or bypass the input validation, and a page must never name another host.
      const url = remoteRocketshipPageUrl(page);
      if (!url) throw new Error(`remoterocketship: refusing page outside remoterocketship.com: ${page.slice(0, 80)}`);
      const html = await fetchText(url.toString());
      const items = z
        .array(z.unknown())
        .parse(extractEmbeddedJsonArray(html, /initialJobOpenings["']?\s*[:=]/));
      for (const item of items) {
        const id = String(rrJobSchema.safeParse(item).data?.id ?? "");
        if (id && seenIds.has(id)) continue;
        if (id) seenIds.add(id);
        rawArray.push(item);
      }
    }

    const prior = (cursor as RemoteRocketshipCursor | null) ?? null;
    const maxAgeDays = query.maxAgeDays ?? DEFAULT_FIRST_RUN_MAX_AGE_DAYS;
    const cutoffIso =
      prior?.highWater ?? new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
    // The endpoint is a fixed category path, not a free-text search param,
    // so query.titles cannot be pushed server-side and is applied here.
    const titles = (query.titles ?? []).map((t) => t.toLowerCase()).filter(Boolean);

    let highWater = prior?.highWater;
    const kept: RawPosting[] = [];
    for (const rawJob of rawArray) {
      const job = rrJobSchema.parse(rawJob);
      const ts = toIsoOffset(job.created_at);
      if (ts && (!highWater || ts > highWater)) highWater = ts;

      const titleOk =
        titles.length === 0 || titles.some((t) => (job.roleTitle ?? "").toLowerCase().includes(t));
      if (!titleOk) continue;
      if (ts && ts < cutoffIso) continue;
      kept.push(rawJob);
    }

    const newestFirst = [...kept].sort((x, y) =>
      String(rrJobSchema.parse(y).created_at ?? "").localeCompare(String(rrJobSchema.parse(x).created_at ?? "")),
    );
    let fetched = 0;
    for (const rawJob of newestFirst) {
      if (fetched >= REMOTEROCKETSHIP_DETAIL.budget) break;
      const detailUrl = rocketshipDetailUrl(rrJobSchema.parse(rawJob));
      if (!detailUrl) continue;
      if (fetched > 0 && REMOTEROCKETSHIP_DETAIL.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, REMOTEROCKETSHIP_DETAIL.delayMs));
      }
      fetched += 1;
      try {
        const description = extractJobPostingDescription(await fetchText(detailUrl));
        if (description && rawJob && typeof rawJob === "object") {
          (rawJob as Record<string, unknown>)._detailHtml = description;
        }
      } catch {
        // A failed detail page keeps the summary body; the listing is still good.
      }
    }

    return { postings: kept, nextCursor: highWater ? { highWater } : (prior ?? {}) };
  },

  normalize(raw: RawPosting): FeedPosting {
    const job = rrJobSchema.parse(raw);
    if (!job.roleTitle) throw new Error("remoterocketship posting missing roleTitle");
    if (!job.url || !/^https?:\/\//i.test(job.url)) {
      throw new Error("remoterocketship posting has no usable URL");
    }
    const companyName = job.company?.name?.trim();
    if (!companyName) throw new Error("remoterocketship posting missing company name");

    const locations: string[] = [];
    if (job.location) locations.push(job.location);
    for (const state of job.locationUSStates ?? []) locations.push(state);
    if (job.locationCity) locations.push(job.locationCity);

    return {
      draft: {
        source: "remoterocketship",
        title: job.roleTitle.trim(),
        locations,
        workplaceType: classifyWorkplace(job.locationType),
        employmentType: classifyEmployment(job.employmentType),
        descriptionHtml:
          job._detailHtml || job.twoLineJobDescriptionSummary || job.jobDescriptionSummary || "",
        applyUrl: job.url,
        ...rocketshipComp(job.salaryRange),
        postedAt: toIsoOffset(job.created_at),
        postedAtPrecision: "exact",
        raw,
      },
      company: {
        name: companyName,
        website: job.company?.homePageURL ?? undefined,
        atsHint: deriveAtsHint(job.url),
      },
    };
  },
};
