import { z } from "zod";
import { USER_AGENT, AdapterHttpError } from "./http";
import type { FeedAdapter, FeedCursor, FeedPosting, FeedQuery, RawPosting } from "./types";

/**
 * hiring.cafe FeedAdapter (DESIGN-V2 §8) — UNOFFICIAL + currently GATED.
 *
 * ⚠️ Reality-check (2026-06-13): hiring.cafe has no official API. Its search
 * endpoint `GET https://hiring.cafe/api/search-jobs` returns **401
 * Unauthorized** without a browser-only auth token (POST → 405; the site sits
 * behind Cloudflare). Obtaining that token would mean reverse-engineering their
 * session — anti-bot evasion, which is a hard line we do NOT cross. So this
 * adapter ships **dormant**: its feed_sources row is enabled=false and the
 * operator must consciously enable it (V2-3 UI). If enabled while still gated,
 * fetchNew's 401 trips the standard consecutive-failure backoff (→ daily) and
 * the failure surfaces in ops — it degrades, never crashes the feeds phase.
 *
 * The field mapping below is coded to hiring.cafe's historically-observed
 * response shape with fully schema-tolerant Zod (`.loose()`, every field
 * nullish, skip-and-warn per posting). It is UNVERIFIED against a live response
 * (the endpoint is gated) — if access is ever obtained, capture fixtures under
 * /fixtures/hiringcafe/ and reconcile field names here; the live response wins.
 *
 * No HTML scraping — JSON endpoint or nothing (hard line).
 */

export const HIRINGCAFE_SEARCH_URL = "https://hiring.cafe/api/search-jobs";
const FETCH_TIMEOUT_MS = 10_000;

// Tolerant: accept the historically-seen field names + obvious alternates.
const hcPostingSchema = z
  .object({
    id: z.union([z.string(), z.number()]).nullish(),
    job_title: z.string().nullish(),
    title: z.string().nullish(),
    company_name: z.string().nullish(),
    company: z.union([z.string(), z.object({ name: z.string().nullish() }).loose()]).nullish(),
    // hiring.cafe aggregates other boards — prefer the source ATS URL so a
    // posting for a watchlist company collides on fingerprint (§5.2).
    apply_url: z.string().nullish(),
    source_url: z.string().nullish(),
    url: z.string().nullish(),
    workplace_type: z.string().nullish(),
    remote: z.boolean().nullish(),
    locations: z.array(z.string()).nullish(),
    location: z.string().nullish(),
    description: z.string().nullish(),
    posted_at: z.string().nullish(),
    date_posted: z.string().nullish(),
  })
  .loose();

const hcResponseSchema = z
  .object({
    results: z.array(z.unknown()).nullish(),
    jobs: z.array(z.unknown()).nullish(),
    hits: z.array(z.unknown()).nullish(),
  })
  .loose();

interface HcCursor extends FeedCursor {
  postedAfter?: string;
}

function toIsoOffset(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

function pickUrl(p: z.infer<typeof hcPostingSchema>): string | null {
  for (const c of [p.source_url, p.apply_url, p.url]) {
    if (c && /^https?:\/\//i.test(c)) return c;
  }
  return null;
}

export const hiringcafeAdapter: FeedAdapter = {
  id: "hiringcafe",

  async fetchNew(
    query: FeedQuery,
    cursor: FeedCursor | null,
  ): Promise<{ postings: RawPosting[]; nextCursor: FeedCursor }> {
    const prior = (cursor as HcCursor | null) ?? null;
    // GET with search params (the endpoint is GET-only per the 405/401 probe).
    const params = new URLSearchParams({ size: "50" });
    if (query.titles?.length) params.set("searchQuery", query.titles.join(" OR "));
    let response: Response;
    try {
      response = await fetch(`${HIRINGCAFE_SEARCH_URL}?${params.toString()}`, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      throw new AdapterHttpError(
        `hiringcafe fetch failed: ${error instanceof Error ? error.message : String(error)}`,
        undefined,
        HIRINGCAFE_SEARCH_URL,
      );
    }
    if (!response.ok) {
      // 401/403 here = still gated; the orchestrator's per-source try/catch +
      // backoff handle it (kill-switch + graceful permanent-failure, §8).
      throw new AdapterHttpError(`hiringcafe HTTP ${response.status}`, response.status, HIRINGCAFE_SEARCH_URL);
    }

    const parsed = hcResponseSchema.parse(await response.json());
    const postings: RawPosting[] = parsed.results ?? parsed.jobs ?? parsed.hits ?? [];

    let highWater = prior?.postedAfter;
    for (const raw of postings) {
      const dp = toIsoOffset((raw as { posted_at?: string; date_posted?: string })?.posted_at ?? (raw as { date_posted?: string })?.date_posted);
      if (dp && (!highWater || dp > highWater)) highWater = dp;
    }
    return { postings, nextCursor: highWater ? { postedAfter: highWater } : {} };
  },

  normalize(raw: RawPosting): FeedPosting {
    const p = hcPostingSchema.parse(raw);
    const title = (p.job_title ?? p.title ?? "").trim();
    if (!title) throw new Error("hiringcafe posting missing title");
    const applyUrl = pickUrl(p);
    if (!applyUrl) throw new Error("hiringcafe posting has no usable source URL");

    const companyName =
      (typeof p.company === "string" ? p.company : p.company?.name) ?? p.company_name ?? "(unknown)";

    const locations: string[] = [];
    if (p.locations?.length) locations.push(...p.locations.map((l) => l.trim()).filter(Boolean));
    else if (p.location?.trim()) locations.push(p.location.trim());
    if (locations.length === 0 && p.remote) locations.push("Remote");

    return {
      draft: {
        source: "hiringcafe",
        title,
        locations,
        workplaceType: p.remote || /remote/i.test(p.workplace_type ?? "") ? "remote" : "unknown",
        employmentType: "unknown",
        descriptionHtml: p.description ?? "",
        applyUrl, // prefer the source ATS URL → watchlist dedup collides
        postedAt: toIsoOffset(p.posted_at ?? p.date_posted),
        raw,
      },
      company: { name: companyName },
    };
  },
};
